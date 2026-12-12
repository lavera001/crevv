//! MCP stdio session with dual-era support.
//!
//! Responsible for one protocol-era probe per session, for choosing the
//! newest version both sides support, for falling back to the `2025-11-25`
//! `initialize` handshake, for sending one `tools/list` when asked what tools
//! exist, and for sending one `tools/call` per business call.
//!
//! Not responsible for MCP transports other than stdio, for OAuth, for what a
//! tool's result means, or for which child program to start.
//!
//! Probe rules (both directions must work, so both are implemented):
//!
//! - `server/discover` answered with a `DiscoverResult` means modern.
//! - `-32022` means modern with a version mismatch: retry on the peer's own
//!   list, never fall back to `initialize`.
//! - Any other error, or no answer inside the probe timeout, means legacy:
//!   send `initialize`, then `notifications/initialized`.

use std::time::Duration;

use crate::session::{LaunchSpec, Session, SessionFailure, SessionLimits};
use crate::{AdapterError, AdapterKind, SessionStats};

/// Protocol versions this implementation speaks, newest first.
///
/// Supporting another version is adding an entry here; the selection logic
/// stays the same.
pub const SUPPORTED_MCP_VERSIONS: &[&str] = &["2026-07-28", "2025-11-25"];

/// The legacy protocol version used for the `initialize` handshake.
pub const LEGACY_MCP_VERSION: &str = "2025-11-25";

/// A root directory entry.
#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Root {
    /// The root directory URI (file:// scheme).
    pub uri: String,
    /// Optional name for display.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

/// Parameters for roots/list request (empty, reserved for future use).
#[derive(Debug, Clone, serde::Deserialize, serde::Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RootsListParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub _meta: Option<serde_json::Value>,
}

/// Result of roots/list request.
#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RootsListResult {
    pub roots: Vec<Root>,
}

/// Parameters for roots/list_changed notification (empty).
#[derive(Debug, Clone, serde::Deserialize, serde::Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RootsListChangedParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub _meta: Option<serde_json::Value>,
}

/// Incoming notification types related to roots.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RootNotification {
    ListChanged,
}

/// A tool call as it arrives from a caller: a tool name and its arguments.
///
/// `arguments` is always a JSON object here; the shape rules live in
/// [`parse_mcp_call_input`] so they can be tested without a session.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct McpCallRequest {
    pub name: String,
    pub arguments: serde_json::Value,
}

/// Read a `{"name": …, "arguments": …}` object out of the caller's `input`.
///
/// The caller's `input` is one JSON object as text. A missing `arguments` means
/// `{}`; an explicit `null` is a mistake and is refused rather than silently
/// read as `{}`; anything that is not an object is refused for the same reason.
/// Refusing here is what lets the core answer `-32602` without touching a
/// session.
pub fn parse_mcp_call_input(input: &str) -> Result<McpCallRequest, String> {
    let value: serde_json::Value =
        serde_json::from_str(input).map_err(|err| format!("input is not JSON: {err}"))?;
    let fields = match value {
        serde_json::Value::Object(fields) => fields,
        other => return Err(format!("input must be a JSON object, got {other}")),
    };
    let name = match fields.get("name") {
        Some(serde_json::Value::String(name)) if !name.is_empty() => name.clone(),
        Some(serde_json::Value::String(_)) => return Err("tool name must not be empty".into()),
        Some(other) => return Err(format!("tool name must be a string, got {other}")),
        None => return Err("tool name is missing".into()),
    };
    let arguments = match fields.get("arguments") {
        None => serde_json::json!({}),
        Some(serde_json::Value::Object(entries)) => serde_json::Value::Object(entries.clone()),
        Some(serde_json::Value::Null) => {
            return Err("arguments must be a JSON object, not null".into())
        }
        Some(other) => return Err(format!("arguments must be a JSON object, got {other}")),
    };
    Ok(McpCallRequest { name, arguments })
}

/// Which protocol era a session settled on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum McpEra {
    Modern,
    Legacy,
}

pub(crate) struct McpSession {
    launch: Option<LaunchSpec>,
    limits: SessionLimits,
    session_id: u64,
    establishments: u64,
    calls: u64,
    pid: Option<u32>,
    era: Option<McpEra>,
    protocol_version: Option<String>,
    session: Option<Session>,
}

impl McpSession {
    pub(crate) fn new(launch: Option<LaunchSpec>, limits: SessionLimits) -> Self {
        Self {
            launch,
            limits,
            session_id: 0,
            establishments: 0,
            calls: 0,
            pid: None,
            era: None,
            protocol_version: None,
            session: None,
        }
    }

    /// Replace the deadlines of a session that the public
    /// supervisor constructor built with the product defaults.
    pub(crate) fn set_limits(&mut self, limits: SessionLimits) {
        self.limits = limits;
    }

    pub(crate) fn snapshot(&self) -> SessionStats {
        SessionStats {
            kind: AdapterKind::Mcp,
            session_id: self.session_id,
            establishments: self.establishments,
            calls: self.calls,
            warm: self.session.is_some() && self.era.is_some(),
            output: String::new(),
            pid: self.pid,
            era: self.era,
            protocol_version: self.protocol_version.clone(),
        }
    }

    /// Start the peer and settle on an era, once.
    ///
    /// Has no error channel by design: a session that could not be
    /// established simply stays unready, so the next call is rejected as
    /// cold. A peer spawned here but not established is closed again, so no
    /// half-started session is left behind and no counter moves.
    pub(crate) fn ensure(&mut self) {
        if self.session.is_some() && self.era.is_some() {
            return;
        }
        let Some(spec) = self.launch.clone() else {
            return;
        };
        let mut session = match Session::spawn(&spec) {
            Ok(session) => session,
            Err(_) => return,
        };
        match self.probe(&mut session) {
            Ok((era, version)) => {
                self.session_id = crate::next_session_id();
                self.establishments += 1;
                self.pid = Some(session.pid());
                self.era = Some(era);
                self.protocol_version = Some(version);
                self.session = Some(session);
            }
            Err(_) => session.finish(Duration::ZERO),
        }
    }

    /// Send one `tools/list` over the already-negotiated session.
    ///
    /// The request shape follows the era: a modern peer gets the version in
    /// `_meta` on every request (that era has no handshake), a legacy peer
    /// relies on the version it agreed during `initialize`.
    ///
    /// Listing is not a business call: the caller learns what tools exist, no
    /// tool ran, so the call counter does not move.
    pub(crate) fn list(&mut self) -> Result<SessionStats, AdapterError> {
        let reply = self.tools_list_reply()?;
        Ok(self.stats(result_text(&reply)))
    }

    /// Send one `resources/list` over the already-negotiated session.
    ///
    /// Same era semantics as `list()`: modern peer gets `_meta`, legacy peer
    /// does not. Listing is not a business call: the counter does not move.
    pub(crate) fn list_resources(&mut self) -> Result<SessionStats, AdapterError> {
        let reply = self.resources_list_reply()?;
        Ok(self.stats(result_text(&reply)))
    }

    /// Send one `prompts/list` over the already-negotiated session.
    ///
    /// Same era semantics as `list_resources()`: modern peer gets `_meta`,
    /// legacy peer does not. Listing is not a business call: the counter
    /// does not move.
    #[allow(dead_code)]
    pub(crate) fn list_prompts(&mut self) -> Result<SessionStats, AdapterError> {
        let reply = self.prompts_list_reply()?;
        Ok(self.stats(result_text(&reply)))
    }

    /// Send one `roots/list` over the already-negotiated session.
    ///
    /// Same era semantics as `list()`: modern peer gets `_meta`, legacy peer
    /// does not. Listing is not a business call: the counter does not move.
    pub(crate) fn list_roots(&mut self) -> Result<SessionStats, AdapterError> {
        let reply = self.roots_list_reply()?;
        Ok(self.stats(result_text(&reply)))
    }

    /// Handle an incoming notification related to roots.
    ///
    /// Returns `Some(RootNotification::ListChanged)` if the notification is
    /// `notifications/roots/list_changed`, otherwise `None`.
    #[expect(dead_code, reason = "reserved for future notification handling")]
    pub(crate) fn handle_incoming_notification(
        &mut self,
        notification: &serde_json::Value,
    ) -> Option<RootNotification> {
        let method = notification.get("method").and_then(|v| v.as_str());
        match method {
            Some("notifications/roots/list_changed") => Some(RootNotification::ListChanged),
            _ => None,
        }
    }

    /// Send one `prompts/get` over the already-negotiated session.
    ///
    /// The caller provides a prompt name and optional arguments. The request
    /// shape follows the era: modern peer gets `_meta`, legacy peer does not.
    ///
    /// Getting a prompt is a business call: the counter increments on success
    /// or on a peer `isError` result. A peer `error` response is a protocol
    /// error: the session stays usable, the counter does not move, and the
    /// peer's own error goes back to the caller. Transport failure reclaims
    /// the session.
    #[allow(dead_code)]
    pub(crate) fn get_prompt(
        &mut self,
        name: &str,
        arguments: Option<serde_json::Value>,
    ) -> Result<SessionStats, AdapterError> {
        if self.session.is_none() || self.era.is_none() {
            return Err(AdapterError::McpCold);
        }
        let session = self.session.as_mut().expect("session checked above");
        let id = crate::next_session_id();
        let negotiated_version = self
            .protocol_version
            .clone()
            .unwrap_or_else(|| SUPPORTED_MCP_VERSIONS[0].to_string());
        let mut params = serde_json::json!({
            "name": name,
        });
        if let Some(args) = arguments {
            params["arguments"] = args;
        }
        if let Some(McpEra::Modern) = self.era {
            params["_meta"] = modern_meta(&negotiated_version);
        }
        let request = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "prompts/get",
            "params": params,
        });
        let reply = match session
            .write_message(&request)
            .and_then(|()| session.read_reply(id, self.limits.call))
        {
            Ok(reply) => reply,
            Err(_) => {
                self.reap();
                return Err(AdapterError::McpCold);
            }
        };
        if let Some(result) = reply.get("result") {
            self.calls += 1;
            return Ok(self.stats(serde_json::to_string(result).unwrap_or_default()));
        }
        if let Some(error) = reply.get("error") {
            let peer_error = serde_json::json!({
                "code": error.get("code").cloned().unwrap_or(serde_json::Value::Null),
                "message": error.get("message").cloned().unwrap_or(serde_json::Value::Null),
                "data": error.get("data").cloned().unwrap_or(serde_json::Value::Null),
            });
            return Err(AdapterError::McpToolError(peer_error));
        }
        self.reap();
        Err(AdapterError::McpCold)
    }

    /// Send one `resources/read` over the already-negotiated session.
    ///
    /// The caller provides a resource URI. The request shape follows the era:
    /// modern peer gets `_meta`, legacy peer does not.
    ///
    /// Reading is a business call: the counter increments on success or on a
    /// peer `isError` result. A peer `error` response is a protocol error: the
    /// session stays usable, the counter does not move, and the peer's own
    /// error goes back to the caller. Transport failure reclaims the session.
    pub(crate) fn read_resource(&mut self, uri: &str) -> Result<SessionStats, AdapterError> {
        if self.session.is_none() || self.era.is_none() {
            return Err(AdapterError::McpCold);
        }
        let session = self.session.as_mut().expect("session checked above");
        let id = crate::next_session_id();
        let negotiated_version = self
            .protocol_version
            .clone()
            .unwrap_or_else(|| SUPPORTED_MCP_VERSIONS[0].to_string());
        let params = if let Some(McpEra::Modern) = self.era {
            serde_json::json!({
                "uri": uri,
                "_meta": modern_meta(&negotiated_version),
            })
        } else {
            serde_json::json!({
                "uri": uri,
            })
        };
        let request = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "resources/read",
            "params": params,
        });
        let reply = match session
            .write_message(&request)
            .and_then(|()| session.read_reply(id, self.limits.call))
        {
            Ok(reply) => reply,
            Err(_) => {
                self.reap();
                return Err(AdapterError::McpCold);
            }
        };
        if let Some(result) = reply.get("result") {
            self.calls += 1;
            return Ok(self.stats(serde_json::to_string(result).unwrap_or_default()));
        }
        if let Some(error) = reply.get("error") {
            let peer_error = serde_json::json!({
                "code": error.get("code").cloned().unwrap_or(serde_json::Value::Null),
                "message": error.get("message").cloned().unwrap_or(serde_json::Value::Null),
                "data": error.get("data").cloned().unwrap_or(serde_json::Value::Null),
            });
            return Err(AdapterError::McpToolError(peer_error));
        }
        self.reap();
        Err(AdapterError::McpCold)
    }

    /// Send one `tools/call` over the already-negotiated session.
    ///
    /// The caller's `input` is one JSON object as text: a tool name and its
    /// arguments. A call that the peer answers is a successful call even when
    /// the tool itself failed, because `isError` lives in the result. A call
    /// the peer *rejects* is a protocol error: the session stays usable, the
    /// call counter does not move, and the peer's own words go back to the
    /// caller. Anything else — no reply, a broken line, a frame with neither
    /// `result` nor `error` — means the channel is gone, so the session is
    /// reclaimed like any other transport failure.
    pub(crate) fn invoke(&mut self, input: &str) -> Result<SessionStats, AdapterError> {
        // Input that is not a call at all cannot be sent, and there is no
        // variant for "bad input" in the library: callers validate first, so
        // the only way to get here is a caller that skipped that step.
        let call = parse_mcp_call_input(input).map_err(|_| AdapterError::McpCold)?;
        if self.session.is_none() || self.era.is_none() {
            return Err(AdapterError::McpCold);
        }
        let session = self.session.as_mut().expect("session checked above");
        let id = crate::next_session_id();
        let negotiated_version = self
            .protocol_version
            .clone()
            .unwrap_or_else(|| SUPPORTED_MCP_VERSIONS[0].to_string());
        let mut params = serde_json::json!({
            "name": call.name,
            "arguments": call.arguments,
        });
        if let Some(McpEra::Modern) = self.era {
            params["_meta"] = modern_meta(&negotiated_version);
        }
        let request = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "tools/call",
            "params": params,
        });
        let reply = match session
            .write_message(&request)
            .and_then(|()| session.read_reply(id, self.limits.call))
        {
            Ok(reply) => reply,
            Err(_) => {
                self.reap();
                return Err(AdapterError::McpCold);
            }
        };
        if let Some(result) = reply.get("result") {
            self.calls += 1;
            return Ok(self.stats(serde_json::to_string(result).unwrap_or_default()));
        }
        if let Some(error) = reply.get("error") {
            // The peer said no in protocol terms. Keep its `{code, message,
            // data}` exactly, filling in `data: null` when it sent none, and
            // leave the session alone: this is an answer, not a fault.
            let peer_error = serde_json::json!({
                "code": error.get("code").cloned().unwrap_or(serde_json::Value::Null),
                "message": error.get("message").cloned().unwrap_or(serde_json::Value::Null),
                "data": error.get("data").cloned().unwrap_or(serde_json::Value::Null),
            });
            return Err(AdapterError::McpToolError(peer_error));
        }
        // Neither `result` nor `error`: not a legal answer to a call.
        self.reap();
        Err(AdapterError::McpCold)
    }

    /// The `tools/list` exchange, with no counter movement of its own.
    fn tools_list_reply(&mut self) -> Result<serde_json::Value, AdapterError> {
        if self.session.is_none() || self.era.is_none() {
            return Err(AdapterError::McpCold);
        }
        let session = self.session.as_mut().expect("session checked above");
        let id = crate::next_session_id();
        let negotiated_version = self
            .protocol_version
            .clone()
            .unwrap_or_else(|| SUPPORTED_MCP_VERSIONS[0].to_string());
        let params = match self.era {
            Some(McpEra::Modern) => serde_json::json!({
                "_meta": modern_meta(&negotiated_version),
            }),
            _ => serde_json::json!({}),
        };
        let request = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "tools/list",
            "params": params,
        });
        match session
            .write_message(&request)
            .and_then(|()| session.read_reply(id, self.limits.call))
        {
            Ok(reply) => Ok(reply),
            Err(_) => {
                self.reap();
                Err(AdapterError::McpCold)
            }
        }
    }

    /// The `resources/list` exchange, with no counter movement of its own.
    fn resources_list_reply(&mut self) -> Result<serde_json::Value, AdapterError> {
        if self.session.is_none() || self.era.is_none() {
            return Err(AdapterError::McpCold);
        }
        let session = self.session.as_mut().expect("session checked above");
        let id = crate::next_session_id();
        let negotiated_version = self
            .protocol_version
            .clone()
            .unwrap_or_else(|| SUPPORTED_MCP_VERSIONS[0].to_string());
        let params = match self.era {
            Some(McpEra::Modern) => serde_json::json!({
                "_meta": modern_meta(&negotiated_version),
            }),
            _ => serde_json::json!({}),
        };
        let request = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "resources/list",
            "params": params,
        });
        match session
            .write_message(&request)
            .and_then(|()| session.read_reply(id, self.limits.call))
        {
            Ok(reply) => Ok(reply),
            Err(_) => {
                self.reap();
                Err(AdapterError::McpCold)
            }
        }
    }

    /// The `prompts/list` exchange, with no counter movement of its own.
    #[allow(dead_code)]
    fn prompts_list_reply(&mut self) -> Result<serde_json::Value, AdapterError> {
        if self.session.is_none() || self.era.is_none() {
            return Err(AdapterError::McpCold);
        }
        let session = self.session.as_mut().expect("session checked above");
        let id = crate::next_session_id();
        let negotiated_version = self
            .protocol_version
            .clone()
            .unwrap_or_else(|| SUPPORTED_MCP_VERSIONS[0].to_string());
        let params = match self.era {
            Some(McpEra::Modern) => serde_json::json!({
                "_meta": modern_meta(&negotiated_version),
            }),
            _ => serde_json::json!({}),
        };
        let request = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "prompts/list",
            "params": params,
        });
        match session
            .write_message(&request)
            .and_then(|()| session.read_reply(id, self.limits.call))
        {
            Ok(reply) => Ok(reply),
            Err(_) => {
                self.reap();
                Err(AdapterError::McpCold)
            }
        }
    }

    /// The `roots/list` exchange, with no counter movement of its own.
    fn roots_list_reply(&mut self) -> Result<serde_json::Value, AdapterError> {
        if self.session.is_none() || self.era.is_none() {
            return Err(AdapterError::McpCold);
        }
        let session = self.session.as_mut().expect("session checked above");
        let id = crate::next_session_id();
        let negotiated_version = self
            .protocol_version
            .clone()
            .unwrap_or_else(|| SUPPORTED_MCP_VERSIONS[0].to_string());
        let params = match self.era {
            Some(McpEra::Modern) => serde_json::json!({
                "_meta": modern_meta(&negotiated_version),
            }),
            _ => serde_json::json!({}),
        };
        let request = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "roots/list",
            "params": params,
        });
        let reply = match session
            .write_message(&request)
            .and_then(|()| session.read_reply(id, self.limits.call))
        {
            Ok(reply) => reply,
            Err(_) => {
                self.reap();
                return Err(AdapterError::McpCold);
            }
        };
        // Check for peer error (protocol error) - same pattern as invoke()
        if let Some(error) = reply.get("error") {
            let peer_error = serde_json::json!({
                "code": error.get("code").cloned().unwrap_or(serde_json::Value::Null),
                "message": error.get("message").cloned().unwrap_or(serde_json::Value::Null),
                "data": error.get("data").cloned().unwrap_or(serde_json::Value::Null),
            });
            return Err(AdapterError::McpToolError(peer_error));
        }
        Ok(reply)
    }

    /// The stats of one answered request on this warm session.
    fn stats(&self, output: String) -> SessionStats {
        SessionStats {
            kind: AdapterKind::Mcp,
            session_id: self.session_id,
            establishments: self.establishments,
            calls: self.calls,
            warm: true,
            output,
            pid: self.pid,
            era: self.era,
            protocol_version: self.protocol_version.clone(),
        }
    }

    /// Close the session the same way every other path does.
    pub(crate) fn close(&mut self) {
        if let Some(mut session) = self.session.take() {
            session.finish(self.limits.shutdown);
        }
        self.pid = None;
        self.era = None;
    }

    fn reap(&mut self) {
        if let Some(mut session) = self.session.take() {
            session.finish(Duration::ZERO);
        }
        self.pid = None;
        self.era = None;
    }

    fn probe(&self, session: &mut Session) -> Result<(McpEra, String), SessionFailure> {
        let id = crate::next_session_id();
        let request = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "server/discover",
            "params": { "_meta": modern_meta(SUPPORTED_MCP_VERSIONS[0]) },
        });
        session.write_message(&request)?;
        match session.read_reply(id, self.limits.probe) {
            Ok(reply) => {
                if let Some(result) = reply.get("result") {
                    let listed = result
                        .get("supportedVersions")
                        .and_then(|value| value.as_array())
                        .map(|items| {
                            items
                                .iter()
                                .filter_map(|item| item.as_str())
                                .collect::<Vec<_>>()
                        })
                        .unwrap_or_default();
                    let version = pick_supported(&listed, SUPPORTED_MCP_VERSIONS[0]);
                    return Ok((McpEra::Modern, version));
                }
                let error = reply.get("error").ok_or(SessionFailure::Protocol)?;
                if error.get("code").and_then(|code| code.as_i64()) == Some(-32022) {
                    return self.retry_unsupported(session, error);
                }
                self.initialize(session)
            }
            // Any other outcome — no answer inside the probe timeout, a peer
            // that closed, a line that is not protocol — means this peer does
            // not speak `server/discover`. Fall back to the legacy handshake
            // unless the channel is already gone.
            Err(SessionFailure::Timeout) => self.initialize(session),
            Err(failure) => Err(failure),
        }
    }

    /// `-32022`: modern peer, wrong version. Retry on its list, never on
    /// `initialize`.
    fn retry_unsupported(
        &self,
        session: &mut Session,
        error: &serde_json::Value,
    ) -> Result<(McpEra, String), SessionFailure> {
        let supported: Vec<&str> = error
            .get("data")
            .and_then(|data| data.get("supported"))
            .and_then(|value| value.as_array())
            .map(|items| items.iter().filter_map(|item| item.as_str()).collect())
            .unwrap_or_default();
        let chosen = pick_supported(&supported, "");
        if chosen.is_empty() {
            return Err(SessionFailure::Protocol);
        }
        let id = crate::next_session_id();
        let request = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "server/discover",
            "params": { "_meta": modern_meta(&chosen) },
        });
        session.write_message(&request)?;
        let reply = session.read_reply(id, self.limits.call)?;
        let result = reply.get("result").ok_or(SessionFailure::Protocol)?;
        let version = result
            .get("protocolVersion")
            .and_then(|value| value.as_str())
            .map(str::to_string)
            .unwrap_or(chosen);
        Ok((McpEra::Modern, version))
    }

    fn initialize(&self, session: &mut Session) -> Result<(McpEra, String), SessionFailure> {
        let id = crate::next_session_id();
        let request = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "initialize",
            "params": {
                "protocolVersion": LEGACY_MCP_VERSION,
                "capabilities": {},
                "clientInfo": { "name": "crevv", "version": "0.0.0" },
            },
        });
        session.write_message(&request)?;
        let reply = session.read_reply(id, self.limits.call)?;
        let result = reply.get("result").ok_or(SessionFailure::Protocol)?;
        let version = result
            .get("protocolVersion")
            .and_then(|value| value.as_str())
            .map(str::to_string)
            .unwrap_or_else(|| LEGACY_MCP_VERSION.to_string());
        session.write_message(&serde_json::json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized",
        }))?;
        Ok((McpEra::Legacy, version))
    }
}

impl Drop for McpSession {
    fn drop(&mut self) {
        self.close();
    }
}

/// The `_meta` block a modern (`2026-07-28`) request must carry.
///
/// Three namespaced keys, no bare `protocolVersion`: the version is declared
/// on every request in that era, and the client identifies itself next to it.
fn modern_meta(version: &str) -> serde_json::Value {
    serde_json::json!({
        "io.modelcontextprotocol/protocolVersion": version,
        "io.modelcontextprotocol/clientInfo": {
            "name": "crevv",
            "version": env!("CARGO_PKG_VERSION"),
        },
        "io.modelcontextprotocol/clientCapabilities": {},
    })
}

/// The newest version both sides support, or `fallback` when the peer listed
/// nothing usable. Implemented over an explicit list so adding a supported
/// version never changes the decision logic.
fn pick_supported(candidates: &[&str], fallback: &str) -> String {
    pick_from(SUPPORTED_MCP_VERSIONS, candidates).unwrap_or_else(|| fallback.to_string())
}

fn pick_from(ours: &[&str], theirs: &[&str]) -> Option<String> {
    ours.iter()
        .find(|version| theirs.contains(version))
        .map(|version| (*version).to_string())
}

fn result_text(reply: &serde_json::Value) -> String {
    match reply.get("result") {
        Some(result) => serde_json::to_string(result).unwrap_or_default(),
        None => serde_json::to_string(reply).unwrap_or_default(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{
        mcp_spec, mcp_spec_with, steady_limits, unique_log_path, unique_pid_path, wait_for_pid_file,
    };
    use std::path::PathBuf;

    /// The call the fixture answers with a fixed success result.
    const ECHO_CALL: &str = r#"{"name":"echo","arguments":{}}"#;

    fn spec(mode: &str, tag: &str) -> (LaunchSpec, PathBuf, PathBuf) {
        let pid_file = unique_pid_path(&format!("mcp-{tag}"));
        let log = unique_log_path(&format!("mcp-{tag}"));
        let spec = mcp_spec_with(
            mode,
            &[
                ("MCP_FIXTURE_PID_FILE", pid_file.to_str().unwrap()),
                ("MCP_FIXTURE_LOG", log.to_str().unwrap()),
            ],
        );
        (spec, pid_file, log)
    }

    /// Deadlines for the cases that assert a timeout.
    ///
    /// The probe still has to outlast a slow child start, because a peer that
    /// is spawned but not yet scheduled looks exactly like a silent peer; three
    /// seconds is a hundred times the measured start on this machine and it
    /// keeps `probe + call + one second of slack` at the five second
    /// "does not hang" bound.
    fn limits(probe: Duration, call: Duration) -> SessionLimits {
        SessionLimits {
            probe,
            call,
            shutdown: Duration::from_secs(2),
        }
    }

    /// How long a peer that never answers may take to prove it ran at all.
    ///
    /// A child that has been spawned can wait a long time for its first slice
    /// when the machine is busy. Each attempt ends with that child killed, so
    /// the only way to see it is to try again; the budget bounds the trying.
    const SILENT_BUDGET: Duration = Duration::from_secs(60);

    fn pid_in_file(path: &PathBuf) -> Option<u32> {
        std::fs::read_to_string(path).ok()?.trim().parse().ok()
    }

    fn log_lines(path: &PathBuf) -> Vec<String> {
        std::fs::read_to_string(path)
            .unwrap_or_default()
            .lines()
            .map(str::to_string)
            .collect()
    }

    /// One parsed entry per request the peer logged.
    fn log_entries(path: &PathBuf) -> Vec<serde_json::Value> {
        log_lines(path)
            .iter()
            .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
            .collect()
    }

    /// The `tools/list` answer the fixture sends, which is the listing golden.
    fn tools_list_golden() -> serde_json::Value {
        serde_json::json!({
            "tools": [ { "name": "echo", "description": "echo input" } ]
        })
    }

    /// The three-key modern `_meta` shape, checked on one logged request.
    fn assert_meta_is_conforming(meta: &serde_json::Value, version: &str) {
        let fields = meta.as_object().expect("_meta must be an object");
        assert_eq!(fields.len(), 3, "three namespaced keys only: {meta}");
        assert_eq!(
            fields["io.modelcontextprotocol/protocolVersion"], version,
            "wrong protocol version in {meta}"
        );
        assert_eq!(
            fields["io.modelcontextprotocol/clientInfo"]["name"],
            "crevv"
        );
        assert_eq!(
            fields["io.modelcontextprotocol/clientInfo"]["version"],
            env!("CARGO_PKG_VERSION")
        );
        assert_eq!(
            fields["io.modelcontextprotocol/clientCapabilities"],
            serde_json::json!({})
        );
        assert!(
            !fields.contains_key("protocolVersion"),
            "a bare protocolVersion is not the modern shape: {meta}"
        );
    }

    /// The method names in the order the peer read them.
    fn log_methods(entries: &[serde_json::Value]) -> Vec<String> {
        entries
            .iter()
            .map(|entry| entry["method"].as_str().unwrap_or("<missing>").to_string())
            .collect()
    }

    /// The peer logs a request when it reads the line, so wait for the count
    /// instead of sleeping a fixed time.
    fn wait_for_log(path: &PathBuf, expected: usize) -> Vec<serde_json::Value> {
        let deadline = std::time::Instant::now() + Duration::from_secs(15);
        loop {
            let entries = log_entries(path);
            if entries.len() >= expected {
                return entries;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "peer log stayed at {:?}",
                entries
            );
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn mcp_probe_selects_modern() {
        let (launch, pid_file, log) = spec("modern", "modern");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        mcp.ensure();

        let snapshot = mcp.snapshot();
        assert_eq!(snapshot.era, Some(McpEra::Modern));
        assert_eq!(snapshot.protocol_version.as_deref(), Some("2026-07-28"));
        assert!(snapshot.warm);
        assert_eq!(snapshot.establishments, 1);
        let pid = snapshot.pid.expect("pid after establish");
        assert_eq!(Some(pid), Some(wait_for_pid_file(&pid_file)));
        assert_ne!(pid, std::process::id());

        let lines = log_methods(&wait_for_log(&log, 1));
        assert_eq!(lines.first().map(String::as_str), Some("server/discover"));
        assert!(!lines.iter().any(|line| line == "initialize"));
    }

    #[test]
    fn mcp_retries_unsupported_version() {
        let (launch, _pid_file, log) = spec("unsupported", "unsupported");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        mcp.ensure();

        let snapshot = mcp.snapshot();
        assert_eq!(snapshot.era, Some(McpEra::Modern));
        // The peer answers only when the retried version is on its list, so a
        // successful retry is itself the check that the version was legal.
        assert_eq!(snapshot.protocol_version.as_deref(), Some("2025-11-25"));
        let lines = log_methods(&wait_for_log(&log, 2));
        assert_eq!(lines, vec!["server/discover", "server/discover"]);
        assert!(!lines.iter().any(|line| line == "initialize"));
    }

    #[test]
    fn mcp_falls_back_to_initialize() {
        let (launch, _pid_file, log) = spec("legacy", "legacy");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        mcp.ensure();

        let snapshot = mcp.snapshot();
        assert_eq!(snapshot.era, Some(McpEra::Legacy));
        assert_eq!(snapshot.protocol_version.as_deref(), Some("2025-11-25"));
        assert!(snapshot.warm);
        let lines = log_methods(&wait_for_log(&log, 3));
        assert_eq!(
            lines,
            vec!["server/discover", "initialize", "notifications/initialized"]
        );
    }

    #[test]
    fn mcp_falls_back_when_probe_silent() {
        let (launch, _pid_file, log) = spec("silent", "silent");
        let probe = Duration::from_secs(3);
        let call = Duration::from_secs(1);
        let mut mcp = McpSession::new(Some(launch), limits(probe, call));
        let budget = probe + call + Duration::from_secs(1);

        // This peer never answers, so the session cannot be established; what
        // matters is that the probe timed out and the legacy handshake was
        // actually attempted. The peer's own log is the only witness, and a
        // child that is spawned but not yet scheduled writes nothing and looks
        // exactly like a silent peer — so keep asking until the log shows the
        // peer read both requests. `ensure` is still judged on its own
        // deadlines every time round, and a failed ensure cannot leave a warm
        // session behind, so retrying cannot hide a hang.
        let deadline = std::time::Instant::now() + SILENT_BUDGET;
        let lines = loop {
            let started = std::time::Instant::now();
            mcp.ensure();
            assert!(
                started.elapsed() < budget,
                "a silent peer must not hang ensure: {:?} > {budget:?}",
                started.elapsed()
            );
            let lines = log_methods(&log_entries(&log));
            if !lines.is_empty() && lines.iter().any(|line| line == "initialize") {
                break lines;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "the silent peer never ran, so the fallback could not be observed; log {lines:?}"
            );
        };

        assert_eq!(lines.first().map(String::as_str), Some("server/discover"));
        assert!(lines.iter().any(|line| line == "initialize"));
        assert!(!mcp.snapshot().warm);
    }

    #[test]
    fn mcp_probes_once_per_session() {
        let (launch, _pid_file, log) = spec("modern", "once");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        mcp.ensure();
        mcp.ensure();
        let first = mcp.invoke(ECHO_CALL).unwrap();
        let second = mcp.invoke(ECHO_CALL).unwrap();

        assert_eq!(first.establishments, 1);
        assert_eq!(second.calls, 2);
        assert!(second.output.contains("echo"));
        let lines = log_methods(&wait_for_log(&log, 3));
        let probes = lines
            .iter()
            .filter(|line| *line == "server/discover" || *line == "initialize")
            .count();
        assert_eq!(probes, 1, "the era must be probed exactly once");
        assert_eq!(
            lines.iter().filter(|line| *line == "tools/call").count(),
            2,
            "each call goes out as tools/call"
        );
    }

    /// Historic name: this case predates business calls and used to assert
    /// `tools/list` here. It keeps the name so the regression trail stays
    /// readable, and now asserts the request one call actually sends.
    #[test]
    fn mcp_invokes_tools_list_in_legacy_era() {
        let (launch, _pid_file, log) = spec("legacy", "legacy-call");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        mcp.ensure();
        let stats = mcp.invoke(ECHO_CALL).expect("legacy call");

        assert_eq!(stats.era, Some(McpEra::Legacy));
        assert_eq!(stats.calls, 1);
        assert_eq!(stats.establishments, 1);
        assert!(stats.output.contains("echo"));
        let lines = log_methods(&wait_for_log(&log, 4));
        assert_eq!(
            lines,
            vec![
                "server/discover",
                "initialize",
                "notifications/initialized",
                "tools/call"
            ]
        );
    }

    /// AC-CALL-3 / AC-CALL-11: a modern request carries the three namespaced
    /// keys, and the version it declares depends on the kind of request: the
    /// probe sends the preferred version, `tools/*` send the negotiated one.
    #[test]
    fn mcp_modern_requests_carry_the_namespaced_meta() {
        let (launch, _pid_file, log) = spec("modern", "meta-modern");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        mcp.ensure();
        assert_eq!(
            mcp.snapshot().protocol_version.as_deref(),
            Some("2026-07-28")
        );
        mcp.invoke(ECHO_CALL).expect("a warm call");

        let entries = wait_for_log(&log, 2);
        assert_eq!(entries[0]["method"], "server/discover");
        assert_eq!(entries[0]["probe_round"], 1);
        assert_meta_is_conforming(&entries[0]["params"]["_meta"], "2026-07-28");

        assert_eq!(entries[1]["method"], "tools/call");
        assert_eq!(entries[1]["params"]["name"], "echo");
        assert_eq!(entries[1]["probe_round"], serde_json::Value::Null);
        assert_meta_is_conforming(&entries[1]["params"]["_meta"], "2026-07-28");
    }

    /// AC-CALL-3: the `-32022` retry declares the version the peer picked, and
    /// it is still the same probe round.
    #[test]
    fn mcp_retry_declares_the_peer_chosen_version() {
        let (launch, _pid_file, log) = spec("unsupported", "meta-retry");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        mcp.ensure();
        assert_eq!(
            mcp.snapshot().protocol_version.as_deref(),
            Some("2025-11-25")
        );

        let entries = wait_for_log(&log, 2);
        assert_eq!(entries[0]["method"], "server/discover");
        assert_eq!(entries[0]["probe_round"], 1);
        assert_meta_is_conforming(&entries[0]["params"]["_meta"], "2026-07-28");
        assert_eq!(entries[1]["method"], "server/discover");
        assert_eq!(
            entries[1]["probe_round"], 1,
            "a -32022 retry belongs to the round it follows"
        );
        assert_meta_is_conforming(&entries[1]["params"]["_meta"], "2025-11-25");
    }

    /// AC-CALL-3 / AC-CALL-11: legacy `tools/*` requests carry no `_meta`, and
    /// the legacy `initialize` keeps its top-level `protocolVersion`.
    #[test]
    fn mcp_legacy_requests_declare_the_version_only_in_initialize() {
        let (launch, _pid_file, log) = spec("legacy", "meta-legacy");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        mcp.ensure();
        mcp.invoke(ECHO_CALL).expect("a warm legacy call");

        let entries = wait_for_log(&log, 4);
        assert_eq!(
            log_methods(&entries),
            vec![
                "server/discover",
                "initialize",
                "notifications/initialized",
                "tools/call"
            ]
        );
        // The probe is the one modern-shaped request even for a legacy peer:
        // it declares the version it is trying. Everything the session sends
        // afterwards, once the era is legacy, relies on `initialize`.
        assert_meta_is_conforming(&entries[0]["params"]["_meta"], "2026-07-28");
        for entry in &entries[1..] {
            assert!(
                entry["params"].get("_meta").is_none(),
                "a legacy request declares no per-request _meta: {entry}"
            );
        }
        assert_eq!(entries[0]["probe_round"], 1);
        assert_eq!(
            entries[1]["probe_round"], 1,
            "the legacy fallback is part of the same round"
        );
        assert_eq!(entries[1]["params"]["protocolVersion"], "2025-11-25");
        assert_eq!(
            entries[2]["params"],
            serde_json::Value::Null,
            "a notification has no params"
        );
        assert_eq!(entries[3]["probe_round"], serde_json::Value::Null);
        assert_eq!(
            entries[3]["params"],
            serde_json::json!({ "name": "echo", "arguments": {} }),
            "a legacy tools/call declares no _meta, only the call itself"
        );
    }

    /// AC-CALL-1: listing answers the peer's own result and is not a business
    /// call, so the call counter stays where it was.
    #[test]
    fn mcp_lists_tools_without_counting_a_call() {
        let (launch, _pid_file, log) = spec("modern", "list");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        assert_eq!(mcp.list().unwrap_err(), AdapterError::McpCold);

        mcp.ensure();
        let first = mcp.list().expect("a warm listing");
        let second = mcp.list().expect("a second listing");

        assert_eq!(first.establishments, 1);
        assert_eq!(first.calls, 0);
        assert_eq!(second.calls, 0, "listing is not a business call");
        assert!(first.warm && second.warm);
        assert_eq!(mcp.snapshot().calls, 0);
        assert_eq!(second.session_id, first.session_id);
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&second.output).expect("json output"),
            tools_list_golden()
        );
        let methods = log_methods(&wait_for_log(&log, 3));
        assert_eq!(
            methods
                .iter()
                .filter(|method| *method == "tools/list")
                .count(),
            2,
            "each listing goes out as tools/list: {methods:?}"
        );
    }

    /// AC-CALL-7 (timeout path): a peer that answers the handshake and the
    /// listing but never answers a call makes the call time out, and the
    /// session is reclaimed with its child. The narrow call deadline is a test
    /// construction, not a product setting, so this case stays short.
    #[test]
    fn mcp_call_timeout_reclaims_the_session() {
        let (launch, _pid_file, log) = spec("silent-after-init", "timeout");
        let mut mcp = McpSession::new(
            Some(launch),
            limits(Duration::from_secs(20), Duration::from_millis(300)),
        );
        mcp.ensure();
        let warmed = mcp.snapshot();
        assert!(warmed.warm, "the peer must be warm before the call");
        let pid = warmed.pid.expect("a pid once warm");
        assert_eq!(warmed.calls, 0);

        let started = std::time::Instant::now();
        let failure = mcp
            .invoke(ECHO_CALL)
            .expect_err("a peer that never answers must time out");
        assert_eq!(failure, AdapterError::McpCold);
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "the narrow call deadline must bound this case: {:?}",
            started.elapsed()
        );

        let after = mcp.snapshot();
        assert!(!after.warm);
        assert_eq!(after.pid, None);
        assert_eq!(after.calls, 0, "a timed-out call is not a call");
        assert_eq!(after.era, None);
        assert!(
            crate::session::wait_until_dead(pid),
            "pid {pid} survived a timed-out call"
        );
        let methods = log_methods(&log_entries(&log));
        assert!(
            methods.iter().any(|method| method == "tools/call"),
            "the peer must have received the call: {methods:?}"
        );
    }

    /// AC-CALL-4 / AC-CALL-7 (protocol break): a reply with neither `result`
    /// nor `error` is not an answer, so the session is reclaimed rather than
    /// handed back as a result.
    #[test]
    fn mcp_call_reclaims_the_session_when_the_reply_is_not_an_answer() {
        let (launch, _pid_file, _log) = spec("broken-reply", "broken");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        mcp.ensure();
        let pid = mcp.snapshot().pid.expect("a pid once warm");

        let failure = mcp
            .invoke(ECHO_CALL)
            .expect_err("a frame with neither result nor error is a broken channel");
        assert_eq!(failure, AdapterError::McpCold);
        let after = mcp.snapshot();
        assert!(!after.warm);
        assert_eq!(after.pid, None);
        assert_eq!(after.calls, 0);
        assert!(
            crate::session::wait_until_dead(pid),
            "pid {pid} survived a broken reply"
        );
    }

    /// AC-CALL-8: calls do not open a new probe round, in either era.
    #[test]
    fn mcp_calls_do_not_open_a_new_probe_round() {
        for mode in ["modern", "legacy"] {
            let (launch, _pid_file, log) = spec(mode, &format!("round-{mode}"));
            let mut mcp = McpSession::new(Some(launch), steady_limits());
            mcp.ensure();
            mcp.invoke(ECHO_CALL).expect("a first call");
            mcp.invoke(ECHO_CALL).expect("a second call");

            let expected = if mode == "modern" { 3 } else { 5 };
            let entries = wait_for_log(&log, expected);
            let rounds: Vec<i64> = entries
                .iter()
                .filter_map(|entry| entry["probe_round"].as_i64())
                .collect();
            assert!(
                !rounds.is_empty() && rounds.iter().all(|round| *round == 1),
                "{mode}: two calls stay in the probe round the session opened: {rounds:?}"
            );
            assert_eq!(
                entries
                    .iter()
                    .filter(|entry| entry["method"] == "tools/call")
                    .count(),
                2,
                "{mode}: both calls went out"
            );
        }
    }

    #[test]
    fn mcp_rejects_cold_call() {
        let mut mcp = McpSession::new(Some(mcp_spec("modern")), SessionLimits::default());
        assert_eq!(mcp.invoke(ECHO_CALL).unwrap_err(), AdapterError::McpCold);
        let snapshot = mcp.snapshot();
        assert_eq!(snapshot.establishments, 0);
        assert_eq!(snapshot.calls, 0);
        assert_eq!(snapshot.pid, None);
        assert_eq!(snapshot.era, None);
        assert!(!snapshot.warm);
    }

    #[test]
    fn mcp_reports_unready_without_a_launcher() {
        let mut mcp = McpSession::new(None, SessionLimits::default());
        mcp.ensure();
        assert_eq!(mcp.invoke(ECHO_CALL).unwrap_err(), AdapterError::McpCold);
        assert_eq!(mcp.snapshot().establishments, 0);
        assert!(!mcp.snapshot().warm);
    }

    #[test]
    fn ensure_failure_leaves_no_child() {
        let (launch, pid_file, _log) = spec("silent", "fail");
        let mut mcp = McpSession::new(
            Some(launch),
            limits(Duration::from_secs(3), Duration::from_secs(1)),
        );

        // The peer writes its pid at startup, so the file is the proof that the
        // child the session spawned actually ran. A child that never got a
        // slice cannot be judged, so try again until one does; every attempt
        // re-checks that a failed ensure left nothing warm and no pid behind.
        let deadline = std::time::Instant::now() + SILENT_BUDGET;
        let spawned = loop {
            mcp.ensure();
            let snapshot = mcp.snapshot();
            assert!(!snapshot.warm);
            assert_eq!(snapshot.establishments, 0);
            assert_eq!(snapshot.pid, None);
            if let Some(pid) = pid_in_file(&pid_file) {
                break pid;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "the silent peer never started, so no spawned child could be judged; pid file {}",
                pid_file.display()
            );
        };
        assert!(
            crate::session::wait_until_dead(spawned),
            "pid {spawned} survived a failed ensure"
        );
    }

    #[test]
    fn version_selection_follows_list_order() {
        // Adding a version at the head of our list changes which one is
        // picked, with no change to the decision logic.
        assert_eq!(
            pick_from(
                &["9999-01-01", "2026-07-28", "2025-11-25"],
                &["2026-07-28", "9999-01-01"]
            ),
            Some("9999-01-01".to_string())
        );
        assert_eq!(
            pick_from(SUPPORTED_MCP_VERSIONS, &["2025-11-25"]),
            Some("2025-11-25".to_string())
        );
        assert_eq!(pick_from(SUPPORTED_MCP_VERSIONS, &["1900-01-01"]), None);
        assert_eq!(pick_supported(&[], "2026-07-28"), "2026-07-28");
    }

    /// AC-CALL-3 / AC-CALL-11: the modern `_meta` carries three namespaced
    /// keys and no bare `protocolVersion`.
    #[test]
    fn modern_meta_carries_the_three_namespaced_keys() {
        let meta = modern_meta("2026-07-28");
        let fields = meta.as_object().expect("_meta is an object");
        assert_eq!(
            fields.len(),
            3,
            "exactly three keys, no bare protocolVersion: {meta}"
        );
        assert_eq!(
            fields["io.modelcontextprotocol/protocolVersion"],
            "2026-07-28"
        );
        let client = &fields["io.modelcontextprotocol/clientInfo"];
        assert_eq!(client["name"], "crevv");
        assert_eq!(client["version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(
            fields["io.modelcontextprotocol/clientCapabilities"],
            serde_json::json!({})
        );
        assert!(
            !fields.contains_key("protocolVersion"),
            "the bare key is not the modern shape"
        );
    }

    /// AC-CALL-2: the caller's `input` object, read without a session.
    #[test]
    fn parse_mcp_call_input_applies_the_shape_rules() {
        let omitted = parse_mcp_call_input(r#"{"name":"echo"}"#).expect("arguments omitted");
        assert_eq!(omitted.name, "echo");
        assert_eq!(omitted.arguments, serde_json::json!({}));

        let empty =
            parse_mcp_call_input(r#"{"name":"echo","arguments":{}}"#).expect("empty object");
        assert_eq!(empty.arguments, serde_json::json!({}));

        let nested = parse_mcp_call_input(
            r#"{"name":"echo","arguments":{"a":{"b":[1,null,{"c":true}]},"d":"e"}}"#,
        )
        .expect("nested arguments");
        assert_eq!(
            nested.arguments,
            serde_json::json!({"a": {"b": [1, null, {"c": true}]}, "d": "e"})
        );

        for bad in [
            r#"{"name":"echo","arguments":null}"#,
            r#"{"name":"echo","arguments":[]}"#,
            r#"{"name":"echo","arguments":["a"]}"#,
            r#"{"name":"echo","arguments":"text"}"#,
            r#"{"name":"echo","arguments":7}"#,
            r#"{"name":"echo","arguments":false}"#,
            r#"{"arguments":{}}"#,
            r#"{"name":"","arguments":{}}"#,
            r#"{"name":7,"arguments":{}}"#,
            r#"{"name":null,"arguments":{}}"#,
            r#"["name","echo"]"#,
            r#""echo""#,
            r#"7"#,
            r#"null"#,
            r#"not json"#,
        ] {
            assert!(
                parse_mcp_call_input(bad).is_err(),
                "this input must be refused: {bad}"
            );
        }
    }

    /// Smoke test: `list_resources` works in modern era, does not count as a call.
    #[test]
    fn list_resources_smoke_modern() {
        let (launch, _pid_file, log) = spec("modern", "list-resources-modern");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        assert_eq!(mcp.list_resources().unwrap_err(), AdapterError::McpCold);

        mcp.ensure();
        let first = mcp.list_resources().expect("a warm listing");
        let second = mcp.list_resources().expect("a second listing");

        assert_eq!(first.establishments, 1);
        assert_eq!(first.calls, 0);
        assert_eq!(second.calls, 0, "listing is not a business call");
        assert!(first.warm && second.warm);
        assert_eq!(mcp.snapshot().calls, 0);
        assert_eq!(second.session_id, first.session_id);
        let methods = log_methods(&wait_for_log(&log, 3));
        assert_eq!(
            methods
                .iter()
                .filter(|method| *method == "resources/list")
                .count(),
            2,
            "each listing goes out as resources/list: {methods:?}"
        );
    }

    /// Smoke test: `list_resources` works in legacy era, does not count as a call.
    #[test]
    fn list_resources_smoke_legacy() {
        let (launch, _pid_file, log) = spec("legacy", "list-resources-legacy");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        assert_eq!(mcp.list_resources().unwrap_err(), AdapterError::McpCold);

        mcp.ensure();
        let first = mcp.list_resources().expect("a warm listing");
        let second = mcp.list_resources().expect("a second listing");

        assert_eq!(first.establishments, 1);
        assert_eq!(first.calls, 0);
        assert_eq!(second.calls, 0);
        assert!(first.warm && second.warm);
        assert_eq!(mcp.snapshot().calls, 0);
        let methods = log_methods(&wait_for_log(&log, 4));
        assert_eq!(
            methods
                .iter()
                .filter(|method| *method == "resources/list")
                .count(),
            2,
        );
    }

    /// Smoke test: `read_resource` works in modern era, increments calls.
    #[test]
    fn read_resource_smoke_modern() {
        let (launch, _pid_file, log) = spec("modern", "read-resource-modern");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        assert_eq!(
            mcp.read_resource("file:///test").unwrap_err(),
            AdapterError::McpCold
        );

        mcp.ensure();
        let stats = mcp
            .read_resource("file:///test/resource")
            .expect("a warm read");

        assert_eq!(stats.establishments, 1);
        assert_eq!(stats.calls, 1, "reading is a business call");
        assert!(stats.warm);
        assert_eq!(stats.era, Some(McpEra::Modern));
        let methods = log_methods(&wait_for_log(&log, 2));
        assert_eq!(methods[0], "server/discover");
        assert_eq!(methods[1], "resources/read");
    }

    /// Smoke test: `read_resource` works in legacy era, increments calls.
    #[test]
    fn read_resource_smoke_legacy() {
        let (launch, _pid_file, log) = spec("legacy", "read-resource-legacy");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        assert_eq!(
            mcp.read_resource("file:///test").unwrap_err(),
            AdapterError::McpCold
        );

        mcp.ensure();
        let stats = mcp
            .read_resource("file:///test/resource")
            .expect("a warm read");

        assert_eq!(stats.establishments, 1);
        assert_eq!(stats.calls, 1);
        assert!(stats.warm);
        assert_eq!(stats.era, Some(McpEra::Legacy));
        let methods = log_methods(&wait_for_log(&log, 4));
        assert_eq!(
            methods,
            vec![
                "server/discover",
                "initialize",
                "notifications/initialized",
                "resources/read"
            ]
        );
    }

    /// Smoke test: `list_prompts` works in modern era, does not count as a call.
    #[test]
    fn list_prompts_smoke_modern() {
        let (launch, _pid_file, log) = spec("modern", "list-prompts-modern");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        assert_eq!(mcp.list_prompts().unwrap_err(), AdapterError::McpCold);

        mcp.ensure();
        let first = mcp.list_prompts().expect("a warm listing");
        let second = mcp.list_prompts().expect("a second listing");

        assert_eq!(first.establishments, 1);
        assert_eq!(first.calls, 0);
        assert_eq!(second.calls, 0, "listing is not a business call");
        assert!(first.warm && second.warm);
        assert_eq!(mcp.snapshot().calls, 0);
        assert_eq!(second.session_id, first.session_id);
        let methods = log_methods(&wait_for_log(&log, 3));
        assert_eq!(
            methods
                .iter()
                .filter(|method| *method == "prompts/list")
                .count(),
            2,
            "each listing goes out as prompts/list: {methods:?}"
        );
    }

    /// Smoke test: `list_prompts` works in legacy era, does not count as a call.
    #[test]
    fn list_prompts_smoke_legacy() {
        let (launch, _pid_file, log) = spec("legacy", "list-prompts-legacy");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        assert_eq!(mcp.list_prompts().unwrap_err(), AdapterError::McpCold);

        mcp.ensure();
        let first = mcp.list_prompts().expect("a warm listing");
        let second = mcp.list_prompts().expect("a second listing");

        assert_eq!(first.establishments, 1);
        assert_eq!(first.calls, 0);
        assert_eq!(second.calls, 0);
        assert!(first.warm && second.warm);
        assert_eq!(mcp.snapshot().calls, 0);
        let methods = log_methods(&wait_for_log(&log, 4));
        assert_eq!(
            methods
                .iter()
                .filter(|method| *method == "prompts/list")
                .count(),
            2,
        );
    }

    /// Smoke test: `get_prompt` works in modern era, increments calls.
    #[test]
    fn get_prompt_smoke_modern() {
        let (launch, _pid_file, log) = spec("modern", "get-prompt-modern");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        assert_eq!(
            mcp.get_prompt("test", None).unwrap_err(),
            AdapterError::McpCold
        );

        mcp.ensure();
        let stats = mcp.get_prompt("test_prompt", None).expect("a warm get");

        assert_eq!(stats.establishments, 1);
        assert_eq!(stats.calls, 1, "getting a prompt is a business call");
        assert!(stats.warm);
        assert_eq!(stats.era, Some(McpEra::Modern));
        let methods = log_methods(&wait_for_log(&log, 2));
        assert_eq!(methods[0], "server/discover");
        assert_eq!(methods[1], "prompts/get");
    }

    /// Smoke test: `get_prompt` works in legacy era, increments calls.
    #[test]
    fn get_prompt_smoke_legacy() {
        let (launch, _pid_file, log) = spec("legacy", "get-prompt-legacy");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        assert_eq!(
            mcp.get_prompt("test", None).unwrap_err(),
            AdapterError::McpCold
        );

        mcp.ensure();
        let stats = mcp.get_prompt("test_prompt", None).expect("a warm get");

        assert_eq!(stats.establishments, 1);
        assert_eq!(stats.calls, 1);
        assert!(stats.warm);
        assert_eq!(stats.era, Some(McpEra::Legacy));
        let methods = log_methods(&wait_for_log(&log, 4));
        assert_eq!(
            methods,
            vec![
                "server/discover",
                "initialize",
                "notifications/initialized",
                "prompts/get"
            ]
        );
    }
}
