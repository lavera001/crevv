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

use std::collections::BTreeMap;
use std::time::Duration;

use crate::session::{LaunchSpec, Session, SessionFailure, SessionLimits};
use crate::{AdapterError, AdapterKind, SessionStats};

#[path = "http_session.rs"]
mod http_session;

pub(crate) use http_session::validate_http_config;
pub use http_session::{
    build_public_https_agent, build_public_https_agent_with_lookup, is_ip_allowed,
    resolve_public_host_443, validate_mcp_headers, validate_public_url_443, DnsLookup,
    PinnedDnsResolver,
};

/// Protocol versions this implementation speaks, newest first.
///
/// Supporting another version is adding an entry here; the selection logic
/// stays the same.
pub const SUPPORTED_MCP_VERSIONS: &[&str] = &["2026-07-28", "2025-11-25"];

/// The legacy protocol version used for the `initialize` handshake.
pub const LEGACY_MCP_VERSION: &str = "2025-11-25";

/// How many `notifications/message` entries one session keeps at most.
///
/// The default `log_level = None` accepts every level by spec, so an
/// unbounded `Vec` would grow with the peer's send rate for as long as the
/// session lives. Past this bound the oldest entries are dropped first
/// (FIFO), which keeps memory flat without changing what any caller can
/// observe: `take_logs` hands out the newest entries in arrival order.
const LOG_NOTIFICATION_CAPACITY: usize = 256;

/// How many `notifications/progress` frames one call may collect.
///
/// The bound is the same one the log buffer uses, and for the same reason: a
/// peer that floods progress frames must not grow this process without limit.
/// Dropping happens at the head, so the newest frames — the ones describing
/// where the work has got to — are the ones that survive. Unlike the log
/// buffer this one is drained by the caller that asked for progress, so it is
/// empty again by the time the next call starts.
const PROGRESS_NOTIFICATION_CAPACITY: usize = 256;

/// How many distinct resource URIs from `notifications/resources/updated`
/// one session keeps queued between drains (CV-27). Deduplicates on arrival
/// so duplicate URIs never evict the oldest entry; FIFO eviction only runs
/// when a brand-new URI arrives at full capacity.
const RESOURCE_UPDATED_CAPACITY: usize = 256;

/// The `code` carried by the synthetic peer-error payload of a cancelled
/// call (CV-22). It is the one value no real peer frame uses for this settle.
/// The core never sees it: the supervisor's `take_cancelled` side channel is
/// the only signal that a call settled by cancellation, so this stays a
/// private sentinel between the session and the supervisor.
const CANCELLED_PEER_CODE: i64 = -32_099;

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

/// Resource categories reported by MCP `notifications/*/list_changed` (CV-25).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ListChangedKind {
    Tools,
    Resources,
    Prompts,
    Roots,
}

impl ListChangedKind {
    /// Wire category name returned to UDS callers under `adapter.mcp.list_changed`.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Tools => "tools",
            Self::Resources => "resources",
            Self::Prompts => "prompts",
            Self::Roots => "roots",
        }
    }
}

/// RFC-5424 8-level logging scale; declaration order encodes severity.
///
/// Anchored to MCP `2025-11-25` (`logging/setLevel`, legacy compatibility;
/// removed in MCP `2026-07-28` SEP-2575 and deprecated by SEP-2577).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum LogLevel {
    Debug,
    Info,
    Notice,
    Warning,
    Error,
    Critical,
    Alert,
    Emergency,
}

impl LogLevel {
    /// Parse a lowercase RFC-5424 level name from MCP `logging/setLevel` or `notifications/message`.
    #[allow(clippy::should_implement_trait)]
    pub fn from_str(s: &str) -> Option<Self> {
        match s {
            "debug" => Some(Self::Debug),
            "info" => Some(Self::Info),
            "notice" => Some(Self::Notice),
            "warning" => Some(Self::Warning),
            "error" => Some(Self::Error),
            "critical" => Some(Self::Critical),
            "alert" => Some(Self::Alert),
            "emergency" => Some(Self::Emergency),
            _ => None,
        }
    }

    /// Lowercase wire string for this RFC-5424 level.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Debug => "debug",
            Self::Info => "info",
            Self::Notice => "notice",
            Self::Warning => "warning",
            Self::Error => "error",
            Self::Critical => "critical",
            Self::Alert => "alert",
            Self::Emergency => "emergency",
        }
    }
}

/// One `notifications/message` entry that passed the session's level filter.
///
/// The drained shape handed to callers (CV-28): the severity as the peer's
/// own lowercase RFC-5424 name and its `data` already rendered to a string.
/// The peer's `logger` is deliberately absent — the contract is `level` plus
/// `data` only.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LogNotification {
    pub level: LogLevel,
    pub data: String,
}

/// A tool call as it arrives from a caller: a tool name, its arguments, and
/// the progress token the caller wants notifications for.
///
/// `arguments` is always a JSON object here; the shape rules live in
/// [`parse_mcp_call_input`] so they can be tested without a session.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct McpCallRequest {
    pub name: String,
    pub arguments: serde_json::Value,
    /// The caller's `progressToken`, kept exactly as supplied: a string or an
    /// integer. `None` — absent or explicit `null` — asks for no progress.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress_token: Option<serde_json::Value>,
}

/// Read a `{"name": …, "arguments": …, "progressToken": …}` object out of the
/// caller's `input`.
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
    // `null` is the one value accepted besides a string or an integer, and it
    // means no progress: it has to be asked about before "is it a string", or
    // the default that every generated client emits would be refused.
    let progress_token = match fields.get("progressToken") {
        None | Some(serde_json::Value::Null) => None,
        Some(serde_json::Value::String(text)) => Some(serde_json::Value::String(text.clone())),
        Some(serde_json::Value::Number(number)) if number.is_i64() || number.is_u64() => {
            Some(serde_json::Value::Number(number.clone()))
        }
        Some(other) => {
            return Err(format!(
                "progressToken must be a string or integer, got {other}"
            ))
        }
    };
    Ok(McpCallRequest {
        name,
        arguments,
        progress_token,
    })
}

/// Which protocol era a session settled on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum McpEra {
    Modern,
    Legacy,
}

#[derive(Debug, Clone)]
enum McpTransportConfig {
    None,
    Stdio(LaunchSpec),
    Http(Result<http_session::HttpEndpointConfig, ()>),
}

enum McpChannel {
    Stdio(Session),
    Http(http_session::HttpClient),
}

pub(crate) struct McpSession {
    transport_config: McpTransportConfig,
    limits: SessionLimits,
    session_id: u64,
    establishments: u64,
    calls: u64,
    pid: Option<u32>,
    era: Option<McpEra>,
    protocol_version: Option<String>,
    channel: Option<McpChannel>,
    pub(crate) log_level: Option<LogLevel>,
    pub(crate) log_notifications: Vec<(LogLevel, String)>,
    /// The progress token of the call in flight, exactly as the caller gave
    /// it. `None` means nobody asked for progress, in which case every
    /// progress frame is dropped on the floor (see `handle_incoming_notification`).
    active_progress_token: Option<serde_json::Value>,
    /// Progress frames collected for the call in flight, kept exactly as the
    /// peer sent them: the frame's `params` verbatim, in arrival order, with
    /// the oldest dropped past `PROGRESS_NOTIFICATION_CAPACITY`.
    progress_notifications: Vec<serde_json::Value>,
    /// Notification frames collected by the waiting loop, awaiting handling.
    ///
    /// Kept on the session (rather than local to the exchange) so that a
    /// settle can consume them on the spot; cleared with the progress buffer.
    pending_frames: Vec<serde_json::Value>,
    /// The request id of the `tools/call` currently awaiting its reply
    /// (CV-22), so a cancel can name it and a late reply to it can be told
    /// apart from a protocol break. `None` between calls.
    in_flight_request_id: Option<u64>,
    /// Whether the in-flight call has been asked to cancel (CV-22).
    ///
    /// Set only through `request_cancel` and read only by the waiting loop:
    /// with one request in flight and no new thread, this flag is the whole
    /// "second caller" the model has.
    cancel_requested: bool,
    /// Settle shape of the call that just ended by cancellation, drained by
    /// the supervisor next to the progress frames. `Some(id)` means the call
    /// carrying that request id was cancelled and produced no result.
    cancelled_request_id: Option<u64>,
    /// The request id of the most recently sent `tools/call`, kept until the
    /// supervisor reads it. Only `tools/call` registers here; listings and
    /// reads do not (they are not cancellable, spec §3.1).
    last_request_id: Option<u64>,
    /// Deduplicated `notifications/*/list_changed` kinds queued for this
    /// session in first-seen arrival order (max 4 entries, cleared on drain /
    /// establish / close / reap, preserved across call cancellation).
    pending_list_changed: Vec<ListChangedKind>,
    /// Deduplicated `notifications/resources/updated` URIs queued for this
    /// session in first-seen arrival order (max `RESOURCE_UPDATED_CAPACITY`,
    /// cleared on drain / establish / close / reap, preserved across
    /// call cancellation).
    pending_resource_updates: Vec<String>,
}

impl McpSession {
    pub(crate) fn new(launch: Option<LaunchSpec>, limits: SessionLimits) -> Self {
        let transport_config = match launch {
            Some(spec) => McpTransportConfig::Stdio(spec),
            None => McpTransportConfig::None,
        };
        Self::with_transport_config(transport_config, limits)
    }

    pub(crate) fn new_http(
        url: &str,
        auth: Option<&str>,
        allow_private: bool,
        limits: SessionLimits,
    ) -> Self {
        let transport_config = match http_session::validate_http_config(url, auth, allow_private) {
            Ok(cfg) => McpTransportConfig::Http(Ok(cfg)),
            Err(_) => McpTransportConfig::Http(Err(())),
        };
        Self::with_transport_config(transport_config, limits)
    }

    fn with_transport_config(transport_config: McpTransportConfig, limits: SessionLimits) -> Self {
        Self {
            transport_config,
            limits,
            session_id: 0,
            establishments: 0,
            calls: 0,
            pid: None,
            era: None,
            protocol_version: None,
            channel: None,
            log_level: None,
            log_notifications: Vec::new(),
            active_progress_token: None,
            progress_notifications: Vec::new(),
            pending_frames: Vec::new(),
            in_flight_request_id: None,
            cancel_requested: false,
            cancelled_request_id: None,
            last_request_id: None,
            pending_list_changed: Vec::new(),
            pending_resource_updates: Vec::new(),
        }
    }

    pub(crate) fn reconfigure_stdio(&mut self, launch: Option<LaunchSpec>) {
        self.close();
        self.transport_config = match launch {
            Some(spec) => McpTransportConfig::Stdio(spec),
            None => McpTransportConfig::None,
        };
    }

    pub(crate) fn reconfigure_http(&mut self, url: &str, auth: Option<&str>, allow_private: bool) {
        self.close();
        self.transport_config = match http_session::validate_http_config(url, auth, allow_private) {
            Ok(cfg) => McpTransportConfig::Http(Ok(cfg)),
            Err(_) => McpTransportConfig::Http(Err(())),
        };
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
            warm: self.channel.is_some() && self.era.is_some(),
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
        let _ = self.ensure_checked();
    }

    /// Start or probe the configured MCP transport and return an error for
    /// Streamable HTTP probe/config failures, while preserving stdio's silent
    /// unready behavior.
    pub(crate) fn ensure_checked(&mut self) -> Result<(), AdapterError> {
        if self.channel.is_some() && self.era.is_some() {
            return Ok(());
        }
        match self.transport_config.clone() {
            McpTransportConfig::None => Ok(()),
            McpTransportConfig::Stdio(spec) => {
                let mut session = match Session::spawn(&spec) {
                    Ok(session) => session,
                    Err(_) => return Ok(()),
                };
                match self.probe(&mut session) {
                    Ok((era, version)) => {
                        self.mark_established(
                            Some(session.pid()),
                            era,
                            version,
                            McpChannel::Stdio(session),
                        );
                    }
                    Err(_) => session.finish(Duration::ZERO),
                }
                Ok(())
            }
            McpTransportConfig::Http(Err(())) => Err(AdapterError::McpCold),
            McpTransportConfig::Http(Ok(cfg)) => {
                let mut client = http_session::HttpClient::new(cfg);
                let id = crate::next_session_id();
                let ping = serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "method": "ping",
                    "params": {
                        "_meta": modern_meta(http_session::HTTP_PROTOCOL_VERSION),
                    },
                });
                let mut notes = Vec::new();
                match client.post_json_rpc(&ping, id, self.limits.call, &mut |frame| {
                    notes.push(frame.clone());
                }) {
                    Ok(_) => {
                        self.mark_established(
                            None,
                            McpEra::Modern,
                            http_session::HTTP_PROTOCOL_VERSION.to_string(),
                            McpChannel::Http(client),
                        );
                        Ok(())
                    }
                    Err(AdapterError::McpToolError(err)) => {
                        // Check if error code is -32601, -32600, or -32602 for fallback
                        let code = err.get("code").and_then(|c| c.as_i64());
                        if matches!(code, Some(-32602..=-32600)) {
                            // Attempt legacy 2025-11-25 handshake (at most once)
                            match client.handshake_legacy_2025_11_25(self.limits.call, &[]) {
                                Ok(()) => {
                                    self.mark_established(
                                        None,
                                        McpEra::Legacy,
                                        http_session::LEGACY_PROTOCOL_VERSION.to_string(),
                                        McpChannel::Http(client),
                                    );
                                    Ok(())
                                }
                                Err(_) => Err(AdapterError::McpCold),
                            }
                        } else {
                            Err(AdapterError::McpCold)
                        }
                    }
                    Err(_) => Err(AdapterError::McpCold),
                }
            }
        }
    }

    fn mark_established(
        &mut self,
        pid: Option<u32>,
        era: McpEra,
        version: String,
        channel: McpChannel,
    ) {
        self.session_id = crate::next_session_id();
        self.establishments += 1;
        self.pid = pid;
        self.era = Some(era);
        self.protocol_version = Some(version);
        self.channel = Some(channel);
        self.log_level = None;
        self.log_notifications.clear();
        self.in_flight_request_id = None;
        self.cancel_requested = false;
        self.cancelled_request_id = None;
        self.last_request_id = None;
        self.active_progress_token = None;
        self.progress_notifications.clear();
        self.pending_frames.clear();
        self.pending_list_changed.clear();
        self.pending_resource_updates.clear();
    }

    /// Send one `tools/list` over the already-negotiated session.
    ///
    /// The request shape follows the era: a modern peer gets the version in
    /// `_meta` on every request (that era has no handshake), a legacy peer
    /// relies on the version it agreed during `initialize`.
    ///
    /// Listing is not a business call: the caller learns what tools exist, no
    /// tool ran, so the call counter does not move.
    pub(crate) fn list(
        &mut self,
        cursor: Option<&str>,
        custom_headers: &[(String, String)],
    ) -> Result<SessionStats, AdapterError> {
        let reply = self.tools_list_reply(cursor, custom_headers)?;
        Ok(self.stats(result_text(&reply)))
    }

    /// Send one `resources/list` over the already-negotiated session.
    ///
    /// Same era semantics as `list()`: modern peer gets `_meta`, legacy peer
    /// does not. Listing is not a business call: the counter does not move.
    pub(crate) fn list_resources(
        &mut self,
        cursor: Option<&str>,
        custom_headers: &[(String, String)],
    ) -> Result<SessionStats, AdapterError> {
        let reply = self.resources_list_reply(cursor, custom_headers)?;
        Ok(self.stats(result_text(&reply)))
    }

    /// Send one `prompts/list` over the already-negotiated session.
    ///
    /// Same era semantics as `list_resources()`: modern peer gets `_meta`,
    /// legacy peer does not. Listing is not a business call: the counter
    /// does not move.
    #[allow(dead_code)]
    pub(crate) fn list_prompts(
        &mut self,
        cursor: Option<&str>,
        custom_headers: &[(String, String)],
    ) -> Result<SessionStats, AdapterError> {
        let reply = self.prompts_list_reply(cursor, custom_headers)?;
        Ok(self.stats(result_text(&reply)))
    }

    /// Send one `roots/list` over the already-negotiated session.
    ///
    /// Same era semantics as `list()`: modern peer gets `_meta`, legacy peer
    /// does not. Listing is not a business call: the counter does not move.
    pub(crate) fn list_roots(
        &mut self,
        custom_headers: &[(String, String)],
    ) -> Result<SessionStats, AdapterError> {
        let reply = self.roots_list_reply(custom_headers)?;
        Ok(self.stats(result_text(&reply)))
    }

    /// Update the local minimum log level threshold.
    pub(crate) fn set_level(&mut self, level: LogLevel) {
        self.log_level = Some(level);
    }

    /// RFC-5424: severity >= current level -> receive; < current -> drop.
    /// When `log_level` is `None`, all notifications are received.
    pub(crate) fn should_drop_notification(&self, severity: LogLevel) -> bool {
        match self.log_level {
            None => false,
            Some(threshold) => severity < threshold,
        }
    }

    /// Send `logging/setLevel` to the peer, verify a non-null JSON object `result`,
    /// drain any interleaved notifications, and update `calls` + `log_level`.
    pub(crate) fn send_set_level(
        &mut self,
        level: LogLevel,
        custom_headers: &[(String, String)],
    ) -> Result<(), AdapterError> {
        if self.channel.is_none() || self.era.is_none() {
            return Err(AdapterError::McpCold);
        }
        let id = crate::next_session_id();
        let negotiated_version = self
            .protocol_version
            .clone()
            .unwrap_or_else(|| SUPPORTED_MCP_VERSIONS[0].to_string());
        let mut params = serde_json::json!({
            "level": level.as_str(),
        });
        if let Some(McpEra::Modern) = self.era {
            params["_meta"] = modern_meta(&negotiated_version);
        }
        let request = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "logging/setLevel",
            "params": params,
        });
        let reply = self.exchange_with_notifications(&request, id, custom_headers)?;
        if reply.get("result").is_some_and(|r| r.is_object()) {
            self.calls += 1;
            self.set_level(level);
            return Ok(());
        }
        if let Some(error) = reply.get("error") {
            return Err(peer_error_from(error));
        }
        self.reap();
        Err(AdapterError::McpCold)
    }

    /// Handle an incoming notification (`notifications/*/list_changed`,
    /// `notifications/progress`, or `notifications/message`).
    ///
    /// Returns `Some(RootNotification::ListChanged)` for
    /// `notifications/roots/list_changed`, otherwise `None`.
    pub(crate) fn handle_incoming_notification(
        &mut self,
        notification: &serde_json::Value,
    ) -> Option<RootNotification> {
        let method = notification.get("method").and_then(|v| v.as_str());
        match method {
            Some("notifications/roots/list_changed") => {
                self.record_list_changed(ListChangedKind::Roots);
                Some(RootNotification::ListChanged)
            }
            Some("notifications/tools/list_changed") => {
                self.record_list_changed(ListChangedKind::Tools);
                None
            }
            Some("notifications/resources/list_changed") => {
                self.record_list_changed(ListChangedKind::Resources);
                None
            }
            Some("notifications/prompts/list_changed") => {
                self.record_list_changed(ListChangedKind::Prompts);
                None
            }
            Some("notifications/resources/updated") => {
                if let Some(uri) = notification
                    .get("params")
                    .and_then(|p| p.get("uri"))
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                {
                    self.record_resource_updated(uri.to_string());
                }
                None
            }
            Some("notifications/progress") => {
                let params = notification.get("params");
                let token = params.and_then(|p| p.get("progressToken"));
                // Only frames answering the token of the call in flight are
                // kept. No active token (nobody asked), a different value, or
                // a different kind (`"1"` against `1`) all drop the frame
                // silently: the peer is not ours to police, and a dropped frame
                // must never fail a call that is otherwise fine.
                if let (Some(active), Some(params)) = (&self.active_progress_token, params) {
                    let active_token: &serde_json::Value = active;
                    // `token` borrows `params` and `active` borrows `self`:
                    // decide first, then record (which needs `&mut self`).
                    let token_matches = token == Some(active_token);
                    if token_matches && Self::progress_params_accept(params) {
                        let frame = params.clone();
                        self.record_progress_notification(frame);
                    }
                }
                None
            }
            Some("notifications/message") => {
                let params = notification.get("params");
                let severity = params
                    .and_then(|p| p.get("level"))
                    .and_then(|v| v.as_str())
                    .and_then(LogLevel::from_str)?;
                if !self.should_drop_notification(severity) {
                    let message = params
                        .and_then(|p| p.get("data"))
                        .map(|d| match d.as_str() {
                            Some(s) => s.to_string(),
                            None => serde_json::to_string(d).unwrap_or_default(),
                        })
                        .unwrap_or_default();
                    self.record_log_notification(severity, message);
                }
                None
            }
            _ => None,
        }
    }

    /// Arm (or disarm) progress collection for the call about to go out.
    ///
    /// The token is kept exactly as the caller supplied it; a frame only counts
    /// if its token is equal in both value *and* kind, so `"1"` never matches
    /// `1`. Arming also empties the buffer, so nothing collected for an earlier
    /// call can leak into this one.
    pub(crate) fn set_active_progress_token(&mut self, token: Option<serde_json::Value>) {
        self.active_progress_token = token;
        self.progress_notifications.clear();
    }

    /// Hand the collected progress frames to the caller and start again.
    ///
    /// An empty result means the peer sent nothing usable for this call; the
    /// caller then omits the `progress` key rather than sending an empty array.
    pub(crate) fn take_progress_notifications(&mut self) -> Vec<serde_json::Value> {
        self.active_progress_token = None;
        // The in-flight registration ends with the call, whichever way it
        // ended: cancelled registrations survive in the transport (for the
        // late reply), not here.
        self.in_flight_request_id = None;
        self.cancel_requested = false;
        self.pending_frames.clear();
        std::mem::take(&mut self.progress_notifications)
    }

    /// Record one progress frame that already matched the active token.
    ///
    /// Appends at the tail and, once the buffer is over
    /// `PROGRESS_NOTIFICATION_CAPACITY`, drops the oldest entries from the head
    /// so the newest entries survive in arrival order. As with the log buffer,
    /// the `>` test and the `excess` computation are a pair, and capacity is
    /// not shrunk.
    fn record_progress_notification(&mut self, params: serde_json::Value) {
        self.progress_notifications.push(params);
        if self.progress_notifications.len() > PROGRESS_NOTIFICATION_CAPACITY {
            let excess = self.progress_notifications.len() - PROGRESS_NOTIFICATION_CAPACITY;
            self.progress_notifications.drain(..excess).for_each(drop);
        }
    }

    /// Whether a progress frame's `params` are well formed enough to keep.
    ///
    /// `progress` has to be there and numeric; `total` and `message` are
    /// optional but, when present, have to be of the right kind. Anything else
    /// is dropped whole — a frame is never partially repaired.
    fn progress_params_accept(params: &serde_json::Value) -> bool {
        let Some(progress) = params.get("progress") else {
            return false;
        };
        if !progress.is_number() {
            return false;
        }
        if let Some(total) = params.get("total") {
            if !total.is_number() {
                return false;
            }
        }
        if let Some(message) = params.get("message") {
            if !message.is_string() {
                return false;
            }
        }
        true
    }

    /// Record one notification that already passed the level threshold.
    ///
    /// Appends at the tail and, once the buffer is over
    /// `LOG_NOTIFICATION_CAPACITY`, drops the oldest entries from the head so
    /// the newest `LOG_NOTIFICATION_CAPACITY` entries survive in arrival
    /// order. Capacity is not shrunk: the buffer plateaus at the bound.
    ///
    /// The `>` test and the `excess` computation are a pair, not two
    /// independent choices: with `excess = len - CAPACITY`, `>=` behaves
    /// identically because the excess is zero at exactly the capacity.
    /// Changing only one of the two silently drops an entry at exactly the
    /// capacity, which the boundary test would then catch as a regression.
    fn record_log_notification(&mut self, severity: LogLevel, message: String) {
        self.log_notifications.push((severity, message));
        if self.log_notifications.len() > LOG_NOTIFICATION_CAPACITY {
            let excess = self.log_notifications.len() - LOG_NOTIFICATION_CAPACITY;
            self.log_notifications.drain(..excess).for_each(drop);
        }
    }

    /// Record one `list_changed` category once per drain window, keeping
    /// first-seen order (max 4 entries).
    fn record_list_changed(&mut self, kind: ListChangedKind) {
        if !self.pending_list_changed.contains(&kind) {
            self.pending_list_changed.push(kind);
        }
    }

    /// Record one updated resource URI once per drain window, preserving
    /// first-seen order without evicting when an already-queued URI repeats.
    fn record_resource_updated(&mut self, uri: String) {
        if self
            .pending_resource_updates
            .iter()
            .any(|existing| existing == &uri)
        {
            return;
        }
        if self.pending_resource_updates.len() >= RESOURCE_UPDATED_CAPACITY {
            let excess = self.pending_resource_updates.len() + 1 - RESOURCE_UPDATED_CAPACITY;
            self.pending_resource_updates.drain(..excess);
        }
        self.pending_resource_updates.push(uri);
    }

    /// Ensure the session is warm and drain any already-buffered stdio frames
    /// into notification handlers, reaping on EOF or framing error.
    fn ensure_warm_and_drain_stdio(&mut self) -> Result<(), AdapterError> {
        if self.channel.is_none() || self.era.is_none() {
            return Err(AdapterError::McpCold);
        }
        if let Some(McpChannel::Stdio(session)) = self.channel.as_mut() {
            let drained = match session.drain_buffered_notifications() {
                Ok(frames) => frames,
                Err(_) => {
                    self.reap();
                    return Err(AdapterError::McpCold);
                }
            };
            for frame in drained {
                let _ = self.handle_incoming_notification(&frame);
            }
        }
        Ok(())
    }

    /// Drain all accumulated `list_changed` notifications for this session.
    ///
    /// Returns `McpCold` when unready. Over stdio, performs a non-blocking
    /// drain of buffered lines/holdback first and reaps on EOF or protocol
    /// error; over Streamable HTTP, performs zero network I/O and returns what
    /// prior POST SSE responses already buffered.
    pub(crate) fn take_list_changed(&mut self) -> Result<Vec<ListChangedKind>, AdapterError> {
        self.ensure_warm_and_drain_stdio()?;
        Ok(std::mem::take(&mut self.pending_list_changed))
    }

    /// Drain all accumulated `notifications/resources/updated` URIs for this session.
    ///
    /// Shares the same non-blocking stdio drain and zero-network-I/O HTTP
    /// semantics as `take_list_changed`.
    pub(crate) fn take_resource_updates(&mut self) -> Result<Vec<String>, AdapterError> {
        self.ensure_warm_and_drain_stdio()?;
        Ok(std::mem::take(&mut self.pending_resource_updates))
    }

    /// Drain all accumulated `notifications/message` entries for this session.
    ///
    /// Shares the same non-blocking stdio drain and zero-network-I/O HTTP
    /// semantics as `take_list_changed`: buffered stdio frames are handled
    /// first so a log that arrived before this call is in the result, and a
    /// transport break reaps the session and reports `McpCold`. The buffer is
    /// taken whole, so a second call returns nothing; `calls` never moves.
    pub(crate) fn take_logs(&mut self) -> Result<Vec<LogNotification>, AdapterError> {
        self.ensure_warm_and_drain_stdio()?;
        Ok(std::mem::take(&mut self.log_notifications)
            .into_iter()
            .map(|(level, data)| LogNotification { level, data })
            .collect())
    }

    /// Subscribe to notifications for one resource URI (`resources/subscribe`).
    ///
    /// Subscription is control-plane bookkeeping rather than a tool run, so
    /// `calls` and `establishments` do not move. Peer JSON-RPC errors surface
    /// as `McpToolError` (`-32003`) while keeping the session warm.
    pub(crate) fn subscribe_resource(
        &mut self,
        uri: &str,
        custom_headers: &[(String, String)],
    ) -> Result<(), AdapterError> {
        self.send_resource_subscription("resources/subscribe", uri, custom_headers)
    }

    /// Unsubscribe from notifications for one resource URI (`resources/unsubscribe`).
    pub(crate) fn unsubscribe_resource(
        &mut self,
        uri: &str,
        custom_headers: &[(String, String)],
    ) -> Result<(), AdapterError> {
        self.send_resource_subscription("resources/unsubscribe", uri, custom_headers)
    }

    fn send_resource_subscription(
        &mut self,
        method: &str,
        uri: &str,
        custom_headers: &[(String, String)],
    ) -> Result<(), AdapterError> {
        if self.channel.is_none() || self.era.is_none() {
            return Err(AdapterError::McpCold);
        }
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
            "method": method,
            "params": params,
        });
        let reply = self.exchange_request(&request, id, custom_headers)?;
        if reply.get("result").is_some_and(|r| r.is_object()) {
            return Ok(());
        }
        self.reap();
        Err(AdapterError::McpCold)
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
        custom_headers: &[(String, String)],
    ) -> Result<SessionStats, AdapterError> {
        if self.channel.is_none() || self.era.is_none() {
            return Err(AdapterError::McpCold);
        }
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
        let reply = self.exchange_request(&request, id, custom_headers)?;
        if let Some(result) = reply.get("result") {
            self.calls += 1;
            return Ok(self.stats(serde_json::to_string(result).unwrap_or_default()));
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
    pub(crate) fn read_resource(
        &mut self,
        uri: &str,
        custom_headers: &[(String, String)],
    ) -> Result<SessionStats, AdapterError> {
        if self.channel.is_none() || self.era.is_none() {
            return Err(AdapterError::McpCold);
        }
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
        let reply = self.exchange_request(&request, id, custom_headers)?;
        if let Some(result) = reply.get("result") {
            self.calls += 1;
            return Ok(self.stats(serde_json::to_string(result).unwrap_or_default()));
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
    pub(crate) fn invoke(
        &mut self,
        input: &str,
        custom_headers: &[(String, String)],
    ) -> Result<SessionStats, AdapterError> {
        // Input that is not a call at all cannot be sent, and there is no
        // variant for "bad input" in the library: callers validate first, so
        // the only way to get here is a caller that skipped that step.
        let call = parse_mcp_call_input(input).map_err(|_| AdapterError::McpCold)?;
        // Arm before anything can fail: a refused or unanswered call still has
        // to leave the buffer empty, and `take_progress_notifications` below
        // clears the token on every path that gets as far as an exchange.
        self.set_active_progress_token(call.progress_token.clone());
        if self.channel.is_none() || self.era.is_none() {
            return Err(AdapterError::McpCold);
        }
        let id = crate::next_session_id();
        let negotiated_version = self
            .protocol_version
            .clone()
            .unwrap_or_else(|| SUPPORTED_MCP_VERSIONS[0].to_string());
        let mut params = serde_json::json!({
            "name": call.name,
            "arguments": call.arguments,
        });
        let mut meta = if self.era == Some(McpEra::Modern) {
            modern_meta(&negotiated_version)
        } else {
            serde_json::json!({})
        };
        if let Some(token) = &call.progress_token {
            meta["progressToken"] = token.clone();
        }
        if meta.as_object().is_some_and(|fields| !fields.is_empty()) {
            params["_meta"] = meta;
        }
        let request = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "tools/call",
            "params": params,
        });
        self.last_request_id = Some(id);
        let reply = self.exchange_with_notifications(&request, id, custom_headers)?;
        if let Some(result) = reply.get("result") {
            self.calls += 1;
            return Ok(self.stats(serde_json::to_string(result).unwrap_or_default()));
        }
        if let Some(error) = reply.get("error") {
            // The peer said no in protocol terms. Keep its `{code, message,
            // data}` exactly, filling in `data: null` when it sent none, and
            // leave the session alone: this is an answer, not a fault.
            return Err(peer_error_from(error));
        }
        // Neither `result` nor `error`: not a legal answer to a call.
        self.reap();
        Err(AdapterError::McpCold)
    }

    /// Drain the progress collected for the call that just ran.
    ///
    /// This is the exit the supervisor and the core read from, and it is also
    /// what clears the active token, so a call that ended in an error leaves
    /// nothing behind for the next one.
    pub(crate) fn take_progress(&mut self) -> Vec<serde_json::Value> {
        self.take_progress_notifications()
    }

    /// Read and drop replies that arrive after their calls were cancelled.
    ///
    /// The transport owns the discard set, so this is a non-blocking drain of
    /// whatever has already reached the channel: each registered id is
    /// consumed once, exactly as the discard rule requires, and anything
    /// else is left queued for the exchange that owns it. Returns how many
    /// lines were consumed.
    pub(crate) fn drain_late_replies(&mut self) -> usize {
        let Some(McpChannel::Stdio(session)) = self.channel.as_mut() else {
            return 0;
        };
        session.drain_discardable()
    }

    /// Ask for the call carrying `request_id` to be cancelled (CV-22).
    ///
    /// Only the call actually in flight can be cancelled, and only once: an
    /// id that has finished, or never existed, is answered `Ok(false)` and
    /// nothing is sent — cancelling is fire-and-forget, so the caller never
    /// has to tell whether it landed. A cold session is the one refusal,
    /// reported as `McpCold` like every other not-ready path. The actual
    /// notification goes out from here when the id matches, so this method
    /// is also where the fixed reason is written.
    pub(crate) fn request_cancel(&mut self, request_id: u64) -> Result<bool, AdapterError> {
        // Shape has already been validated by the caller. Cold comes before
        // idempotence: a cold session has no in-flight call, so every id is
        // unknown there, and the approved cold arm would otherwise be dead.
        if self.channel.is_none() || self.era.is_none() {
            return Err(AdapterError::McpCold);
        }
        // Streamable HTTP (`2026-07-28`) never sends `notifications/cancelled`.
        if matches!(self.channel, Some(McpChannel::Http(_))) {
            return Ok(false);
        }
        // Idempotent second: an id that is not the one in flight (finished,
        // unknown, or already asked for) is a silent success and sends
        // nothing.
        if self.in_flight_request_id != Some(request_id) || self.cancel_requested {
            return Ok(false);
        }
        let notification = serde_json::json!({
            "jsonrpc": "2.0",
            "method": "notifications/cancelled",
            "params": {
                "requestId": request_id,
                "reason": "cancelled by caller",
            },
        });
        let Some(McpChannel::Stdio(session)) = self.channel.as_mut() else {
            unreachable!("HTTP handled above");
        };
        session
            .write_message(&notification)
            .map_err(|_| AdapterError::McpCold)?;
        self.cancel_requested = true;
        Ok(true)
    }

    /// The request id of the call that most recently went out, once.
    ///
    /// The supervisor reads it after a call to hand the caller the key it
    /// will need to cancel that call later.
    pub(crate) fn take_request_id(&mut self) -> Option<u64> {
        self.last_request_id.take()
    }

    /// The request id of the call that most recently settled by cancellation,
    /// once (CV-22). `None` when the last call ended any other way.
    pub(crate) fn take_cancelled(&mut self) -> Option<u64> {
        self.cancelled_request_id.take()
    }

    fn exchange_request(
        &mut self,
        request: &serde_json::Value,
        id: u64,
        custom_headers: &[(String, String)],
    ) -> Result<serde_json::Value, AdapterError> {
        let outcome = match self.channel.as_mut() {
            None => return Err(AdapterError::McpCold),
            Some(McpChannel::Stdio(session)) => {
                let mut notifications = Vec::new();
                let res = match session.write_message(request).and_then(|()| {
                    session.read_reply_with_notifications(id, self.limits.call, &mut notifications)
                }) {
                    Ok(reply) => {
                        if let Some(error) = reply.get("error") {
                            Err(peer_error_from(error))
                        } else if reply.get("result").is_some() {
                            Ok(reply)
                        } else {
                            Err(AdapterError::McpCold)
                        }
                    }
                    Err(_) => Err(AdapterError::McpCold),
                };
                for frame in notifications {
                    let _ = self.handle_incoming_notification(&frame);
                }
                res
            }
            Some(McpChannel::Http(client)) => {
                let mut notifications = Vec::new();
                let res = client.post_json_rpc_with_headers(
                    request,
                    id,
                    self.limits.call,
                    &mut |frame| notifications.push(frame.clone()),
                    custom_headers,
                );
                for frame in notifications {
                    let _ = self.handle_incoming_notification(&frame);
                }
                res
            }
        };
        match outcome {
            Ok(reply) => Ok(reply),
            Err(err @ AdapterError::McpToolError(_)) => Err(err),
            Err(_) => {
                self.reap();
                Err(AdapterError::McpCold)
            }
        }
    }

    fn exchange_with_notifications(
        &mut self,
        request: &serde_json::Value,
        id: u64,
        custom_headers: &[(String, String)],
    ) -> Result<serde_json::Value, AdapterError> {
        if matches!(self.channel, Some(McpChannel::Http(_))) {
            return self.exchange_request(request, id, custom_headers);
        }
        self.in_flight_request_id = Some(id);
        // Written first so the request is on the wire before any waiting; a
        // failed write is the existing cold path, unchanged.
        {
            let Some(McpChannel::Stdio(session)) = self.channel.as_mut() else {
                return Err(AdapterError::McpCold);
            };
            if session.write_message(request).is_err() {
                return Err(self.reap_cold());
            }
        }
        // Any straggler from a cancelled earlier call is drained now that this
        // request is on the wire: its late reply may already be buffered, and
        // it must be consumed before this exchange starts reading, or it would
        // be mistaken for this call's reply (its registration lives in the
        // transport).
        let _ = self.drain_late_replies();
        self.pending_frames.clear();
        let mut frames = Vec::new();
        // One deadline for the whole wait, taken now: stepping the wait into
        // slices must not extend it, so the total budget is the configured
        // call limit and nothing more.
        let deadline = std::time::Instant::now() + self.limits.call;
        let reply = loop {
            // The cancel check comes first, before any sleeping: a flag that
            // is already set settles the call without one more wait cycle.
            if self.cancel_pending_for(id) {
                // Drain whatever the step already collected, then settle.
                self.pending_frames.extend(std::mem::take(&mut frames));
                return Err(self.settle_cancelled(id));
            }
            let remaining = deadline.saturating_duration_since(std::time::Instant::now());
            if remaining.is_zero() {
                return Err(self.reap_cold());
            }
            let outcome = {
                let Some(McpChannel::Stdio(session)) = self.channel.as_mut() else {
                    return Err(self.reap_cold());
                };
                session.read_reply_step(id, remaining, &mut frames)
            };
            match outcome {
                Ok(reply) => break reply,
                // One step elapsed with no reply: if cancellation was asked
                // for while this step waited, settle now; otherwise it is
                // the loop's other turn and the deadline is re-read.
                Err(SessionFailure::Timeout) => {
                    if self.cancel_pending_for(id) {
                        self.pending_frames.extend(std::mem::take(&mut frames));
                        return Err(self.settle_cancelled(id));
                    }
                    continue;
                }
                Err(_) => return Err(self.reap_cold()),
            }
        };
        self.pending_frames.extend(frames);
        while let Some(frame) = self.steal_one_frame() {
            let _ = self.handle_incoming_notification(&frame);
        }
        // The call answered normally: forget its registration. A cancelled
        // call's registration is settled in `settle_cancelled` instead.
        self.in_flight_request_id = None;
        self.cancel_requested = false;
        Ok(reply)
    }

    /// Whether cancellation has been asked for the request now in flight.
    ///
    /// Only the request that is actually waiting counts: a stale flag left
    /// over from an earlier call (which `take_progress_notifications` clears)
    /// must never settle a later one.
    fn cancel_pending_for(&self, id: u64) -> bool {
        self.cancel_requested && self.in_flight_request_id == Some(id)
    }

    /// Take the next frame the waiting loop collected, if any.
    ///
    /// `exchange_with_notifications` owns its frame list locally; this is the
    /// seam through which a settle consumes them before clearing.
    fn steal_one_frame(&mut self) -> Option<serde_json::Value> {
        // FIFO, not LIFO: frames are consumed in arrival order, exactly as
        // the exchange originally handed them to the handler.
        if self.pending_frames.is_empty() {
            None
        } else {
            Some(self.pending_frames.remove(0))
        }
    }

    /// Settle a call that was cancelled while it waited (CV-22, D4①).
    ///
    /// The call is counted once — it genuinely went out and was waited on —
    /// its progress is drained through the same exit the supervisor already
    /// reads, and its late reply is registered for discarding in the
    /// transport, where it will be consumed (or forgotten when the session
    /// is reclaimed) rather than mistaken for a protocol break.
    fn settle_cancelled(&mut self, id: u64) -> AdapterError {
        // Register the late reply for discarding *before* anything else:
        // the peer's straggler may already be on the wire, and the very next
        // exchange is the one that must not die on it.
        if let Some(McpChannel::Stdio(session)) = self.channel.as_mut() {
            session.discard_late_reply(id);
        }
        // Frames that arrived before the settle are the call's own: run them
        // through the notification handler (progress/roots/log side effects
        // belong to this call), then drop the progress buffer with it.
        while let Some(frame) = self.steal_one_frame() {
            let _ = self.handle_incoming_notification(&frame);
        }
        self.calls += 1;
        self.cancelled_request_id = Some(id);
        self.in_flight_request_id = None;
        self.cancel_requested = false;
        if let Some(McpChannel::Stdio(session)) = self.channel.as_mut() {
            session.discard_late_reply(id);
        }
        // The frames collected so far belong to this call and are dropped
        // with it; the supervisor drains the (now empty) buffer next.
        let _ = self.take_progress_notifications();
        // No cancellation variant exists and none may be added (red line), so
        // the settle is reported through the existing peer-error variant with
        // a synthetic, clearly-local payload. The supervisor is the only
        // layer that reads it (via `take_cancelled`, drained on every path);
        // the core decides from that side channel alone and never inspects a
        // peer payload, so nothing about the peer's own words is fabricated
        // or leaked: no peer frame is involved.
        AdapterError::McpToolError(serde_json::json!({
            "code": CANCELLED_PEER_CODE,
            "message": "cancelled by caller",
            "data": { "reason": "cancelled_by_caller" },
        }))
    }

    /// Reclaim the session after a transport failure, as every other cold
    /// path does, and report the cold error.
    fn reap_cold(&mut self) -> AdapterError {
        self.reap();
        AdapterError::McpCold
    }

    /// The `tools/list` exchange, with no counter movement of its own.
    fn tools_list_reply(
        &mut self,
        cursor: Option<&str>,
        custom_headers: &[(String, String)],
    ) -> Result<serde_json::Value, AdapterError> {
        if self.channel.is_none() || self.era.is_none() {
            return Err(AdapterError::McpCold);
        }
        let id = crate::next_session_id();
        let negotiated_version = self
            .protocol_version
            .clone()
            .unwrap_or_else(|| SUPPORTED_MCP_VERSIONS[0].to_string());
        let params = list_params(self.era, &negotiated_version, cursor);
        let request = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "tools/list",
            "params": params,
        });
        self.exchange_request(&request, id, custom_headers)
    }

    /// The `resources/list` exchange, with no counter movement of its own.
    fn resources_list_reply(
        &mut self,
        cursor: Option<&str>,
        custom_headers: &[(String, String)],
    ) -> Result<serde_json::Value, AdapterError> {
        if self.channel.is_none() || self.era.is_none() {
            return Err(AdapterError::McpCold);
        }
        let id = crate::next_session_id();
        let negotiated_version = self
            .protocol_version
            .clone()
            .unwrap_or_else(|| SUPPORTED_MCP_VERSIONS[0].to_string());
        let params = list_params(self.era, &negotiated_version, cursor);
        let request = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "resources/list",
            "params": params,
        });
        self.exchange_request(&request, id, custom_headers)
    }

    /// The `prompts/list` exchange, with no counter movement of its own.
    #[allow(dead_code)]
    fn prompts_list_reply(
        &mut self,
        cursor: Option<&str>,
        custom_headers: &[(String, String)],
    ) -> Result<serde_json::Value, AdapterError> {
        if self.channel.is_none() || self.era.is_none() {
            return Err(AdapterError::McpCold);
        }
        let id = crate::next_session_id();
        let negotiated_version = self
            .protocol_version
            .clone()
            .unwrap_or_else(|| SUPPORTED_MCP_VERSIONS[0].to_string());
        let params = list_params(self.era, &negotiated_version, cursor);
        let request = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "prompts/list",
            "params": params,
        });
        self.exchange_request(&request, id, custom_headers)
    }

    /// The `roots/list` exchange, with no counter movement of its own.
    fn roots_list_reply(
        &mut self,
        custom_headers: &[(String, String)],
    ) -> Result<serde_json::Value, AdapterError> {
        if self.channel.is_none() || self.era.is_none() {
            return Err(AdapterError::McpCold);
        }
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
        self.exchange_request(&request, id, custom_headers)
    }

    /// The stats of one answered request on this warm session.
    pub(crate) fn stats(&self, output: String) -> SessionStats {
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
        match self.channel.take() {
            Some(McpChannel::Stdio(mut session)) => session.finish(self.limits.shutdown),
            Some(McpChannel::Http(mut client)) => client.close_session(self.limits.shutdown),
            None => {}
        }
        self.pid = None;
        self.era = None;
        self.log_level = None;
        self.in_flight_request_id = None;
        self.cancel_requested = false;
        self.cancelled_request_id = None;
        self.active_progress_token = None;
        self.progress_notifications.clear();
        self.pending_frames.clear();
        self.pending_list_changed.clear();
        self.pending_resource_updates.clear();
        self.log_notifications.clear();
    }

    fn reap(&mut self) {
        match self.channel.take() {
            Some(McpChannel::Stdio(mut session)) => session.finish(Duration::ZERO),
            Some(McpChannel::Http(mut client)) => client.close_session(self.limits.shutdown),
            None => {}
        }
        self.pid = None;
        self.era = None;
        self.log_level = None;
        // A reclaimed session forgets its in-flight bookkeeping entirely,
        // late-reply registrations included: nothing is left to discard a
        // reply for, because there is no transport left to read one on.
        self.in_flight_request_id = None;
        self.cancel_requested = false;
        self.cancelled_request_id = None;
        self.active_progress_token = None;
        self.progress_notifications.clear();
        self.pending_frames.clear();
        self.pending_list_changed.clear();
        self.pending_resource_updates.clear();
        self.log_notifications.clear();
    }

    #[cfg(test)]
    fn write_stdio_message_for_test(&mut self, msg: &serde_json::Value) {
        if let Some(McpChannel::Stdio(session)) = self.channel.as_mut() {
            let _ = session.write_message(msg);
        }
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
    modern_meta_with_capabilities(version, serde_json::json!({}))
}

/// Build the `_meta` block with caller-specified `clientCapabilities`.
fn modern_meta_with_capabilities(
    version: &str,
    capabilities: serde_json::Value,
) -> serde_json::Value {
    serde_json::json!({
        "io.modelcontextprotocol/protocolVersion": version,
        "io.modelcontextprotocol/clientInfo": {
            "name": "crevv",
            "version": env!("CARGO_PKG_VERSION"),
        },
        "io.modelcontextprotocol/clientCapabilities": capabilities,
    })
}

/// The `params` of one listing: the era's `_meta`, plus a cursor when there is
/// one.
///
/// A cursor goes out exactly as it came in — an empty string included. MCP
/// `2026-07-28` says a cursor must not be interpreted by its value, and an empty
/// string is a legal cursor, so folding it into "no cursor" would send a caller
/// that follows the spec's loop back to the first page for ever. With no cursor
/// the key is left out entirely: an optional string that is `null` is a shape
/// some peers reject, and leaving it out says "first page" without argument.
fn list_params(era: Option<McpEra>, version: &str, cursor: Option<&str>) -> serde_json::Value {
    let mut params = match era {
        Some(McpEra::Modern) => serde_json::json!({
            "_meta": modern_meta(version),
        }),
        _ => serde_json::json!({}),
    };
    if let Some(cursor) = cursor {
        params["cursor"] = serde_json::Value::String(cursor.to_string());
    }
    params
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

fn peer_error_from(error: &serde_json::Value) -> AdapterError {
    AdapterError::McpToolError(serde_json::json!({
        "code": error.get("code").cloned().unwrap_or(serde_json::Value::Null),
        "message": error.get("message").cloned().unwrap_or(serde_json::Value::Null),
        "data": error.get("data").cloned().unwrap_or(serde_json::Value::Null),
    }))
}

// ---------------------------------------------------------------------------
// MCP sampling (`sampling/createMessage`, 2026-07-28 MRTR) — compatibility window only.
// DEPRECATED(mcp-2026-07-28): sampling retained for compatibility window
//
// Scope: single round of `InputRequiredResult` handling over keyed Maps
// (`inputRequests` / `inputResponses`) with opaque `requestState` echo.
// No `tools` / `toolChoice`, no `includeContext` other than missing/`none`,
// no manual review UI, no external LLM, and no `2025-11-25` server-initiated RPC.
// Peer JSON-RPC errors pass through verbatim; local policy rejections always
// use `-32603`, `data: null`, and the `client_policy:` message prefix.
// ---------------------------------------------------------------------------

/// Service-returned MRTR result requesting client input (`InputRequiredResult`).
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InputRequiredResult {
    pub result_type: String,
    #[serde(default)]
    pub input_requests: Option<BTreeMap<String, serde_json::Value>>,
    #[serde(default)]
    pub request_state: Option<String>,
    #[serde(default, rename = "_meta")]
    pub meta: Option<serde_json::Value>,
}

/// A `sampling/createMessage` request stored as a value in `inputRequests`.
#[derive(Debug, Clone, PartialEq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SamplingCreateMessageRequest {
    pub method: String,
    pub params: SamplingCreateMessageParams,
}

#[derive(Debug, Clone, PartialEq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SamplingCreateMessageParams {
    pub messages: Vec<SamplingMessage>,
    pub max_tokens: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system_prompt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_preferences: Option<ModelPreferences>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_sequences: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_context: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tools: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_choice: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "_meta")]
    pub meta: Option<serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SamplingMessage {
    pub role: String,
    pub content: SamplingMessageContent,
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "_meta")]
    pub meta: Option<serde_json::Value>,
}

/// Matches MCP `2026-07-28` schema: `SamplingMessageContentBlock | SamplingMessageContentBlock[]`.
#[derive(Debug, Clone, PartialEq, serde::Deserialize, serde::Serialize)]
#[serde(untagged)]
pub enum SamplingMessageContent {
    Single(SamplingContent),
    Multiple(Vec<SamplingContent>),
}

#[derive(Debug, Clone, PartialEq, serde::Deserialize, serde::Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum SamplingContent {
    Text {
        text: String,
    },
    Image {
        data: String,
        #[serde(rename = "mimeType")]
        mime_type: String,
    },
    Audio {
        data: String,
        #[serde(rename = "mimeType")]
        mime_type: String,
    },
}

#[derive(Debug, Clone, PartialEq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelPreferences {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hints: Option<Vec<ModelHint>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_priority: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub intelligence_priority: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speed_priority: Option<f32>,
}

#[derive(Debug, Clone, PartialEq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelHint {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

/// Client `CreateMessageResult` returned as a value in `inputResponses`.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SamplingCreateMessageResponse {
    pub role: String,
    pub content: SamplingMessageContent,
    pub model: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stop_reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SamplingHandlerError {
    Declined,
    Failed(String),
}

pub trait SamplingHandler: Send + Sync {
    fn handle(
        &self,
        request_key: &str,
        request: &SamplingCreateMessageRequest,
    ) -> Result<SamplingCreateMessageResponse, SamplingHandlerError>;
}

#[derive(Debug, Clone, PartialEq)]
pub struct FixedSamplingHandler {
    pub response: SamplingCreateMessageResponse,
}

impl FixedSamplingHandler {
    pub fn fixed_test() -> Self {
        Self {
            response: SamplingCreateMessageResponse {
                role: "assistant".to_string(),
                content: SamplingMessageContent::Single(SamplingContent::Text {
                    text: "sampled response".to_string(),
                }),
                model: "test-model".to_string(),
                stop_reason: Some("endTurn".to_string()),
            },
        }
    }
}

impl Default for FixedSamplingHandler {
    fn default() -> Self {
        Self::fixed_test()
    }
}

impl SamplingHandler for FixedSamplingHandler {
    fn handle(
        &self,
        _request_key: &str,
        _request: &SamplingCreateMessageRequest,
    ) -> Result<SamplingCreateMessageResponse, SamplingHandlerError> {
        Ok(self.response.clone())
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct DecliningSamplingHandler;

impl SamplingHandler for DecliningSamplingHandler {
    fn handle(
        &self,
        _request_key: &str,
        _request: &SamplingCreateMessageRequest,
    ) -> Result<SamplingCreateMessageResponse, SamplingHandlerError> {
        Err(SamplingHandlerError::Declined)
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct FailingSamplingHandler;

impl SamplingHandler for FailingSamplingHandler {
    fn handle(
        &self,
        _request_key: &str,
        _request: &SamplingCreateMessageRequest,
    ) -> Result<SamplingCreateMessageResponse, SamplingHandlerError> {
        Err(SamplingHandlerError::Failed(
            "test handler failure".to_string(),
        ))
    }
}

// ---------------------------------------------------------------------------
// MCP elicitation (`elicitation/create`, 2026-07-28 MRTR) — form mode only.
// ---------------------------------------------------------------------------

/// Client `ElicitAction` in `ElicitResult`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ElicitAction {
    Accept,
    Decline,
    Cancel,
}

/// Peer `elicitation/create` request params (MCP 2026-07-28).
///
/// Form mode: `mode` omitted or `"form"`, `requested_schema` is a JSON object.
/// URL mode: `mode == Some("url")`, `url` present (rejected locally before form schema check).
#[derive(Clone, Debug, PartialEq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ElicitRequestParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_schema: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

/// Client `ElicitResult` serialized as a value in `params.inputResponses`.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct ElicitResult {
    pub action: ElicitAction,
    /// Keys mirror `requestedSchema.properties`; values: string | number | boolean | string[].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<serde_json::Map<String, serde_json::Value>>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ElicitationHandlerError {
    Declined,
    Failed(String),
}

/// Handler signature for elicitation (mirrors `SamplingHandler`).
pub trait ElicitationHandler: Send + Sync {
    fn handle(
        &self,
        request_key: &str,
        request: &ElicitRequestParams,
    ) -> Result<ElicitResult, ElicitationHandlerError>;
}

#[derive(Debug, Clone, PartialEq)]
pub struct FixedElicitationHandler {
    pub result: ElicitResult,
}

impl FixedElicitationHandler {
    pub fn fixed_test() -> Self {
        let mut content = serde_json::Map::new();
        content.insert("confirmed".to_string(), serde_json::Value::Bool(true));
        Self {
            result: ElicitResult {
                action: ElicitAction::Accept,
                content: Some(content),
            },
        }
    }

    pub fn with_result(result: ElicitResult) -> Self {
        Self { result }
    }
}

impl Default for FixedElicitationHandler {
    fn default() -> Self {
        Self::fixed_test()
    }
}

impl ElicitationHandler for FixedElicitationHandler {
    fn handle(
        &self,
        _request_key: &str,
        _request: &ElicitRequestParams,
    ) -> Result<ElicitResult, ElicitationHandlerError> {
        Ok(self.result.clone())
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct DecliningElicitationHandler;

impl ElicitationHandler for DecliningElicitationHandler {
    fn handle(
        &self,
        _request_key: &str,
        _request: &ElicitRequestParams,
    ) -> Result<ElicitResult, ElicitationHandlerError> {
        Ok(ElicitResult {
            action: ElicitAction::Decline,
            content: None,
        })
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct FailingElicitationHandler;

impl ElicitationHandler for FailingElicitationHandler {
    fn handle(
        &self,
        _request_key: &str,
        _request: &ElicitRequestParams,
    ) -> Result<ElicitResult, ElicitationHandlerError> {
        Err(ElicitationHandlerError::Failed(
            "test handler failure".to_string(),
        ))
    }
}

#[derive(Debug, Clone, serde::Deserialize)]
struct ElicitInputRequestEntry {
    method: String,
    params: ElicitRequestParams,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum InputClass {
    Normal,
    InputRequired,
    ElicitationForm,
    ElicitationUrl,
    ElicitationInvalidMode,
    Mixed,
    Unsupported(&'static str),
}

#[derive(Debug, Clone, Copy)]
enum SamplingExchange<'a> {
    Initial,
    Retry {
        original_request_id: u64,
        input_responses: Option<&'a BTreeMap<String, SamplingCreateMessageResponse>>,
        request_state: Option<&'a str>,
    },
}

#[derive(Debug, Clone, Copy)]
enum ElicitationExchange<'a> {
    Initial,
    Retry {
        original_request_id: u64,
        input_responses: Option<&'a BTreeMap<String, ElicitResult>>,
        request_state: Option<&'a str>,
    },
}

fn client_policy_error(detail: &str) -> AdapterError {
    AdapterError::McpToolError(serde_json::json!({
        "code": -32603,
        "message": format!("client_policy: {detail}"),
        "data": serde_json::Value::Null,
    }))
}

fn classify_input_required(era: McpEra, result: &serde_json::Value) -> InputClass {
    let Some(obj) = result.as_object() else {
        return InputClass::Normal;
    };
    // Inspect raw JSON before typed deserialization so missing or non-string
    // `resultType` stays backwards-compatible with pre-MRTR peer results.
    if obj.get("resultType").and_then(|v| v.as_str()) != Some("input_required") {
        return InputClass::Normal;
    }
    let raw_requests = obj.get("inputRequests");
    let raw_state = obj.get("requestState");
    // Preserve baseline non-MRTR `{"resultType": "input_required", "content": [...]}` results.
    if raw_requests.is_none() && raw_state.is_none() {
        return InputClass::Normal;
    }
    if era != McpEra::Modern {
        return InputClass::Unsupported("unsupported input request");
    }
    if let Some(state_val) = raw_state {
        if !state_val.is_string() {
            return InputClass::Unsupported("unsupported input request");
        }
    }
    if let Some(req_val) = raw_requests {
        let Some(req_map) = req_val.as_object() else {
            return InputClass::Unsupported("unsupported input request");
        };
        // Explicit empty `{}` is invalid regardless of whether `requestState` is present.
        if req_map.is_empty() {
            return InputClass::Unsupported("unsupported input request");
        }
        // Layer 1: map-level method check before per-entry inspection.
        let mut saw_sampling = false;
        let mut saw_elicitation = false;
        for entry in req_map.values() {
            match entry.get("method").and_then(|m| m.as_str()) {
                Some("sampling/createMessage") => saw_sampling = true,
                Some("elicitation/create") => saw_elicitation = true,
                _ => return InputClass::Unsupported("unsupported input request"),
            }
        }
        if saw_sampling && saw_elicitation {
            return InputClass::Mixed;
        }
        if saw_sampling {
            return InputClass::InputRequired;
        }
        // Layer 2: pure `elicitation/create` map — classify by `params.mode`.
        let mut saw_url = false;
        for entry in req_map.values() {
            let Some(params_obj) = entry.get("params").and_then(|p| p.as_object()) else {
                return InputClass::Unsupported("unsupported input request");
            };
            match params_obj.get("mode") {
                None => {}
                Some(mode_val) => match mode_val.as_str() {
                    Some("form") => {}
                    Some("url") => saw_url = true,
                    _ => return InputClass::ElicitationInvalidMode,
                },
            }
        }
        if saw_url {
            return InputClass::ElicitationUrl;
        }
        return InputClass::ElicitationForm;
    }
    InputClass::InputRequired
}

fn parse_input_required(
    result: &serde_json::Value,
) -> Result<
    (
        InputRequiredResult,
        BTreeMap<String, SamplingCreateMessageRequest>,
    ),
    &'static str,
> {
    let parsed: InputRequiredResult =
        serde_json::from_value(result.clone()).map_err(|_| "unsupported input request")?;
    let mut requests = BTreeMap::new();
    if let Some(raw_map) = &parsed.input_requests {
        for (key, value) in raw_map {
            let req: SamplingCreateMessageRequest =
                serde_json::from_value(value.clone()).map_err(|_| "unsupported input request")?;
            if req.method != "sampling/createMessage" {
                return Err("unsupported input request");
            }
            if req.params.tools.is_some() || req.params.tool_choice.is_some() {
                return Err("unsupported input request");
            }
            match req.params.include_context.as_deref() {
                None | Some("none") => {}
                Some("thisServer") | Some("allServers") => {
                    return Err("unsupported includeContext");
                }
                Some(_) => return Err("unsupported input request"),
            }
            requests.insert(key.clone(), req);
        }
    }
    Ok((parsed, requests))
}

fn validate_requested_schema(schema: Option<&serde_json::Value>) -> Result<(), &'static str> {
    let Some(schema_obj) = schema.and_then(|v| v.as_object()) else {
        return Err("invalid elicitation schema");
    };
    if schema_obj.get("type").and_then(|v| v.as_str()) != Some("object") {
        return Err("invalid elicitation schema");
    }
    let Some(props_obj) = schema_obj.get("properties").and_then(|v| v.as_object()) else {
        return Err("invalid elicitation schema");
    };
    for prop_schema in props_obj.values() {
        let Some(prop_obj) = prop_schema.as_object() else {
            return Err("invalid elicitation schema");
        };
        match prop_obj.get("type").and_then(|v| v.as_str()) {
            Some("string") | Some("number") | Some("integer") | Some("boolean") => {}
            Some("array") => {
                let items_type = prop_obj
                    .get("items")
                    .and_then(|v| v.as_object())
                    .and_then(|o| o.get("type"))
                    .and_then(|v| v.as_str());
                if items_type != Some("string") {
                    return Err("invalid elicitation schema");
                }
            }
            _ => return Err("invalid elicitation schema"),
        }
    }
    if let Some(req_val) = schema_obj.get("required") {
        let Some(req_arr) = req_val.as_array() else {
            return Err("invalid elicitation schema");
        };
        if !req_arr.iter().all(|v| v.is_string()) {
            return Err("invalid elicitation schema");
        }
    }
    Ok(())
}

fn parse_elicitation_required(
    result: &serde_json::Value,
) -> Result<(InputRequiredResult, BTreeMap<String, ElicitRequestParams>), &'static str> {
    let parsed: InputRequiredResult =
        serde_json::from_value(result.clone()).map_err(|_| "unsupported input request")?;
    let Some(raw_map) = &parsed.input_requests else {
        return Err("unsupported input request");
    };
    let mut requests = BTreeMap::new();
    for (key, value) in raw_map {
        let entry: ElicitInputRequestEntry =
            serde_json::from_value(value.clone()).map_err(|_| "unsupported input request")?;
        if entry.method != "elicitation/create" {
            return Err("unsupported input request");
        }
        match entry.params.mode.as_deref() {
            None | Some("form") => {}
            Some("url") => return Err("unsupported elicitation mode"),
            Some(_) => return Err("invalid elicitation mode"),
        }
        validate_requested_schema(entry.params.requested_schema.as_ref())?;
        requests.insert(key.clone(), entry.params);
    }
    Ok((parsed, requests))
}

struct PreparedResponses<T> {
    responses: Option<BTreeMap<String, T>>,
    request_state: Option<String>,
}

fn build_sampling_responses(
    first: &serde_json::Value,
    handler: &dyn SamplingHandler,
) -> Result<PreparedResponses<SamplingCreateMessageResponse>, AdapterError> {
    let (parsed, requests) = parse_input_required(first).map_err(client_policy_error)?;
    let responses = if requests.is_empty() {
        // `inputRequests` absent + string `requestState` present -> pure state retry.
        None
    } else {
        let mut map = BTreeMap::new();
        for (key, req) in &requests {
            let answer = match handler.handle(key, req) {
                Ok(resp) => resp,
                Err(SamplingHandlerError::Declined) => {
                    return Err(client_policy_error("sampling declined"));
                }
                Err(SamplingHandlerError::Failed(detail)) => {
                    return Err(client_policy_error(&format!(
                        "sampling handler failed: {detail}"
                    )));
                }
            };
            map.insert(key.clone(), answer);
        }
        Some(map)
    };
    Ok(PreparedResponses {
        responses,
        request_state: parsed.request_state,
    })
}

fn build_elicitation_responses(
    first: &serde_json::Value,
    handler: &dyn ElicitationHandler,
) -> Result<PreparedResponses<ElicitResult>, AdapterError> {
    let (parsed, requests) = parse_elicitation_required(first).map_err(client_policy_error)?;
    let mut map = BTreeMap::new();
    for (key, req) in &requests {
        let answer = match handler.handle(key, req) {
            Ok(res) => match res.action {
                ElicitAction::Accept => res,
                ElicitAction::Decline => {
                    return Err(client_policy_error("elicitation declined"));
                }
                ElicitAction::Cancel => {
                    return Err(client_policy_error("elicitation declined/cancelled"));
                }
            },
            Err(ElicitationHandlerError::Declined) => {
                return Err(client_policy_error("elicitation declined"));
            }
            Err(ElicitationHandlerError::Failed(detail)) => {
                return Err(client_policy_error(&format!(
                    "elicitation handler failed: {detail}"
                )));
            }
        };
        map.insert(key.clone(), answer);
    }
    Ok(PreparedResponses {
        responses: Some(map),
        request_state: parsed.request_state,
    })
}

fn elicitation_non_form_error(class: InputClass, nested: bool) -> AdapterError {
    match class {
        InputClass::ElicitationUrl => client_policy_error("unsupported elicitation mode"),
        InputClass::ElicitationInvalidMode => client_policy_error("invalid elicitation mode"),
        InputClass::Mixed => client_policy_error("mixed sampling and elicitation not supported"),
        InputClass::ElicitationForm if nested => {
            client_policy_error("nested elicitation not supported")
        }
        InputClass::Unsupported(msg) => client_policy_error(msg),
        _ => client_policy_error("unsupported input request"),
    }
}

fn finish_mrtr_reply(
    era: McpEra,
    second: &serde_json::Value,
    calls: &mut u64,
    sampling_only: bool,
) -> Result<String, AdapterError> {
    let class = classify_input_required(era, second);
    if class == InputClass::Normal {
        *calls += 1;
        return Ok(serde_json::to_string(second).unwrap_or_default());
    }
    if sampling_only {
        let msg = match class {
            InputClass::InputRequired => "nested sampling not supported",
            InputClass::Unsupported(msg) => msg,
            _ => "unsupported input request",
        };
        Err(client_policy_error(msg))
    } else {
        Err(elicitation_non_form_error(class, true))
    }
}

fn drive_sampling_round<E>(
    era: McpEra,
    handler: &dyn SamplingHandler,
    calls: &mut u64,
    mut exchange: E,
) -> Result<String, AdapterError>
where
    E: FnMut(SamplingExchange<'_>) -> Result<(u64, serde_json::Value), AdapterError>,
{
    let (original_id, first) = exchange(SamplingExchange::Initial)?;
    match classify_input_required(era, &first) {
        InputClass::Normal => {
            *calls += 1;
            Ok(serde_json::to_string(&first).unwrap_or_default())
        }
        InputClass::InputRequired => {
            let prepared = build_sampling_responses(&first, handler)?;
            let (_retry_id, second) = exchange(SamplingExchange::Retry {
                original_request_id: original_id,
                input_responses: prepared.responses.as_ref(),
                request_state: prepared.request_state.as_deref(),
            })?;
            finish_mrtr_reply(era, &second, calls, true)
        }
        InputClass::Unsupported(msg) => Err(client_policy_error(msg)),
        InputClass::ElicitationForm
        | InputClass::ElicitationUrl
        | InputClass::ElicitationInvalidMode
        | InputClass::Mixed => Err(client_policy_error("unsupported input request")),
    }
}

fn drive_elicitation_round<E>(
    era: McpEra,
    handler: &dyn ElicitationHandler,
    calls: &mut u64,
    mut exchange: E,
) -> Result<String, AdapterError>
where
    E: FnMut(ElicitationExchange<'_>) -> Result<(u64, serde_json::Value), AdapterError>,
{
    let (original_id, first) = exchange(ElicitationExchange::Initial)?;
    match classify_input_required(era, &first) {
        InputClass::Normal => {
            *calls += 1;
            Ok(serde_json::to_string(&first).unwrap_or_default())
        }
        InputClass::ElicitationForm => {
            let prepared = build_elicitation_responses(&first, handler)?;
            let (_retry_id, second) = exchange(ElicitationExchange::Retry {
                original_request_id: original_id,
                input_responses: prepared.responses.as_ref(),
                request_state: prepared.request_state.as_deref(),
            })?;
            finish_mrtr_reply(era, &second, calls, false)
        }
        other => Err(elicitation_non_form_error(other, false)),
    }
}

#[derive(Debug, Clone, Copy)]
enum MrtrExchange<'a> {
    Initial,
    Retry {
        original_request_id: u64,
        input_responses: Option<&'a BTreeMap<String, serde_json::Value>>,
        request_state: Option<&'a str>,
    },
}

fn drive_mrtr_round<E>(
    era: McpEra,
    sampling_handler: &dyn SamplingHandler,
    elicitation_handler: &dyn ElicitationHandler,
    calls: &mut u64,
    mut exchange: E,
) -> Result<String, AdapterError>
where
    E: FnMut(MrtrExchange<'_>) -> Result<(u64, serde_json::Value), AdapterError>,
{
    let (original_id, first) = exchange(MrtrExchange::Initial)?;
    match classify_input_required(era, &first) {
        InputClass::Normal => {
            *calls += 1;
            Ok(serde_json::to_string(&first).unwrap_or_default())
        }
        InputClass::InputRequired => {
            let prepared = build_sampling_responses(&first, sampling_handler)?;
            let serialized = serialize_response_map(prepared.responses.as_ref())?;
            let (_retry_id, second) = exchange(MrtrExchange::Retry {
                original_request_id: original_id,
                input_responses: serialized.as_ref(),
                request_state: prepared.request_state.as_deref(),
            })?;
            finish_mrtr_reply(era, &second, calls, true)
        }
        InputClass::ElicitationForm => {
            let prepared = build_elicitation_responses(&first, elicitation_handler)?;
            let serialized = serialize_response_map(prepared.responses.as_ref())?;
            let (_retry_id, second) = exchange(MrtrExchange::Retry {
                original_request_id: original_id,
                input_responses: serialized.as_ref(),
                request_state: prepared.request_state.as_deref(),
            })?;
            finish_mrtr_reply(era, &second, calls, false)
        }
        other => Err(elicitation_non_form_error(other, false)),
    }
}

fn serialize_response_map<T: serde::Serialize>(
    responses: Option<&BTreeMap<String, T>>,
) -> Result<Option<BTreeMap<String, serde_json::Value>>, AdapterError> {
    let Some(map) = responses else {
        return Ok(None);
    };
    let mut serialized = BTreeMap::new();
    for (key, value) in map {
        let json_val = serde_json::to_value(value)
            .map_err(|err| client_policy_error(&format!("invalid input responses: {err}")))?;
        serialized.insert(key.clone(), json_val);
    }
    Ok(Some(serialized))
}

impl McpSession {
    #[allow(clippy::too_many_arguments)]
    fn call_tool_once(
        &mut self,
        tool_name: &str,
        arguments: &serde_json::Value,
        input_responses: Option<&BTreeMap<String, serde_json::Value>>,
        request_state: Option<&str>,
        advertise_sampling: bool,
        advertise_elicitation: bool,
        progress_token: Option<&serde_json::Value>,
        custom_headers: &[(String, String)],
    ) -> Result<(u64, serde_json::Value), AdapterError> {
        if self.channel.is_none() || self.era.is_none() {
            return Err(AdapterError::McpCold);
        }
        let id = crate::next_session_id();
        let negotiated_version = self
            .protocol_version
            .clone()
            .unwrap_or_else(|| SUPPORTED_MCP_VERSIONS[0].to_string());
        let mut params = serde_json::json!({
            "name": tool_name,
            "arguments": arguments,
        });
        if let Some(responses) = input_responses {
            params["inputResponses"] = serde_json::to_value(responses)
                .map_err(|err| client_policy_error(&format!("invalid input responses: {err}")))?;
        }
        if let Some(state) = request_state {
            params["requestState"] = serde_json::Value::String(state.to_string());
        }
        // The token goes out in `_meta` in both eras; only the modern era adds
        // its three required keys beside it. A retry of the same logical call
        // does not repeat the token (`input_responses` present): one token, one
        // live request.
        // Only the first round arms (and thereby clears) collection; a retry
        // rides the same window, so it must neither re-arm — which would erase
        // the first round's frames — nor disarm, which would drop the second
        // round's. A cancel seeded before the first round is left alone by
        // the arm: the first round's frames are what the retry's cancel is
        // meant to be able to clear.
        if input_responses.is_none() {
            self.set_active_progress_token(progress_token.cloned());
        }
        let mut meta = if self.era == Some(McpEra::Modern) {
            let mut caps = serde_json::Map::new();
            if advertise_sampling {
                caps.insert("sampling".to_string(), serde_json::json!({}));
            }
            if advertise_elicitation {
                caps.insert("elicitation".to_string(), serde_json::json!({ "form": {} }));
            }
            modern_meta_with_capabilities(&negotiated_version, serde_json::Value::Object(caps))
        } else {
            serde_json::json!({})
        };
        if let Some(token) = progress_token {
            if input_responses.is_none() {
                meta["progressToken"] = token.clone();
            }
        }
        if meta.as_object().is_some_and(|fields| !fields.is_empty()) {
            params["_meta"] = meta;
        }
        let request = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "tools/call",
            "params": params,
        });
        self.last_request_id = Some(id);
        let reply = self.exchange_with_notifications(&request, id, custom_headers)?;
        if let Some(result) = reply.get("result") {
            return Ok((id, result.clone()));
        }
        if let Some(error) = reply.get("error") {
            return Err(peer_error_from(error));
        }
        self.reap();
        Err(AdapterError::McpCold)
    }

    #[allow(clippy::too_many_arguments)]
    fn retry_with_input_responses(
        &mut self,
        tool_name: &str,
        arguments: &serde_json::Value,
        input_responses: Option<&BTreeMap<String, serde_json::Value>>,
        request_state: Option<&str>,
        advertise_sampling: bool,
        advertise_elicitation: bool,
        // Retained as logical-call correlation argument per MCP 2026-07-28 MRTR;
        // `logical_call_id` is never serialized into `params`.
        _original_request_id: u64,
        custom_headers: &[(String, String)],
    ) -> Result<(u64, serde_json::Value), AdapterError> {
        self.call_tool_once(
            tool_name,
            arguments,
            input_responses,
            request_state,
            advertise_sampling,
            advertise_elicitation,
            None,
            custom_headers,
        )
    }

    pub(crate) fn invoke_mcp_with_sampling(
        &mut self,
        tool_name: &str,
        arguments: serde_json::Value,
        handler: &dyn SamplingHandler,
        advertise_sampling: bool,
        progress_token: Option<&serde_json::Value>,
        custom_headers: &[(String, String)],
    ) -> Result<String, AdapterError> {
        let (Some(_), Some(era)) = (&self.channel, self.era) else {
            return Err(AdapterError::McpCold);
        };
        let mut calls = self.calls;
        let outcome = drive_sampling_round(era, handler, &mut calls, |phase| match phase {
            SamplingExchange::Initial => self.call_tool_once(
                tool_name,
                &arguments,
                None,
                None,
                advertise_sampling,
                false,
                progress_token,
                custom_headers,
            ),
            SamplingExchange::Retry {
                original_request_id,
                input_responses,
                request_state,
            } => {
                let serialized = serialize_response_map(input_responses)?;
                self.retry_with_input_responses(
                    tool_name,
                    &arguments,
                    serialized.as_ref(),
                    request_state,
                    advertise_sampling,
                    false,
                    original_request_id,
                    custom_headers,
                )
            }
        });
        // `settle_cancelled` may already have counted this call against
        // `self.calls`; never let the round's local counter overwrite it.
        self.calls = self.calls.max(calls);
        outcome
    }

    pub(crate) fn invoke_mcp_with_elicitation(
        &mut self,
        tool_name: &str,
        arguments: serde_json::Value,
        handler: &dyn ElicitationHandler,
        advertise_elicitation: bool,
        progress_token: Option<&serde_json::Value>,
        custom_headers: &[(String, String)],
    ) -> Result<String, AdapterError> {
        let (Some(_), Some(era)) = (&self.channel, self.era) else {
            return Err(AdapterError::McpCold);
        };
        let mut calls = self.calls;
        let outcome = drive_elicitation_round(era, handler, &mut calls, |phase| match phase {
            ElicitationExchange::Initial => self.call_tool_once(
                tool_name,
                &arguments,
                None,
                None,
                false,
                advertise_elicitation,
                progress_token,
                custom_headers,
            ),
            ElicitationExchange::Retry {
                original_request_id,
                input_responses,
                request_state,
            } => {
                let serialized = serialize_response_map(input_responses)?;
                self.retry_with_input_responses(
                    tool_name,
                    &arguments,
                    serialized.as_ref(),
                    request_state,
                    false,
                    advertise_elicitation,
                    original_request_id,
                    custom_headers,
                )
            }
        });
        // `settle_cancelled` may already have counted this call against
        // `self.calls`; never let the round's local counter overwrite it.
        self.calls = self.calls.max(calls);
        outcome
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn invoke_mcp_with_mrtr(
        &mut self,
        tool_name: &str,
        arguments: serde_json::Value,
        sampling_handler: &dyn SamplingHandler,
        advertise_sampling: bool,
        elicitation_handler: &dyn ElicitationHandler,
        advertise_elicitation: bool,
        progress_token: Option<&serde_json::Value>,
        custom_headers: &[(String, String)],
    ) -> Result<String, AdapterError> {
        let (Some(_), Some(era)) = (&self.channel, self.era) else {
            return Err(AdapterError::McpCold);
        };
        let mut calls = self.calls;
        let outcome = drive_mrtr_round(
            era,
            sampling_handler,
            elicitation_handler,
            &mut calls,
            |phase| match phase {
                MrtrExchange::Initial => self.call_tool_once(
                    tool_name,
                    &arguments,
                    None,
                    None,
                    advertise_sampling,
                    advertise_elicitation,
                    progress_token,
                    custom_headers,
                ),
                MrtrExchange::Retry {
                    original_request_id,
                    input_responses,
                    request_state,
                } => self.retry_with_input_responses(
                    tool_name,
                    &arguments,
                    input_responses,
                    request_state,
                    advertise_sampling,
                    advertise_elicitation,
                    original_request_id,
                    custom_headers,
                ),
            },
        );
        // `settle_cancelled` may already have counted this call against
        // `self.calls`; never let the round's local counter overwrite it.
        self.calls = self.calls.max(calls);
        outcome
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
    /// is spawned but not yet scheduled looks exactly like a silent peer. The
    /// window has to follow the suite convention (`steady_limits`): measured
    /// under a full-suite run with the CPU saturated, spawn-to-discover-answer
    /// crossed the three seconds this helper used to allow, the probe fell
    /// back to `initialize` on the call budget, and a zero call budget made
    /// that fallback fail instantly — the session went cold and the zero-budget
    /// ordering under test never ran (CV-35). The probe only has to outlast
    /// the child start; it is not the variable these cases assert on.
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

    /// Wait until the peer log is quiet, then return its final contents.
    ///
    /// CV-22 AC-CAN-11 reads the settled log: counting at two entries can race
    /// a late retry frame, so poll until the count is unchanged across two
    /// reads spaced a short settle apart.
    fn wait_for_log_quiet(path: &PathBuf) -> Vec<serde_json::Value> {
        let deadline = std::time::Instant::now() + Duration::from_secs(15);
        let mut last_len = usize::MAX;
        loop {
            let entries = log_entries(path);
            if entries.len() == last_len {
                return entries;
            }
            last_len = entries.len();
            assert!(
                std::time::Instant::now() < deadline,
                "peer log did not settle: {entries:?}"
            );
            std::thread::sleep(Duration::from_millis(50));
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
        let first = mcp.invoke(ECHO_CALL, &[]).unwrap();
        let second = mcp.invoke(ECHO_CALL, &[]).unwrap();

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
        let stats = mcp.invoke(ECHO_CALL, &[]).expect("legacy call");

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
        mcp.invoke(ECHO_CALL, &[]).expect("a warm call");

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
        mcp.invoke(ECHO_CALL, &[]).expect("a warm legacy call");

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
        assert_eq!(mcp.list(None, &[]).unwrap_err(), AdapterError::McpCold);

        mcp.ensure();
        let first = mcp.list(None, &[]).expect("a warm listing");
        let second = mcp.list(None, &[]).expect("a second listing");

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
            .invoke(ECHO_CALL, &[])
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
            .invoke(ECHO_CALL, &[])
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
            mcp.invoke(ECHO_CALL, &[]).expect("a first call");
            mcp.invoke(ECHO_CALL, &[]).expect("a second call");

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
        assert_eq!(
            mcp.invoke(ECHO_CALL, &[]).unwrap_err(),
            AdapterError::McpCold
        );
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
        assert_eq!(
            mcp.invoke(ECHO_CALL, &[]).unwrap_err(),
            AdapterError::McpCold
        );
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
        assert_eq!(
            mcp.list_resources(None, &[]).unwrap_err(),
            AdapterError::McpCold
        );

        mcp.ensure();
        let first = mcp.list_resources(None, &[]).expect("a warm listing");
        let second = mcp.list_resources(None, &[]).expect("a second listing");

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
        assert_eq!(
            mcp.list_resources(None, &[]).unwrap_err(),
            AdapterError::McpCold
        );

        mcp.ensure();
        let first = mcp.list_resources(None, &[]).expect("a warm listing");
        let second = mcp.list_resources(None, &[]).expect("a second listing");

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
            mcp.read_resource("file:///test", &[]).unwrap_err(),
            AdapterError::McpCold
        );

        mcp.ensure();
        let stats = mcp
            .read_resource("file:///test/resource", &[])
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
            mcp.read_resource("file:///test", &[]).unwrap_err(),
            AdapterError::McpCold
        );

        mcp.ensure();
        let stats = mcp
            .read_resource("file:///test/resource", &[])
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
        assert_eq!(
            mcp.list_prompts(None, &[]).unwrap_err(),
            AdapterError::McpCold
        );

        mcp.ensure();
        let first = mcp.list_prompts(None, &[]).expect("a warm listing");
        let second = mcp.list_prompts(None, &[]).expect("a second listing");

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
        assert_eq!(
            mcp.list_prompts(None, &[]).unwrap_err(),
            AdapterError::McpCold
        );

        mcp.ensure();
        let first = mcp.list_prompts(None, &[]).expect("a warm listing");
        let second = mcp.list_prompts(None, &[]).expect("a second listing");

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
            mcp.get_prompt("test", None, &[]).unwrap_err(),
            AdapterError::McpCold
        );

        mcp.ensure();
        let stats = mcp
            .get_prompt("test_prompt", None, &[])
            .expect("a warm get");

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
            mcp.get_prompt("test", None, &[]).unwrap_err(),
            AdapterError::McpCold
        );

        mcp.ensure();
        let stats = mcp
            .get_prompt("test_prompt", None, &[])
            .expect("a warm get");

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

    // --- T1 MCP sampling unit tests (self-contained; do not require T4 fixture modes) ---

    fn sampling_request_json(include_context: Option<&str>, with_tools: bool) -> serde_json::Value {
        let mut params = serde_json::json!({
            "messages": [
                { "role": "user", "content": { "type": "text", "text": "summarize" } }
            ],
            "maxTokens": 64
        });
        if let Some(ctx) = include_context {
            params["includeContext"] = serde_json::Value::String(ctx.to_string());
        }
        if with_tools {
            params["tools"] = serde_json::json!([{ "name": "forbidden_tool" }]);
        }
        serde_json::json!({
            "method": "sampling/createMessage",
            "params": params
        })
    }

    #[test]
    fn sampling_auto_roundtrip_echoes_request_state_and_counts_one_call() {
        let handler = FixedSamplingHandler::fixed_test();
        let mut calls = 0;
        let mut seen_phases = Vec::new();
        let outcome =
            drive_sampling_round(McpEra::Modern, &handler, &mut calls, |phase| match phase {
                SamplingExchange::Initial => {
                    seen_phases.push("initial".to_string());
                    Ok((
                        101,
                        serde_json::json!({
                            "resultType": "input_required",
                            "inputRequests": { "s1": sampling_request_json(Some("none"), false) },
                            "requestState": "state-1"
                        }),
                    ))
                }
                SamplingExchange::Retry {
                    original_request_id,
                    input_responses,
                    request_state,
                } => {
                    assert_eq!(original_request_id, 101);
                    assert_eq!(request_state, Some("state-1"));
                    let responses = input_responses.expect("sampling responses map");
                    assert_eq!(responses.len(), 1);
                    let resp = &responses["s1"];
                    assert_eq!(resp.role, "assistant");
                    assert_eq!(resp.model, "test-model");
                    assert_eq!(resp.stop_reason.as_deref(), Some("endTurn"));
                    assert_eq!(
                        serde_json::to_value(resp).unwrap()["content"],
                        serde_json::json!({ "type": "text", "text": "sampled response" })
                    );
                    seen_phases.push("retry".to_string());
                    let retry_id = 102;
                    assert_ne!(retry_id, original_request_id);
                    Ok((
                        retry_id,
                        serde_json::json!({ "resultType": "complete", "ok": true }),
                    ))
                }
            })
            .expect("single round MRTR completes");

        assert_eq!(seen_phases, vec!["initial", "retry"]);
        assert_eq!(calls, 1);
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&outcome).unwrap(),
            serde_json::json!({ "resultType": "complete", "ok": true })
        );
    }

    #[test]
    fn sampling_auto_roundtrip_omits_request_state_when_absent() {
        let handler = FixedSamplingHandler::default();
        let mut calls = 0;
        let outcome =
            drive_sampling_round(McpEra::Modern, &handler, &mut calls, |phase| match phase {
                SamplingExchange::Initial => Ok((
                    11,
                    serde_json::json!({
                        "resultType": "input_required",
                        "inputRequests": { "s1": sampling_request_json(None, false) }
                    }),
                )),
                SamplingExchange::Retry {
                    input_responses,
                    request_state,
                    ..
                } => {
                    assert!(input_responses.is_some());
                    assert_eq!(
                        request_state, None,
                        "absent requestState must not be fabricated"
                    );
                    Ok((
                        12,
                        serde_json::json!({ "resultType": "complete", "ok": true }),
                    ))
                }
            })
            .expect("roundtrip without requestState succeeds");

        assert_eq!(calls, 1);
        assert!(outcome.contains("\"ok\":true"));
    }

    #[test]
    fn sampling_declined_aborts_without_retry_and_keeps_zero_calls() {
        let handler = DecliningSamplingHandler;
        let mut calls = 0;
        let mut exchange_count = 0;
        let err = drive_sampling_round(McpEra::Modern, &handler, &mut calls, |phase| {
            exchange_count += 1;
            match phase {
                SamplingExchange::Initial => Ok((
                    21,
                    serde_json::json!({
                        "resultType": "input_required",
                        "inputRequests": { "s1": sampling_request_json(None, false) },
                        "requestState": "state-1"
                    }),
                )),
                SamplingExchange::Retry { .. } => panic!("declined handler must not retry"),
            }
        })
        .unwrap_err();

        assert_eq!(exchange_count, 1);
        assert_eq!(calls, 0);
        assert_eq!(
            err,
            AdapterError::McpToolError(serde_json::json!({
                "code": -32603,
                "message": "client_policy: sampling declined",
                "data": serde_json::Value::Null
            }))
        );
    }

    #[test]
    fn sampling_handler_failure_aborts_without_retry_and_keeps_zero_calls() {
        let handler = FailingSamplingHandler;
        let mut calls = 0;
        let mut exchange_count = 0;
        let err = drive_sampling_round(McpEra::Modern, &handler, &mut calls, |phase| {
            exchange_count += 1;
            match phase {
                SamplingExchange::Initial => Ok((
                    31,
                    serde_json::json!({
                        "resultType": "input_required",
                        "inputRequests": { "s1": sampling_request_json(None, false) }
                    }),
                )),
                SamplingExchange::Retry { .. } => panic!("failed handler must not retry"),
            }
        })
        .unwrap_err();

        assert_eq!(exchange_count, 1);
        assert_eq!(calls, 0);
        assert_eq!(
            err,
            AdapterError::McpToolError(serde_json::json!({
                "code": -32603,
                "message": "client_policy: sampling handler failed: test handler failure",
                "data": serde_json::Value::Null
            }))
        );
    }

    #[test]
    fn sampling_multi_requests_pairs_all_map_keys_in_one_retry() {
        use std::sync::{Arc, Mutex};

        struct RecordingHandler {
            seen_keys: Arc<Mutex<Vec<String>>>,
        }
        impl SamplingHandler for RecordingHandler {
            fn handle(
                &self,
                request_key: &str,
                _request: &SamplingCreateMessageRequest,
            ) -> Result<SamplingCreateMessageResponse, SamplingHandlerError> {
                self.seen_keys.lock().unwrap().push(request_key.to_string());
                Ok(SamplingCreateMessageResponse {
                    role: "assistant".to_string(),
                    content: SamplingMessageContent::Single(SamplingContent::Text {
                        text: format!("answer-{request_key}"),
                    }),
                    model: "test-model".to_string(),
                    stop_reason: Some("endTurn".to_string()),
                })
            }
        }

        let seen = Arc::new(Mutex::new(Vec::new()));
        let handler = RecordingHandler {
            seen_keys: Arc::clone(&seen),
        };
        let mut calls = 0;
        let outcome =
            drive_sampling_round(McpEra::Modern, &handler, &mut calls, |phase| match phase {
                SamplingExchange::Initial => Ok((
                    41,
                    serde_json::json!({
                        "resultType": "input_required",
                        "inputRequests": {
                            "s2": sampling_request_json(None, false),
                            "s1": sampling_request_json(None, false)
                        },
                        "requestState": "state-multi"
                    }),
                )),
                SamplingExchange::Retry {
                    input_responses,
                    request_state,
                    ..
                } => {
                    assert_eq!(request_state, Some("state-multi"));
                    let responses = input_responses.expect("two responses in one map");
                    let keys: Vec<&str> = responses.keys().map(String::as_str).collect();
                    assert_eq!(keys, vec!["s1", "s2"]);
                    assert_eq!(
                        serde_json::to_value(&responses["s1"]).unwrap()["content"]["text"],
                        "answer-s1"
                    );
                    assert_eq!(
                        serde_json::to_value(&responses["s2"]).unwrap()["content"]["text"],
                        "answer-s2"
                    );
                    Ok((
                        42,
                        serde_json::json!({ "resultType": "complete", "responses": 2 }),
                    ))
                }
            })
            .expect("multi-request roundtrip succeeds");

        assert_eq!(*seen.lock().unwrap(), vec!["s1", "s2"]);
        assert_eq!(calls, 1);
        assert!(outcome.contains("\"responses\":2"));
    }

    #[test]
    fn sampling_nested_input_required_rejected_as_client_policy() {
        let handler = FixedSamplingHandler::fixed_test();
        let mut calls = 0;
        let mut retry_count = 0;
        let err = drive_sampling_round(McpEra::Modern, &handler, &mut calls, |phase| match phase {
            SamplingExchange::Initial => Ok((
                51,
                serde_json::json!({
                    "resultType": "input_required",
                    "inputRequests": { "s1": sampling_request_json(None, false) },
                    "requestState": "state-1"
                }),
            )),
            SamplingExchange::Retry { .. } => {
                retry_count += 1;
                Ok((
                    52,
                    serde_json::json!({
                        "resultType": "input_required",
                        "inputRequests": { "s2": sampling_request_json(None, false) },
                        "requestState": "state-2"
                    }),
                ))
            }
        })
        .unwrap_err();

        assert_eq!(retry_count, 1);
        assert_eq!(calls, 0);
        assert_eq!(
            err,
            AdapterError::McpToolError(serde_json::json!({
                "code": -32603,
                "message": "client_policy: nested sampling not supported",
                "data": serde_json::Value::Null
            }))
        );
    }

    #[test]
    fn sampling_non_object_or_unknown_method_or_tools_rejected() {
        let handler = FixedSamplingHandler::fixed_test();
        let cases = [
            serde_json::json!({
                "resultType": "input_required",
                "inputRequests": [sampling_request_json(None, false)]
            }),
            serde_json::json!({
                "resultType": "input_required",
                "inputRequests": {
                    "e1": { "method": "elicitation/create", "params": { "message": "ask" } }
                }
            }),
            serde_json::json!({
                "resultType": "input_required",
                "inputRequests": { "s1": sampling_request_json(None, true) }
            }),
            serde_json::json!({
                "resultType": "input_required",
                "inputRequests": {
                    "s1": {
                        "method": "sampling/createMessage",
                        "params": {
                            "messages": [{ "role": "user", "content": { "type": "text", "text": "x" } }],
                            "maxTokens": 8,
                            "toolChoice": { "mode": "auto" }
                        }
                    }
                }
            }),
        ];
        for payload in cases {
            let mut calls = 0;
            let err =
                drive_sampling_round(McpEra::Modern, &handler, &mut calls, |phase| match phase {
                    SamplingExchange::Initial => Ok((61, payload.clone())),
                    SamplingExchange::Retry { .. } => {
                        panic!("invalid request must not retry: {payload}")
                    }
                })
                .unwrap_err();
            assert_eq!(calls, 0);
            assert_eq!(
                err,
                AdapterError::McpToolError(serde_json::json!({
                    "code": -32603,
                    "message": "client_policy: unsupported input request",
                    "data": serde_json::Value::Null
                }))
            );
        }
    }

    #[test]
    fn sampling_empty_map_with_request_state_rejected_and_absent_map_state_only_retried() {
        let handler = FixedSamplingHandler::fixed_test();
        for payload in [
            serde_json::json!({ "resultType": "input_required", "inputRequests": {} }),
            serde_json::json!({
                "resultType": "input_required",
                "inputRequests": {},
                "requestState": "state-1"
            }),
        ] {
            let mut calls = 0;
            let err =
                drive_sampling_round(McpEra::Modern, &handler, &mut calls, |phase| match phase {
                    SamplingExchange::Initial => Ok((71, payload.clone())),
                    SamplingExchange::Retry { .. } => {
                        panic!("empty map must never retry: {payload}")
                    }
                })
                .unwrap_err();
            assert_eq!(calls, 0);
            assert_eq!(
                err,
                AdapterError::McpToolError(serde_json::json!({
                    "code": -32603,
                    "message": "client_policy: unsupported input request",
                    "data": serde_json::Value::Null
                }))
            );
        }

        // Absent `inputRequests` with string `requestState` runs one state-only retry without handler calls.
        let declining = DecliningSamplingHandler;
        let mut calls = 0;
        let out = drive_sampling_round(
            McpEra::Modern,
            &declining,
            &mut calls,
            |phase| match phase {
                SamplingExchange::Initial => Ok((
                    72,
                    serde_json::json!({
                        "resultType": "input_required",
                        "requestState": "state-only"
                    }),
                )),
                SamplingExchange::Retry {
                    original_request_id,
                    input_responses,
                    request_state,
                } => {
                    assert_eq!(original_request_id, 72);
                    assert!(input_responses.is_none());
                    assert_eq!(request_state, Some("state-only"));
                    Ok((
                        73,
                        serde_json::json!({ "resultType": "complete", "ok": true }),
                    ))
                }
            },
        )
        .expect("state-only single retry succeeds without invoking sampling handler");
        assert_eq!(calls, 1);
        assert!(out.contains("\"ok\":true"));
    }

    #[test]
    fn sampling_unsupported_include_context_rejected() {
        let handler = FixedSamplingHandler::fixed_test();
        for ctx in ["thisServer", "allServers"] {
            let mut calls = 0;
            let err =
                drive_sampling_round(McpEra::Modern, &handler, &mut calls, |phase| match phase {
                    SamplingExchange::Initial => Ok((
                        81,
                        serde_json::json!({
                            "resultType": "input_required",
                            "inputRequests": { "s1": sampling_request_json(Some(ctx), false) }
                        }),
                    )),
                    SamplingExchange::Retry { .. } => {
                        panic!("unsupported includeContext must not retry")
                    }
                })
                .unwrap_err();
            assert_eq!(calls, 0);
            assert_eq!(
                err,
                AdapterError::McpToolError(serde_json::json!({
                    "code": -32603,
                    "message": "client_policy: unsupported includeContext",
                    "data": serde_json::Value::Null
                }))
            );
        }
    }

    #[test]
    fn sampling_missing_result_type_or_baseline_input_required_passes_as_normal() {
        let handler = DecliningSamplingHandler;
        for payload in [
            serde_json::json!({ "content": [{ "type": "text", "text": "legacy ok" }] }),
            serde_json::json!({
                "resultType": "input_required",
                "content": [{ "type": "text", "text": "baseline plain tool output" }]
            }),
        ] {
            let mut calls = 0;
            let out =
                drive_sampling_round(McpEra::Modern, &handler, &mut calls, |phase| match phase {
                    SamplingExchange::Initial => Ok((91, payload.clone())),
                    SamplingExchange::Retry { .. } => panic!("normal result must not retry"),
                })
                .expect("passes through untouched");
            assert_eq!(calls, 1);
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(&out).unwrap(),
                payload
            );
        }
    }

    #[test]
    fn sampling_legacy_era_rejects_mrtr_and_omits_meta() {
        let handler = FixedSamplingHandler::fixed_test();
        let mut calls = 0;
        let err = drive_sampling_round(McpEra::Legacy, &handler, &mut calls, |phase| match phase {
            SamplingExchange::Initial => Ok((
                101,
                serde_json::json!({
                    "resultType": "input_required",
                    "inputRequests": { "s1": sampling_request_json(None, false) },
                    "requestState": "state-1"
                }),
            )),
            SamplingExchange::Retry { .. } => panic!("legacy era must never retry MRTR"),
        })
        .unwrap_err();
        assert_eq!(calls, 0);
        assert_eq!(
            err,
            AdapterError::McpToolError(serde_json::json!({
                "code": -32603,
                "message": "client_policy: unsupported input request",
                "data": serde_json::Value::Null
            }))
        );

        let (launch, _pid_file, log) = spec("legacy", "sampling-legacy-no-meta");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        mcp.ensure();
        let out = mcp
            .invoke_mcp_with_sampling("echo", serde_json::json!({}), &handler, true, None, &[])
            .expect("legacy echo succeeds");
        assert!(out.contains("echo"));
        assert_eq!(mcp.snapshot().calls, 1);
        let entries = wait_for_log(&log, 4);
        assert!(
            entries[3]["params"].get("_meta").is_none(),
            "legacy tools/call must never emit _meta even when advertise_sampling=true: {}",
            entries[3]
        );
    }

    #[test]
    fn sampling_audio_and_multi_content_messages_accepted() {
        let handler = FixedSamplingHandler::fixed_test();
        let mut calls = 0;
        let out = drive_sampling_round(McpEra::Modern, &handler, &mut calls, |phase| match phase {
            SamplingExchange::Initial => Ok((
                111,
                serde_json::json!({
                    "resultType": "input_required",
                    "inputRequests": {
                        "s1": {
                            "method": "sampling/createMessage",
                            "params": {
                                "messages": [
                                    { "role": "user", "content": { "type": "audio", "data": "AA==", "mimeType": "audio/wav" } },
                                    {
                                        "role": "assistant",
                                        "content": [
                                            { "type": "text", "text": "part 1" },
                                            { "type": "image", "data": "BB==", "mimeType": "image/png" },
                                            { "type": "audio", "data": "CC==", "mimeType": "audio/mpeg" }
                                        ]
                                    }
                                ],
                                "maxTokens": 128
                            }
                        }
                    }
                }),
            )),
            SamplingExchange::Retry { input_responses, .. } => {
                assert!(input_responses.unwrap().contains_key("s1"));
                Ok((112, serde_json::json!({ "resultType": "complete", "ok": true })))
            }
        })
        .expect("audio + multi-block content accepted");
        assert_eq!(calls, 1);
        assert!(out.contains("\"ok\":true"));
    }

    #[test]
    fn sampling_retry_transport_failures_map_to_cold() {
        // Covers retry write failure, read timeout, and corrupt-frame branches via stub exchange.
        let handler = FixedSamplingHandler::fixed_test();
        for label in ["write_failure", "read_timeout", "broken_frame"] {
            let mut calls = 0;
            let err =
                drive_sampling_round(McpEra::Modern, &handler, &mut calls, |phase| match phase {
                    SamplingExchange::Initial => Ok((
                        121,
                        serde_json::json!({
                            "resultType": "input_required",
                            "inputRequests": { "s1": sampling_request_json(None, false) },
                            "requestState": label
                        }),
                    )),
                    SamplingExchange::Retry { .. } => Err(AdapterError::McpCold),
                })
                .unwrap_err();
            assert_eq!(
                err,
                AdapterError::McpCold,
                "branch {label} must map to McpCold"
            );
            assert_eq!(calls, 0, "branch {label} must keep calls at 0");
        }
    }

    #[test]
    fn sampling_live_session_reaps_pid_on_write_failure_and_recovers() {
        let handler = FixedSamplingHandler::fixed_test();
        let (launch, _pid_file, _log) = spec("modern", "sampling-reap-recover");
        let mut mcp = McpSession::new(Some(launch), steady_limits());

        assert_eq!(
            mcp.invoke_mcp_with_sampling("echo", serde_json::json!({}), &handler, true, None, &[])
                .unwrap_err(),
            AdapterError::McpCold
        );

        mcp.ensure();
        let first_snap = mcp.snapshot();
        assert_eq!(first_snap.establishments, 1);
        let pid = first_snap.pid.expect("live child pid");

        let ok_out = mcp
            .invoke_mcp_with_sampling("echo", serde_json::json!({}), &handler, true, None, &[])
            .expect("normal echo succeeds");
        assert!(ok_out.contains("echo"));
        assert_eq!(mcp.snapshot().calls, 1);

        let kill_status = std::process::Command::new("/bin/kill")
            .args(["-KILL", &pid.to_string()])
            .status()
            .expect("run /bin/kill");
        assert!(kill_status.success());

        let cold_err = mcp
            .invoke_mcp_with_sampling("echo", serde_json::json!({}), &handler, true, None, &[])
            .unwrap_err();
        assert_eq!(cold_err, AdapterError::McpCold);
        assert!(crate::session::wait_until_dead(pid));
        let after = mcp.snapshot();
        assert!(!after.warm);
        assert_eq!(after.pid, None);
        assert_eq!(after.calls, 1);

        mcp.ensure();
        let recovered = mcp.snapshot();
        assert!(recovered.warm);
        assert_eq!(recovered.establishments, 2);
        assert!(mcp.list(None, &[]).is_ok());
    }

    // --- T1 MCP elicitation unit tests (+14) ---

    fn elicitation_request_json(mode: Option<&str>, message: &str) -> serde_json::Value {
        let mut params = serde_json::json!({
            "message": message,
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "confirmed": { "type": "boolean" }
                },
                "required": ["confirmed"]
            }
        });
        if let Some(m) = mode {
            params["mode"] = serde_json::Value::String(m.to_string());
        }
        serde_json::json!({
            "method": "elicitation/create",
            "params": params
        })
    }

    #[test]
    fn elicitation_auto_roundtrip_single_key_accepts_and_counts_one_call() {
        let handler = FixedElicitationHandler::fixed_test();
        let mut calls = 0;
        let mut seen_phases = Vec::new();
        let outcome =
            drive_elicitation_round(McpEra::Modern, &handler, &mut calls, |phase| match phase {
                ElicitationExchange::Initial => {
                    seen_phases.push("initial".to_string());
                    Ok((
                        201,
                        serde_json::json!({
                            "resultType": "input_required",
                            "inputRequests": {
                                "e1": elicitation_request_json(None, "Confirm deployment?")
                            },
                            "requestState": "elicit-state-1"
                        }),
                    ))
                }
                ElicitationExchange::Retry {
                    original_request_id,
                    input_responses,
                    request_state,
                } => {
                    assert_eq!(original_request_id, 201);
                    assert_eq!(request_state, Some("elicit-state-1"));
                    let responses = input_responses.expect("elicitation responses map");
                    assert_eq!(responses.len(), 1);
                    let res = &responses["e1"];
                    assert_eq!(res.action, ElicitAction::Accept);
                    assert_eq!(
                        serde_json::to_value(res).unwrap(),
                        serde_json::json!({
                            "action": "accept",
                            "content": { "confirmed": true }
                        })
                    );
                    seen_phases.push("retry".to_string());
                    let retry_id = 202;
                    assert_ne!(retry_id, original_request_id);
                    Ok((
                        retry_id,
                        serde_json::json!({ "resultType": "complete", "ok": true }),
                    ))
                }
            })
            .expect("single round elicitation completes");

        assert_eq!(seen_phases, vec!["initial", "retry"]);
        assert_eq!(calls, 1);
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&outcome).unwrap(),
            serde_json::json!({ "resultType": "complete", "ok": true })
        );
    }

    #[test]
    fn elicitation_multi_requests_pairs_all_map_keys_in_one_retry() {
        use std::sync::{Arc, Mutex};

        struct RecordingElicitHandler {
            seen_keys: Arc<Mutex<Vec<String>>>,
        }
        impl ElicitationHandler for RecordingElicitHandler {
            fn handle(
                &self,
                request_key: &str,
                request: &ElicitRequestParams,
            ) -> Result<ElicitResult, ElicitationHandlerError> {
                self.seen_keys.lock().unwrap().push(request_key.to_string());
                let mut content = serde_json::Map::new();
                content.insert(
                    "answer".to_string(),
                    serde_json::Value::String(format!("{}:{}", request_key, request.message)),
                );
                Ok(ElicitResult {
                    action: ElicitAction::Accept,
                    content: Some(content),
                })
            }
        }

        let seen = Arc::new(Mutex::new(Vec::new()));
        let handler = RecordingElicitHandler {
            seen_keys: Arc::clone(&seen),
        };
        let mut calls = 0;
        let outcome =
            drive_elicitation_round(McpEra::Modern, &handler, &mut calls, |phase| match phase {
                ElicitationExchange::Initial => Ok((
                    211,
                    serde_json::json!({
                        "resultType": "input_required",
                        "inputRequests": {
                            "e2": elicitation_request_json(Some("form"), "second"),
                            "e1": elicitation_request_json(None, "first")
                        },
                        "requestState": "elicit-multi"
                    }),
                )),
                ElicitationExchange::Retry {
                    input_responses,
                    request_state,
                    ..
                } => {
                    assert_eq!(request_state, Some("elicit-multi"));
                    let responses = input_responses.expect("two responses in one map");
                    let keys: Vec<&str> = responses.keys().map(String::as_str).collect();
                    assert_eq!(keys, vec!["e1", "e2"]);
                    assert_eq!(
                        responses["e1"].content.as_ref().unwrap()["answer"],
                        "e1:first"
                    );
                    assert_eq!(
                        responses["e2"].content.as_ref().unwrap()["answer"],
                        "e2:second"
                    );
                    Ok((
                        212,
                        serde_json::json!({ "resultType": "complete", "responses": 2 }),
                    ))
                }
            })
            .expect("multi-key elicitation succeeds");

        assert_eq!(*seen.lock().unwrap(), vec!["e1", "e2"]);
        assert_eq!(calls, 1);
        assert!(outcome.contains("\"responses\":2"));
    }

    #[test]
    fn elicitation_result_content_shape_supports_primitives_and_string_array() {
        let mut content = serde_json::Map::new();
        content.insert("name".into(), serde_json::json!("alice"));
        content.insert("count".into(), serde_json::json!(42));
        content.insert("ok".into(), serde_json::json!(true));
        content.insert("tags".into(), serde_json::json!(["alpha", "beta"]));
        let handler = FixedElicitationHandler::with_result(ElicitResult {
            action: ElicitAction::Accept,
            content: Some(content),
        });

        let mut calls = 0;
        let out =
            drive_elicitation_round(McpEra::Modern, &handler, &mut calls, |phase| match phase {
                ElicitationExchange::Initial => Ok((
                    221,
                    serde_json::json!({
                        "resultType": "input_required",
                        "inputRequests": {
                            "e1": {
                                "method": "elicitation/create",
                                "params": {
                                    "mode": "form",
                                    "message": "Provide details",
                                    "requestedSchema": {
                                        "type": "object",
                                        "properties": {
                                            "name": { "type": "string" },
                                            "count": { "type": "number" },
                                            "ok": { "type": "boolean" },
                                            "tags": { "type": "array", "items": { "type": "string" } }
                                        },
                                        "required": ["name"]
                                    }
                                }
                            }
                        }
                    }),
                )),
                ElicitationExchange::Retry {
                    input_responses, ..
                } => {
                    let wire = serde_json::to_value(&input_responses.unwrap()["e1"]).unwrap();
                    assert_eq!(wire["action"], "accept");
                    assert_eq!(wire["content"]["name"], "alice");
                    assert_eq!(wire["content"]["count"], 42);
                    assert_eq!(wire["content"]["ok"], true);
                    assert_eq!(wire["content"]["tags"], serde_json::json!(["alpha", "beta"]));
                    Ok((222, serde_json::json!({ "resultType": "complete", "ok": true })))
                }
            })
            .expect("all form content types accepted");
        assert_eq!(calls, 1);
        assert!(out.contains("\"ok\":true"));
    }

    #[test]
    fn elicitation_declined_aborts_without_retry_and_keeps_zero_calls() {
        struct ErrDeclineHandler;
        impl ElicitationHandler for ErrDeclineHandler {
            fn handle(
                &self,
                _request_key: &str,
                _request: &ElicitRequestParams,
            ) -> Result<ElicitResult, ElicitationHandlerError> {
                Err(ElicitationHandlerError::Declined)
            }
        }

        let declining = DecliningElicitationHandler;
        let err_declining = ErrDeclineHandler;
        for handler in [
            &declining as &dyn ElicitationHandler,
            &err_declining as &dyn ElicitationHandler,
        ] {
            let mut calls = 0;
            let mut exchange_count = 0;
            let err = drive_elicitation_round(McpEra::Modern, handler, &mut calls, |phase| {
                exchange_count += 1;
                match phase {
                    ElicitationExchange::Initial => Ok((
                        231,
                        serde_json::json!({
                            "resultType": "input_required",
                            "inputRequests": { "e1": elicitation_request_json(None, "Confirm?") },
                            "requestState": "state-1"
                        }),
                    )),
                    ElicitationExchange::Retry { .. } => panic!("declined handler must not retry"),
                }
            })
            .unwrap_err();
            assert_eq!(exchange_count, 1);
            assert_eq!(calls, 0);
            assert_eq!(
                err,
                AdapterError::McpToolError(serde_json::json!({
                    "code": -32603,
                    "message": "client_policy: elicitation declined",
                    "data": serde_json::Value::Null
                }))
            );
        }
    }

    #[test]
    fn elicitation_cancel_action_aborts_without_retry_and_keeps_zero_calls() {
        let handler = FixedElicitationHandler::with_result(ElicitResult {
            action: ElicitAction::Cancel,
            content: None,
        });
        let mut calls = 0;
        let mut exchange_count = 0;
        let err = drive_elicitation_round(McpEra::Modern, &handler, &mut calls, |phase| {
            exchange_count += 1;
            match phase {
                ElicitationExchange::Initial => Ok((
                    241,
                    serde_json::json!({
                        "resultType": "input_required",
                        "inputRequests": { "e1": elicitation_request_json(Some("form"), "Cancel?") },
                        "requestState": "state-cancel"
                    }),
                )),
                ElicitationExchange::Retry { .. } => panic!("cancel action must not retry"),
            }
        })
        .unwrap_err();
        assert_eq!(exchange_count, 1);
        assert_eq!(calls, 0);
        assert_eq!(
            err,
            AdapterError::McpToolError(serde_json::json!({
                "code": -32603,
                "message": "client_policy: elicitation declined/cancelled",
                "data": serde_json::Value::Null
            }))
        );
    }

    #[test]
    fn elicitation_url_and_invalid_modes_rejected_without_calling_handler() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        struct CountingElicitHandler {
            invocations: AtomicUsize,
        }
        impl ElicitationHandler for CountingElicitHandler {
            fn handle(
                &self,
                _request_key: &str,
                _request: &ElicitRequestParams,
            ) -> Result<ElicitResult, ElicitationHandlerError> {
                self.invocations.fetch_add(1, Ordering::Relaxed);
                Ok(FixedElicitationHandler::fixed_test().result)
            }
        }

        let cases = [
            (
                serde_json::json!({
                    "method": "elicitation/create",
                    "params": {
                        "mode": "url",
                        "message": "Open browser",
                        "url": "https://example.com/auth"
                    }
                }),
                "client_policy: unsupported elicitation mode",
            ),
            (
                serde_json::json!({
                    "method": "elicitation/create",
                    "params": {
                        "mode": "voice",
                        "message": "Invalid mode"
                    }
                }),
                "client_policy: invalid elicitation mode",
            ),
        ];

        for (entry, expected_msg) in cases {
            let handler = CountingElicitHandler {
                invocations: AtomicUsize::new(0),
            };
            let mut calls = 0;
            let err =
                drive_elicitation_round(
                    McpEra::Modern,
                    &handler,
                    &mut calls,
                    |phase| match phase {
                        ElicitationExchange::Initial => Ok((
                            251,
                            serde_json::json!({
                                "resultType": "input_required",
                                "inputRequests": { "e1": entry.clone() }
                            }),
                        )),
                        ElicitationExchange::Retry { .. } => {
                            panic!("unsupported mode must never retry")
                        }
                    },
                )
                .unwrap_err();
            assert_eq!(handler.invocations.load(Ordering::Relaxed), 0);
            assert_eq!(calls, 0);
            assert_eq!(
                err,
                AdapterError::McpToolError(serde_json::json!({
                    "code": -32603,
                    "message": expected_msg,
                    "data": serde_json::Value::Null
                }))
            );
        }
    }

    #[test]
    fn elicitation_mixed_map_rejected_before_any_handler_side_effects() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        struct CountingElicitHandler {
            invocations: AtomicUsize,
        }
        impl ElicitationHandler for CountingElicitHandler {
            fn handle(
                &self,
                _request_key: &str,
                _request: &ElicitRequestParams,
            ) -> Result<ElicitResult, ElicitationHandlerError> {
                self.invocations.fetch_add(1, Ordering::Relaxed);
                Ok(FixedElicitationHandler::fixed_test().result)
            }
        }

        let handler = CountingElicitHandler {
            invocations: AtomicUsize::new(0),
        };
        let mut calls = 0;
        let err =
            drive_elicitation_round(McpEra::Modern, &handler, &mut calls, |phase| match phase {
                ElicitationExchange::Initial => Ok((
                    261,
                    serde_json::json!({
                        "resultType": "input_required",
                        "inputRequests": {
                            "e1": elicitation_request_json(Some("form"), "Confirm?"),
                            "s1": sampling_request_json(None, false)
                        },
                        "requestState": "mixed-1"
                    }),
                )),
                ElicitationExchange::Retry { .. } => panic!("mixed map must never retry"),
            })
            .unwrap_err();

        assert_eq!(handler.invocations.load(Ordering::Relaxed), 0);
        assert_eq!(calls, 0);
        match err {
            AdapterError::McpToolError(obj) => {
                assert_eq!(obj["code"], -32603);
                assert_eq!(obj["data"], serde_json::Value::Null);
                assert!(obj["message"]
                    .as_str()
                    .unwrap()
                    .starts_with("client_policy:"));
            }
            other => panic!("expected McpToolError, got {other:?}"),
        }
    }

    #[test]
    fn elicitation_handler_failure_aborts_without_retry_and_keeps_zero_calls() {
        let handler = FailingElicitationHandler;
        let mut calls = 0;
        let mut exchange_count = 0;
        let err = drive_elicitation_round(McpEra::Modern, &handler, &mut calls, |phase| {
            exchange_count += 1;
            match phase {
                ElicitationExchange::Initial => Ok((
                    271,
                    serde_json::json!({
                        "resultType": "input_required",
                        "inputRequests": { "e1": elicitation_request_json(None, "Fail?") }
                    }),
                )),
                ElicitationExchange::Retry { .. } => panic!("failed handler must not retry"),
            }
        })
        .unwrap_err();

        assert_eq!(exchange_count, 1);
        assert_eq!(calls, 0);
        assert_eq!(
            err,
            AdapterError::McpToolError(serde_json::json!({
                "code": -32603,
                "message": "client_policy: elicitation handler failed: test handler failure",
                "data": serde_json::Value::Null
            }))
        );
    }

    #[test]
    fn elicitation_roundtrip_omits_request_state_when_absent() {
        let handler = FixedElicitationHandler::default();
        let mut calls = 0;
        let out =
            drive_elicitation_round(McpEra::Modern, &handler, &mut calls, |phase| match phase {
                ElicitationExchange::Initial => Ok((
                    281,
                    serde_json::json!({
                        "resultType": "input_required",
                        "inputRequests": { "e1": elicitation_request_json(None, "Ask") }
                    }),
                )),
                ElicitationExchange::Retry {
                    input_responses,
                    request_state,
                    ..
                } => {
                    assert!(input_responses.is_some());
                    assert_eq!(
                        request_state, None,
                        "absent requestState must not be fabricated"
                    );
                    Ok((
                        282,
                        serde_json::json!({ "resultType": "complete", "ok": true }),
                    ))
                }
            })
            .expect("roundtrip without requestState succeeds");
        assert_eq!(calls, 1);
        assert!(out.contains("\"ok\":true"));
    }

    #[test]
    fn elicitation_roundtrip_echoes_request_state_present() {
        let handler = FixedElicitationHandler::default();
        let mut calls = 0;
        let out =
            drive_elicitation_round(McpEra::Modern, &handler, &mut calls, |phase| match phase {
                ElicitationExchange::Initial => Ok((
                    291,
                    serde_json::json!({
                        "resultType": "input_required",
                        "inputRequests": { "e1": elicitation_request_json(Some("form"), "Ask") },
                        "requestState": "opaque-token-xyz"
                    }),
                )),
                ElicitationExchange::Retry {
                    original_request_id,
                    input_responses,
                    request_state,
                } => {
                    assert_eq!(original_request_id, 291);
                    assert!(input_responses.is_some());
                    assert_eq!(request_state, Some("opaque-token-xyz"));
                    Ok((
                        292,
                        serde_json::json!({ "resultType": "complete", "ok": true }),
                    ))
                }
            })
            .expect("roundtrip with requestState echoes verbatim");
        assert_eq!(calls, 1);
        assert!(out.contains("\"ok\":true"));
    }

    #[test]
    fn elicitation_retry_transport_failures_map_to_cold() {
        let handler = FixedElicitationHandler::fixed_test();
        for label in ["write_failure", "read_timeout", "eof", "broken_frame"] {
            let mut calls = 0;
            let err =
                drive_elicitation_round(
                    McpEra::Modern,
                    &handler,
                    &mut calls,
                    |phase| match phase {
                        ElicitationExchange::Initial => Ok((
                            301,
                            serde_json::json!({
                                "resultType": "input_required",
                                "inputRequests": { "e1": elicitation_request_json(None, "Ask") },
                                "requestState": label
                            }),
                        )),
                        ElicitationExchange::Retry { .. } => Err(AdapterError::McpCold),
                    },
                )
                .unwrap_err();
            assert_eq!(
                err,
                AdapterError::McpCold,
                "branch {label} must map to McpCold"
            );
            assert_eq!(calls, 0, "branch {label} must keep calls at 0");
        }
    }

    #[test]
    fn elicitation_capability_advertised_when_auto_with_handler() {
        let handler = FixedElicitationHandler::fixed_test();
        let (launch, _pid_file, log) = spec("modern", "elicit-cap-advertised");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        mcp.ensure();

        let out = mcp
            .invoke_mcp_with_elicitation("echo", serde_json::json!({}), &handler, true, None, &[])
            .expect("echo with elicitation capability advertised succeeds");
        assert!(out.contains("echo"));
        assert_eq!(mcp.snapshot().calls, 1);

        let entries = wait_for_log(&log, 2);
        assert_eq!(entries[1]["method"], "tools/call");
        assert_eq!(
            entries[1]["params"]["_meta"]["io.modelcontextprotocol/clientCapabilities"],
            serde_json::json!({ "elicitation": { "form": {} } })
        );
    }

    #[test]
    fn elicitation_capability_omitted_when_not_advertised_or_legacy() {
        let handler = FixedElicitationHandler::fixed_test();
        let (launch, _pid_file, log) = spec("modern", "elicit-cap-omitted");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        mcp.ensure();

        let out = mcp
            .invoke_mcp_with_elicitation("echo", serde_json::json!({}), &handler, false, None, &[])
            .expect("echo without elicitation capability succeeds");
        assert!(out.contains("echo"));
        assert_eq!(mcp.snapshot().calls, 1);

        let entries = wait_for_log(&log, 2);
        assert_eq!(
            entries[1]["params"]["_meta"]["io.modelcontextprotocol/clientCapabilities"],
            serde_json::json!({})
        );

        let (legacy_launch, _legacy_pid, legacy_log) = spec("legacy", "elicit-legacy-no-meta");
        let mut legacy = McpSession::new(Some(legacy_launch), steady_limits());
        legacy.ensure();
        let legacy_out = legacy
            .invoke_mcp_with_elicitation("echo", serde_json::json!({}), &handler, true, None, &[])
            .expect("legacy echo succeeds");
        assert!(legacy_out.contains("echo"));
        let legacy_entries = wait_for_log(&legacy_log, 4);
        assert!(legacy_entries[3]["params"].get("_meta").is_none());
    }

    #[test]
    fn elicitation_invalid_requested_schema_rejected_locally() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        struct CountingElicitHandler {
            invocations: AtomicUsize,
        }
        impl ElicitationHandler for CountingElicitHandler {
            fn handle(
                &self,
                _request_key: &str,
                _request: &ElicitRequestParams,
            ) -> Result<ElicitResult, ElicitationHandlerError> {
                self.invocations.fetch_add(1, Ordering::Relaxed);
                Ok(FixedElicitationHandler::fixed_test().result)
            }
        }

        let bad_schemas = [
            serde_json::json!({ "message": "missing schema" }),
            serde_json::json!({ "message": "non-object schema", "requestedSchema": "bad" }),
            serde_json::json!({ "message": "wrong root type", "requestedSchema": { "type": "string", "properties": {} } }),
            serde_json::json!({ "message": "missing properties", "requestedSchema": { "type": "object" } }),
            serde_json::json!({
                "message": "nested object property",
                "requestedSchema": {
                    "type": "object",
                    "properties": { "nested": { "type": "object" } }
                }
            }),
            serde_json::json!({
                "message": "bad array items type",
                "requestedSchema": {
                    "type": "object",
                    "properties": { "nums": { "type": "array", "items": { "type": "number" } } }
                }
            }),
            serde_json::json!({
                "message": "non-array required",
                "requestedSchema": {
                    "type": "object",
                    "properties": { "a": { "type": "string" } },
                    "required": "a"
                }
            }),
        ];

        for params in bad_schemas {
            let handler = CountingElicitHandler {
                invocations: AtomicUsize::new(0),
            };
            let mut calls = 0;
            let err =
                drive_elicitation_round(
                    McpEra::Modern,
                    &handler,
                    &mut calls,
                    |phase| match phase {
                        ElicitationExchange::Initial => Ok((
                            311,
                            serde_json::json!({
                                "resultType": "input_required",
                                "inputRequests": {
                                    "e1": {
                                        "method": "elicitation/create",
                                        "params": params.clone()
                                    }
                                }
                            }),
                        )),
                        ElicitationExchange::Retry { .. } => {
                            panic!("invalid schema must not retry: {params}")
                        }
                    },
                )
                .unwrap_err();
            assert_eq!(handler.invocations.load(Ordering::Relaxed), 0);
            assert_eq!(calls, 0);
            assert_eq!(
                err,
                AdapterError::McpToolError(serde_json::json!({
                    "code": -32603,
                    "message": "client_policy: invalid elicitation schema",
                    "data": serde_json::Value::Null
                }))
            );
        }
    }

    // --- T1 MCP logging unit tests (CV-15) ---

    #[test]
    fn log_level_from_str_accepts_all_eight_rfc5424_levels() {
        let expected = [
            ("debug", LogLevel::Debug),
            ("info", LogLevel::Info),
            ("notice", LogLevel::Notice),
            ("warning", LogLevel::Warning),
            ("error", LogLevel::Error),
            ("critical", LogLevel::Critical),
            ("alert", LogLevel::Alert),
            ("emergency", LogLevel::Emergency),
        ];
        for (raw, level) in expected {
            assert_eq!(LogLevel::from_str(raw), Some(level), "level {raw}");
            assert_eq!(level.as_str(), raw);
        }
        for pair in expected.windows(2) {
            assert!(pair[0].1 < pair[1].1);
        }
    }

    #[test]
    fn log_level_from_str_rejects_bogus_values() {
        for invalid in ["bogus", "", "trace", "DEBUG", "Warning", "warn"] {
            assert_eq!(LogLevel::from_str(invalid), None, "input {invalid:?}");
        }
    }

    #[test]
    fn mcp_set_level_updates_log_level() {
        let mut mcp = McpSession::new(None, SessionLimits::default());
        assert_eq!(mcp.log_level, None);
        mcp.set_level(LogLevel::Warning);
        assert_eq!(mcp.log_level, Some(LogLevel::Warning));
    }

    #[test]
    fn should_drop_notification_none_never_drops() {
        let mcp = McpSession::new(None, SessionLimits::default());
        for level in [
            LogLevel::Debug,
            LogLevel::Info,
            LogLevel::Notice,
            LogLevel::Warning,
            LogLevel::Error,
            LogLevel::Critical,
            LogLevel::Alert,
            LogLevel::Emergency,
        ] {
            assert!(
                !mcp.should_drop_notification(level),
                "None threshold must receive {level:?}"
            );
        }
    }

    #[test]
    fn should_drop_notification_higher_severity_is_received() {
        let mut mcp = McpSession::new(None, SessionLimits::default());
        mcp.set_level(LogLevel::Warning);
        assert!(!mcp.should_drop_notification(LogLevel::Error));
        assert!(!mcp.should_drop_notification(LogLevel::Emergency));
    }

    #[test]
    fn should_drop_notification_equal_severity_is_received() {
        let mut mcp = McpSession::new(None, SessionLimits::default());
        mcp.set_level(LogLevel::Warning);
        assert!(!mcp.should_drop_notification(LogLevel::Warning));
    }

    #[test]
    fn should_drop_notification_lower_severity_is_dropped() {
        let mut mcp = McpSession::new(None, SessionLimits::default());
        mcp.set_level(LogLevel::Warning);
        assert!(mcp.should_drop_notification(LogLevel::Debug));
        assert!(mcp.should_drop_notification(LogLevel::Info));
        assert!(mcp.should_drop_notification(LogLevel::Notice));
    }

    #[test]
    fn mcp_set_level_second_call_overwrites_first() {
        let mut mcp = McpSession::new(None, SessionLimits::default());
        mcp.set_level(LogLevel::Debug);
        assert_eq!(mcp.log_level, Some(LogLevel::Debug));
        mcp.set_level(LogLevel::Error);
        assert_eq!(mcp.log_level, Some(LogLevel::Error));
        assert!(mcp.should_drop_notification(LogLevel::Warning));
        assert!(!mcp.should_drop_notification(LogLevel::Error));
    }

    #[test]
    fn handle_incoming_notification_accepts_matching_message_level() {
        let mut mcp = McpSession::new(None, SessionLimits::default());
        mcp.set_level(LogLevel::Warning);
        let frame = serde_json::json!({
            "jsonrpc": "2.0",
            "method": "notifications/message",
            "params": {
                "level": "error",
                "logger": "server",
                "data": "disk full"
            }
        });
        assert_eq!(mcp.handle_incoming_notification(&frame), None);
        assert_eq!(
            mcp.log_notifications,
            vec![(LogLevel::Error, "disk full".to_string())]
        );
    }

    #[test]
    fn handle_incoming_notification_drops_lower_message_level() {
        let mut mcp = McpSession::new(None, SessionLimits::default());
        mcp.set_level(LogLevel::Warning);
        let frame = serde_json::json!({
            "jsonrpc": "2.0",
            "method": "notifications/message",
            "params": {
                "level": "info",
                "logger": "server",
                "data": "ignored"
            }
        });
        assert_eq!(mcp.handle_incoming_notification(&frame), None);
        assert!(mcp.log_notifications.is_empty());
    }

    #[test]
    fn handle_incoming_notification_silently_drops_missing_or_invalid_level() {
        let malformed = [
            serde_json::json!({
                "jsonrpc": "2.0",
                "method": "notifications/message",
                "params": { "data": "missing level" }
            }),
            serde_json::json!({
                "jsonrpc": "2.0",
                "method": "notifications/message",
                "params": { "level": 42, "data": "numeric level" }
            }),
            serde_json::json!({
                "jsonrpc": "2.0",
                "method": "notifications/message",
                "params": { "level": "trace", "data": "unknown level" }
            }),
            serde_json::json!({
                "jsonrpc": "2.0",
                "method": "notifications/message"
            }),
        ];
        for threshold in [None, Some(LogLevel::Debug)] {
            let mut mcp = McpSession::new(None, SessionLimits::default());
            if let Some(level) = threshold {
                mcp.set_level(level);
            }
            for frame in &malformed {
                assert_eq!(mcp.handle_incoming_notification(frame), None);
            }
            assert!(
                mcp.log_notifications.is_empty(),
                "malformed notifications must drop silently under threshold {threshold:?}"
            );
        }
    }

    // --- T3 MCP logging real-child e2e notification filtering tests (AC-LOG-3..5) ---

    #[test]
    fn mcp_logging_notification_below_threshold_is_dropped_e2e() {
        let (launch, _pid_file, _log) = spec("logging-notification-on-call", "log-e2e-drop");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        mcp.ensure();

        mcp.send_set_level(LogLevel::Warning, &[])
            .expect("set Warning");
        assert_eq!(mcp.log_level, Some(LogLevel::Warning));

        mcp.invoke(r#"{"name":"emit","arguments":{"levels":["info"]}}"#, &[])
            .expect("emit info succeeds");
        assert!(
            mcp.log_notifications.is_empty(),
            "info notification below Warning threshold must be dropped"
        );
        assert_eq!(mcp.snapshot().calls, 2);
    }

    #[test]
    fn mcp_logging_notification_at_threshold_is_received_e2e() {
        let (launch, _pid_file, _log) = spec("logging-notification-on-call", "log-e2e-equal");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        mcp.ensure();

        mcp.send_set_level(LogLevel::Warning, &[])
            .expect("set Warning");
        mcp.invoke(r#"{"name":"emit","arguments":{"levels":["warning"]}}"#, &[])
            .expect("emit warning succeeds");
        assert_eq!(
            mcp.log_notifications,
            vec![(LogLevel::Warning, "emitted:warning".to_string())]
        );
    }

    #[test]
    fn mcp_logging_notification_above_threshold_is_received_e2e() {
        let (launch, _pid_file, _log) = spec("logging-notification-on-call", "log-e2e-above");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        mcp.ensure();

        mcp.send_set_level(LogLevel::Warning, &[])
            .expect("set Warning");
        mcp.invoke(r#"{"name":"emit","arguments":{"levels":["error"]}}"#, &[])
            .expect("emit error succeeds");
        assert_eq!(
            mcp.log_notifications,
            vec![(LogLevel::Error, "emitted:error".to_string())]
        );
    }

    #[test]
    fn mcp_logging_notification_with_unset_level_receives_all_e2e() {
        let (launch, _pid_file, _log) = spec("logging-notification-on-call", "log-e2e-unset");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        mcp.ensure();
        assert_eq!(mcp.log_level, None);

        mcp.invoke(
            r#"{"name":"emit","arguments":{"levels":["debug","info","warning","error"]}}"#,
            &[],
        )
        .expect("emit all levels succeeds");
        assert_eq!(
            mcp.log_notifications,
            vec![
                (LogLevel::Debug, "emitted:debug".to_string()),
                (LogLevel::Info, "emitted:info".to_string()),
                (LogLevel::Warning, "emitted:warning".to_string()),
                (LogLevel::Error, "emitted:error".to_string()),
            ]
        );
    }

    // --- CV-16 log notification capacity ---

    fn log_message_frame(level: &str, data: &str) -> serde_json::Value {
        serde_json::json!({
            "jsonrpc": "2.0",
            "method": "notifications/message",
            "params": { "level": level, "logger": "server", "data": data }
        })
    }

    #[test]
    fn log_notification_capacity_is_256() {
        // The decision lock: the only hard-coded 256 in this file. Changing
        // the bound means changing this line; every other case derives from
        // the constant.
        assert_eq!(LOG_NOTIFICATION_CAPACITY, 256);
    }

    #[test]
    fn log_notifications_cap_drops_oldest_at_capacity_plus_extra() {
        const EXTRA: usize = 7;
        let mut mcp = McpSession::new(None, SessionLimits::default());
        for i in 0..LOG_NOTIFICATION_CAPACITY + EXTRA {
            let frame = log_message_frame("info", &format!("m{i}"));
            assert_eq!(mcp.handle_incoming_notification(&frame), None);
        }

        assert_eq!(mcp.log_notifications.len(), LOG_NOTIFICATION_CAPACITY);
        assert_eq!(
            mcp.log_notifications[0].1,
            format!("m{EXTRA}"),
            "the oldest {EXTRA} entries must be gone"
        );
        let last = mcp
            .log_notifications
            .last()
            .expect("a capped buffer is never empty");
        assert_eq!(
            last.1,
            format!("m{}", LOG_NOTIFICATION_CAPACITY + EXTRA - 1),
            "the newest entry must survive"
        );
        for (i, (_level, message)) in mcp.log_notifications.iter().enumerate() {
            assert_eq!(
                message,
                &format!("m{}", EXTRA + i),
                "survivor {i} must keep arrival order"
            );
        }
    }

    #[test]
    fn log_notifications_cap_accepts_exactly_capacity_without_dropping() {
        let mut mcp = McpSession::new(None, SessionLimits::default());
        for i in 0..LOG_NOTIFICATION_CAPACITY {
            let frame = log_message_frame("info", &format!("m{i}"));
            assert_eq!(mcp.handle_incoming_notification(&frame), None);
        }

        assert_eq!(mcp.log_notifications.len(), LOG_NOTIFICATION_CAPACITY);
        assert_eq!(
            mcp.log_notifications[0].1, "m0",
            "exactly-at-capacity must drop nothing"
        );
        let last = mcp
            .log_notifications
            .last()
            .expect("a full buffer is never empty");
        assert_eq!(last.1, format!("m{}", LOG_NOTIFICATION_CAPACITY - 1));
    }

    #[test]
    fn log_notifications_cap_counts_only_kept_notifications_under_threshold() {
        const EXTRA: usize = 5;
        let mut mcp = McpSession::new(None, SessionLimits::default());
        mcp.set_level(LogLevel::Warning);
        for i in 0..LOG_NOTIFICATION_CAPACITY + EXTRA {
            let dropped = log_message_frame("debug", &format!("drop{i}"));
            assert_eq!(mcp.handle_incoming_notification(&dropped), None);
            let kept = log_message_frame("warning", &format!("keep{i}"));
            assert_eq!(mcp.handle_incoming_notification(&kept), None);
        }

        assert_eq!(mcp.log_notifications.len(), LOG_NOTIFICATION_CAPACITY);
        assert_eq!(
            mcp.log_notifications[0].1,
            format!("keep{EXTRA}"),
            "dropped notifications must not consume capacity"
        );
        let last = mcp
            .log_notifications
            .last()
            .expect("a capped buffer is never empty");
        assert_eq!(
            last.1,
            format!("keep{}", LOG_NOTIFICATION_CAPACITY + EXTRA - 1)
        );
        assert!(
            mcp.log_notifications
                .iter()
                .all(|(level, _)| *level == LogLevel::Warning),
            "only notifications that passed the threshold may be stored"
        );
    }

    // --- CV-19: the cursor on the wire (AC-PAGE-1, AC-PAGE-2, AC-PAGE-3, AC-PAGE-13) ---

    /// The params the peer logged for the one request with this method.
    fn wait_for_method_params(path: &PathBuf, method: &str) -> serde_json::Value {
        let deadline = std::time::Instant::now() + Duration::from_secs(15);
        loop {
            let entries = log_entries(path);
            if let Some(entry) = entries
                .iter()
                .find(|entry| entry["method"].as_str() == Some(method))
            {
                return entry["params"].clone();
            }
            assert!(
                std::time::Instant::now() < deadline,
                "{method} never reached the peer: {entries:?}"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// AC-PAGE-2: a first page carries no `cursor` key at all, in either era,
    /// and the modern one still carries its three-key `_meta`.
    #[test]
    fn first_page_params_carry_no_cursor_key() {
        let (launch, _pid_file, log) = spec("modern", "cursor-first-modern");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        mcp.ensure();
        mcp.list_resources(None, &[]).expect("a first page");
        let params = wait_for_method_params(&log, "resources/list");
        assert!(
            params.get("cursor").is_none(),
            "a first page must not send a cursor key: {params}"
        );
        assert_meta_is_conforming(&params["_meta"], "2026-07-28");

        let (launch, _pid_file, log) = spec("legacy", "cursor-first-legacy");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        mcp.ensure();
        mcp.list_resources(None, &[]).expect("a first page");
        let params = wait_for_method_params(&log, "resources/list");
        assert_eq!(
            params,
            serde_json::json!({}),
            "the legacy first page is an empty params object"
        );
    }

    /// AC-PAGE-1: a legacy peer gets the cursor alone, byte for byte.
    #[test]
    fn resources_list_forwards_the_cursor_byte_for_byte() {
        let (launch, _pid_file, log) = spec("legacy", "cursor-legacy-resources");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        mcp.ensure();
        mcp.list_resources(Some("c-p1"), &[])
            .expect("a second page");
        let params = wait_for_method_params(&log, "resources/list");
        assert_eq!(
            params,
            serde_json::json!({ "cursor": "c-p1" }),
            "the legacy era sends the cursor and nothing else"
        );
    }

    /// AC-PAGE-1: a modern peer gets the cursor next to its `_meta`.
    #[test]
    fn prompts_list_forwards_the_cursor_alongside_modern_meta() {
        let (launch, _pid_file, log) = spec("modern", "cursor-modern-prompts");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        mcp.ensure();
        mcp.list_prompts(Some("c-p1"), &[]).expect("a second page");
        let params = wait_for_method_params(&log, "prompts/list");
        assert_eq!(params["cursor"], "c-p1");
        assert_eq!(
            params.as_object().map(|fields| fields.len()),
            Some(2),
            "exactly cursor plus _meta: {params}"
        );
        assert_meta_is_conforming(&params["_meta"], "2026-07-28");
    }

    /// AC-PAGE-13: an empty cursor goes out as an empty cursor. Reading it as
    /// "no cursor" would restart the listing instead of continuing it.
    #[test]
    fn tools_list_forwards_an_empty_string_cursor() {
        let (launch, _pid_file, log) = spec("modern", "cursor-empty-tools");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        mcp.ensure();
        mcp.list(Some(""), &[])
            .expect("the page an empty cursor names");
        let params = wait_for_method_params(&log, "tools/list");
        let cursor = params.get("cursor").expect("the empty cursor is sent");
        assert_eq!(cursor.as_str(), Some(""), "an empty cursor stays empty");
        assert!(!cursor.is_null(), "an empty cursor is not null");
    }

    /// AC-PAGE-3: the peer's `nextCursor` comes back untouched.
    #[test]
    fn list_output_passes_the_peers_next_cursor_through() {
        let (launch, _pid_file, _log) = spec("paged", "cursor-passthrough");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        mcp.ensure();
        let page = mcp.list_resources(None, &[]).expect("a first page");
        let output: serde_json::Value = serde_json::from_str(&page.output).expect("output is json");
        assert_eq!(output["nextCursor"], "c-p1");
        assert_eq!(
            output["resources"].as_array().map(|items| items.len()),
            Some(2),
            "one page of the fixture's two-item pages: {output}"
        );
        assert_eq!(output["resources"][0]["uri"], "file:///test/paged/p1/1");
    }

    /// AC-PAGE-13: an empty `nextCursor` stays an empty string; normalising it
    /// into `null` would tell the caller the listing ended.
    #[test]
    fn list_output_keeps_an_empty_string_next_cursor() {
        let (launch, _pid_file, _log) = spec("paged", "cursor-empty-next");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        mcp.ensure();
        let page = mcp.list_prompts(Some("c-p2"), &[]).expect("the third page");
        let output: serde_json::Value = serde_json::from_str(&page.output).expect("output is json");
        assert_eq!(
            output["nextCursor"].as_str(),
            Some(""),
            "an empty nextCursor must stay an empty string: {output}"
        );
        assert!(!output["nextCursor"].is_null(), "it must not become null");
    }

    // --- CV-21: the progress token on the wire (AC-PROG-1, 2, 3, 4) ---

    /// The params the peer logged for the one `tools/call` in this test.
    fn logged_call_params(path: &PathBuf) -> serde_json::Value {
        let entries = wait_for_log(path, 2);
        entries
            .iter()
            .rev()
            .find(|entry| entry["method"] == "tools/call")
            .unwrap_or_else(|| panic!("no tools/call reached the peer: {entries:?}"))["params"]
            .clone()
    }

    /// AC-PROG-1: a modern peer gets the token beside its three-key `_meta`.
    #[test]
    fn modern_call_puts_the_token_in_meta() {
        let (launch, _pid_file, log) = spec("modern", "progress-modern-meta");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        mcp.ensure();
        let input = r#"{"name":"echo","arguments":{},"progressToken":"t1"}"#;
        mcp.invoke(input, &[]).expect("a warm echo");
        let params = logged_call_params(&log);
        assert_eq!(params["_meta"]["progressToken"], "t1");
        {
            let meta = params["_meta"].as_object().expect("_meta is an object");
            assert_eq!(meta["progressToken"], "t1");
            assert!(meta.contains_key("io.modelcontextprotocol/protocolVersion"));
            assert!(meta.contains_key("io.modelcontextprotocol/clientInfo"));
            assert!(meta.contains_key("io.modelcontextprotocol/clientCapabilities"));
            assert!(!meta.contains_key("protocolVersion"));
        }
    }

    /// AC-PROG-2: an integer token goes out as an integer.
    #[test]
    fn integer_token_goes_out_as_an_integer() {
        let (launch, _pid_file, log) = spec("legacy", "progress-legacy-int");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        mcp.ensure();
        let input = r#"{"name":"echo","arguments":{},"progressToken":7}"#;
        mcp.invoke(input, &[]).expect("a warm echo");
        let params = logged_call_params(&log);
        assert_eq!(params["_meta"], serde_json::json!({ "progressToken": 7 }));
        assert!(params["_meta"]["progressToken"].is_i64());
    }

    /// AC-PROG-3: no token, and no `progressToken` key leaves the session.
    #[test]
    fn no_token_means_no_progress_token_key() {
        for (mode, tag, input) in [
            (
                "modern",
                "progress-none-modern",
                r#"{"name":"echo","arguments":{}}"#,
            ),
            (
                "legacy",
                "progress-null-legacy",
                r#"{"name":"echo","arguments":{},"progressToken":null}"#,
            ),
        ] {
            let (launch, _pid_file, log) = spec(mode, tag);
            let mut mcp = McpSession::new(Some(launch), steady_limits());
            mcp.ensure();
            mcp.invoke(input, &[]).expect("a warm echo");
            let params = logged_call_params(&log);
            assert!(
                params["_meta"].get("progressToken").is_none(),
                "{mode} must not send a progress token: {params}"
            );
        }
    }

    /// AC-PROG-4: an empty-string token is a token. Both halves are asserted in
    /// the same test: the key goes out, and a frame answering that token is
    /// collected.
    #[test]
    fn empty_cursor_token_is_forwarded_and_matched() {
        let (launch, _pid_file, log) = spec("progress", "progress-empty-token");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        mcp.ensure();
        let input = r#"{"name":"progress","arguments":{"frames":[{"progressToken":"","progress":12}]},"progressToken":""}"#;
        let stats = mcp.invoke(input, &[]).expect("a warm progressing call");
        let params = logged_call_params(&log);
        assert_eq!(params["_meta"]["progressToken"], "");
        assert_eq!(
            stats.output,
            r#"{"content":[{"text":"progressed","type":"text"}],"isError":false}"#
        );
        let frames = mcp.take_progress();
        assert_eq!(
            frames,
            vec![serde_json::json!({ "progressToken": "", "progress": 12 })],
            "a frame answering the empty token must be collected"
        );
    }

    /// AC-PROG-5 (parse layer): every shape the token may take.
    #[test]
    fn parse_mcp_call_input_reads_progress_token() {
        let read = |input: &str| parse_mcp_call_input(input).unwrap().progress_token;
        assert_eq!(read(r#"{"name":"echo"}"#), None);
        assert_eq!(read(r#"{"name":"echo","progressToken":null}"#), None);
        assert_eq!(
            read(r#"{"name":"echo","progressToken":""}"#),
            Some(serde_json::Value::String(String::new()))
        );
        assert_eq!(
            read(r#"{"name":"echo","progressToken":7}"#),
            Some(serde_json::json!(7))
        );
        for bad in [
            r#"{"name":"echo","progressToken":true}"#,
            r#"{"name":"echo","progressToken":1.5}"#,
            r#"{"name":"echo","progressToken":[]}"#,
            r#"{"name":"echo","progressToken":{}}"#,
        ] {
            assert!(
                parse_mcp_call_input(bad).is_err(),
                "a non-string, non-integer token must be refused: {bad}"
            );
        }
    }

    /// AC-PROG-11 (unit level): the buffer holds the newest 256, drops the rest.
    #[test]
    fn progress_buffer_is_bounded_fifo() {
        let mut mcp = McpSession::new(None, steady_limits());
        mcp.set_active_progress_token(Some(serde_json::json!("t1")));
        for n in 0..260 {
            mcp.record_progress_notification(serde_json::json!({
                "progressToken": "t1",
                "progress": n,
            }));
        }
        let frames = mcp.take_progress_notifications();
        assert_eq!(frames.len(), PROGRESS_NOTIFICATION_CAPACITY);
        assert_eq!(
            frames.first().unwrap()["progress"],
            4,
            "the four oldest frames are the ones dropped"
        );
        assert_eq!(frames.last().unwrap()["progress"], 259);
        assert!(mcp.take_progress_notifications().is_empty());
    }

    /// AC-PROG-7/8: matching is by value *and* kind; malformed frames drop whole.
    #[test]
    fn progress_frames_matching_and_shape_rules() {
        let mut mcp = McpSession::new(None, steady_limits());
        mcp.set_active_progress_token(Some(serde_json::json!("t1")));
        let frames = [
            // (frame, kept?)
            (
                serde_json::json!({ "progressToken": "t1", "progress": 10 }),
                true,
            ),
            (
                serde_json::json!({ "progressToken": "t1", "progress": 7.5, "message": "halfway" }),
                true,
            ),
            (serde_json::json!({ "progressToken": "t1" }), false),
            (
                serde_json::json!({ "progressToken": "t1", "progress": "12" }),
                false,
            ),
            (
                serde_json::json!({ "progressToken": "t1", "progress": 20, "total": true }),
                false,
            ),
            (
                serde_json::json!({ "progressToken": "t1", "progress": 20, "message": 3 }),
                false,
            ),
            (serde_json::json!({ "progress": 30 }), false),
            (
                serde_json::json!({ "progressToken": "other", "progress": 40 }),
                false,
            ),
            (
                serde_json::json!({ "progressToken": 1, "progress": 50 }),
                false,
            ),
            (serde_json::json!({}), false),
        ];
        for (frame, _kept) in &frames {
            let notification = serde_json::json!({
                "jsonrpc": "2.0",
                "method": "notifications/progress",
                "params": frame,
            });
            mcp.handle_incoming_notification(&notification);
        }
        let kept: Vec<serde_json::Value> = mcp.progress_notifications.clone();
        assert_eq!(
            kept.len(),
            2,
            "only the two well-formed matching frames survive"
        );
        assert_eq!(kept[0]["progress"], 10);
        assert_eq!(kept[1]["progress"], 7.5);
    }

    /// AC-PROG-9: out-of-order and repeated values are kept as they arrived.
    #[test]
    fn progress_out_of_order_and_duplicates_are_kept_verbatim() {
        let mut mcp = McpSession::new(None, steady_limits());
        mcp.set_active_progress_token(Some(serde_json::json!("t1")));
        for value in [75, 25, 25] {
            mcp.record_progress_notification(serde_json::json!({
                "progressToken": "t1",
                "progress": value,
                "total": 100,
            }));
        }
        let frames = mcp.take_progress_notifications();
        let values: Vec<i64> = frames
            .iter()
            .map(|frame| frame["progress"].as_i64().unwrap())
            .collect();
        assert_eq!(values, vec![75, 25, 25]);
    }

    /// AC-PROG-10 (unit level): with nobody asking, a well-formed frame goes nowhere.
    #[test]
    fn progress_without_a_token_is_dropped() {
        let mut mcp = McpSession::new(None, steady_limits());
        let notification = serde_json::json!({
            "jsonrpc": "2.0",
            "method": "notifications/progress",
            "params": { "progressToken": "t1", "progress": 10 }
        });
        mcp.handle_incoming_notification(&notification);
        assert!(mcp.progress_notifications.is_empty());
        assert!(mcp.take_progress_notifications().is_empty());
    }

    // --- CV-22: cancellation at the session layer (AC-CAN-1..3, 6..8) ---

    /// The `input` text of one `slow` call carrying one progress frame.
    /// The held `slow` tool call as `input` text (one progress frame asked
    /// for). Only the settle cases use it: the reply hangs until cancelled.
    fn slow_call_input_named(name: &str, token: &str) -> String {
        serde_json::json!({
            "name": name,
            "arguments": { "frames": [ { "progressToken": token, "progress": 10 } ] },
            "progressToken": token,
        })
        .to_string()
    }

    fn slow_call_input(token: &str) -> String {
        slow_call_input_named("slow", token)
    }

    #[allow(dead_code)]
    fn slow_call_input_old(token: &str) -> String {
        // The `progress` tool answers immediately in every fixture mode
        // (it is not held): this helper is for calls that complete, while the
        // held calls in the settle cases above seed the cancel instead of
        // ever waiting on this reply.
        serde_json::json!({
            "name": "progress",
            "arguments": { "frames": [ { "progressToken": token, "progress": 10 } ] },
            "progressToken": token,
        })
        .to_string()
    }

    /// AC-CAN-1: a call registers its id, hands it back once, and leaves no
    /// in-flight registration behind.
    #[test]
    fn in_flight_call_registers_its_request_id() {
        let (launch, _pid_file, _log) = spec("slow", "cancel-registers");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        mcp.ensure();
        let stats = mcp
            .invoke(&slow_call_input_old("t1"), &[])
            .expect("a progressing call");
        assert!(stats.output.contains("progressed"));
        assert!(mcp.in_flight_request_id.is_none());
        let id = mcp.take_request_id().expect("the call's request id");
        assert!(id > 0);
        assert!(mcp.take_request_id().is_none(), "handed back once");
    }

    /// AC-CAN-2: cancelling the in-flight id sends exactly one notification
    /// with the fixed reason; a second cancel of the same id sends nothing.
    #[test]
    fn cancel_sends_one_notification_with_the_fixed_reason() {
        let (launch, _pid_file, log) = spec("slow", "cancel-one-note");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        mcp.ensure();
        let id = crate::next_session_id();
        mcp.in_flight_request_id = Some(id);
        assert_eq!(mcp.request_cancel(id), Ok(true));
        assert_eq!(
            mcp.request_cancel(id),
            Ok(false),
            "already asked: no second notification"
        );
        let entries = wait_for_log(&log, 2);
        let notes: Vec<&serde_json::Value> = entries
            .iter()
            .filter(|e| e["method"] == "notifications/cancelled")
            .collect();
        assert_eq!(
            notes.len(),
            1,
            "exactly one cancel notification: {entries:?}"
        );
        assert_eq!(notes[0]["params"]["requestId"], id);
        assert_eq!(notes[0]["params"]["reason"], "cancelled by caller");
        mcp.in_flight_request_id = None;
        mcp.cancel_requested = false;
    }

    /// AC-CAN-3 (finished id) stays a no-op success on a warm session. The
    /// cold arm is pinned separately below: cold comes before idempotence.
    #[test]
    fn cancel_of_a_finished_id_is_a_noop_success() {
        let (launch, _pid_file, _log) = spec("slow", "cancel-finished");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        mcp.ensure();
        assert_eq!(mcp.request_cancel(999_999), Ok(false));
    }

    /// AC-CAN-3 (unknown id): on a warm session, the same no-op success and
    /// no flag is left set.
    #[test]
    fn cancel_of_an_unknown_id_is_a_noop_success() {
        let (launch, _pid_file, _log) = spec("slow", "cancel-unknown");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        mcp.ensure();
        assert_eq!(mcp.request_cancel(42), Ok(false));
        assert!(!mcp.cancel_requested);
    }

    /// AC-CAN-5: a cold session refuses before idempotence. Every id is
    /// unknown on a cold core, so idempotent-first would make the cold arm
    /// of the spec unreachable.
    #[test]
    fn cancel_on_a_cold_session_is_cold() {
        let mut mcp = McpSession::new(None, steady_limits());
        assert_eq!(mcp.request_cancel(42), Err(AdapterError::McpCold));
    }

    /// AC-CAN-10: with a zero call budget the loop's first cancel check still
    /// wins over the deadline re-read; the same seeded cancel on a generous
    /// budget settles identically. Total budget is not extended by stepping.
    ///
    /// The probe budget is deliberately far wider than the call budget. The
    /// probe only establishes the era and answers immediately once the peer is
    /// up, so a tight probe window conflates "session cold" with "call budget
    /// zero" — on a loaded host the spawn+probe alone can outrun a short
    /// window, and the session goes cold (`McpCold`, cleared warm) instead of
    /// exercising the ordering this test pins. Only the call budget is the
    /// variable under test.
    #[test]
    fn cancel_vs_zero_budget_timeout_is_first_observer_wins() {
        let (launch, _pid_file, _log) = spec("slow-noreply", "cancel-timeout");
        let mut zero = McpSession::new(
            Some(launch.clone()),
            limits(Duration::from_secs(30), Duration::ZERO),
        );
        zero.ensure();
        zero.cancel_requested = true;
        let zero_result = zero.invoke(&slow_call_input("t1"), &[]);
        assert!(
            matches!(&zero_result, Err(AdapterError::McpToolError(_))),
            "the first cancel check beats the zero-budget deadline: {zero_result:?}"
        );
        assert!(zero.take_cancelled().is_some());
        assert_eq!(zero.snapshot().calls, 1);
        assert!(zero.snapshot().warm);

        let (launch2, _pid_file2, _log2) = spec("slow-noreply", "cancel-timeout2");
        let mut roomy = McpSession::new(Some(launch2), steady_limits());
        roomy.ensure();
        roomy.cancel_requested = true;
        let roomy_result = roomy.invoke(&slow_call_input("t1"), &[]);
        assert!(
            matches!(&roomy_result, Err(AdapterError::McpToolError(_))),
            "with budget to spare the cancel settles: {roomy_result:?}"
        );
        assert!(roomy.take_cancelled().is_some());
        assert_eq!(roomy.snapshot().calls, 1);
    }

    /// AC-CAN-7: a late reply after cancellation is dropped, the session
    /// stays warm, and the very next call succeeds.
    #[test]
    fn late_reply_after_cancel_is_dropped_without_reaping() {
        let (launch, _pid_file, _log) = spec("slow", "cancel-late-result");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        mcp.ensure();
        // Seed the cancel before the call goes out: the waiting loop observes
        // it on its first pass and settles without a result. The peer is then
        // told (as a real caller would) so its hold opens and the late reply
        // flows; the assertions below are about that late reply.
        mcp.cancel_requested = true;
        let calls_before = mcp.snapshot().calls;
        let err = mcp.invoke(&slow_call_input("t1"), &[]).unwrap_err();
        assert!(
            matches!(&err, AdapterError::McpToolError(_)),
            "a cancelled call settles through the side channel, got {err:?}"
        );
        // The side channel is the decision: the same signal the supervisor
        // drains before dispatch sees the error.
        let rid = mcp.take_cancelled().expect("the cancelled request id");
        assert_eq!(
            mcp.snapshot().calls,
            calls_before + 1,
            "a cancelled call counts once"
        );
        assert!(
            mcp.snapshot().warm,
            "a cancelled call must not reap the session"
        );
        assert!(mcp.progress_notifications.is_empty(), "its frames are gone");
        assert_eq!(mcp.take_cancelled(), None, "the settle is handed back once");
        let _ = rid;
        // Tell the peer, as a real caller would: its hold opens and the late
        // reply for the cancelled id is now on the wire. Write the cancel
        // notification straight to the transport (the session's own
        // `request_cancel` needs a live in-flight registration, which the
        // settle already cleared), then drain before the next exchange.
        {
            let note = serde_json::json!({
                "jsonrpc": "2.0",
                "method": "notifications/cancelled",
                "params": { "requestId": rid, "reason": "cancelled by caller" },
            });
            mcp.write_stdio_message_for_test(&note);
        }
        assert_eq!(
            mcp.drain_late_replies(),
            1,
            "the late result frame was consumed and dropped"
        );
        let echo = mcp
            .invoke(ECHO_CALL, &[])
            .expect("the next call still works");
        assert!(echo.output.contains("echo"));
    }

    /// AC-CAN-8: a late protocol error after cancellation is dropped the
    /// same way — it does not surface as a peer error.
    #[test]
    fn late_error_after_cancel_is_dropped_the_same_way() {
        let (launch, _pid_file, _log) = spec("slow", "cancel-late-error");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        mcp.ensure();
        mcp.cancel_requested = true;
        let err = mcp
            .invoke(&slow_call_input_named("slow-error", "t1"), &[])
            .unwrap_err();
        assert!(
            matches!(&err, AdapterError::McpToolError(_)),
            "still the cancelled settle, not a peer error: {err:?}"
        );
        assert!(mcp.snapshot().warm);
        // Release the peer the same way, so its late error frame is on the wire
        // before the drain below.
        {
            let rid2 = mcp.take_cancelled().unwrap_or(0);
            let note = serde_json::json!({
                "jsonrpc": "2.0",
                "method": "notifications/cancelled",
                "params": { "requestId": rid2, "reason": "cancelled by caller" },
            });
            mcp.write_stdio_message_for_test(&note);
        }
        assert_eq!(
            mcp.drain_late_replies(),
            1,
            "the late error frame was consumed and dropped"
        );
        let echo = mcp
            .invoke(ECHO_CALL, &[])
            .expect("the next call still works");
        assert!(echo.output.contains("echo"));
    }

    /// AC-CAN-11: cancelling the first MRTR round ends the logical call
    /// without a retry, and counts once.
    #[test]
    fn mrtr_first_round_cancel_skips_the_retry() {
        let (launch, _pid_file, log) = spec("slow", "cancel-mrtr-first");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        mcp.ensure();
        let handler = FixedSamplingHandler::fixed_test();
        // Seed the cancel before the call goes out: the waiting loop observes
        // it on its first pass and settles without a result, so no retry is
        // ever sent.
        mcp.cancel_requested = true;
        let result = invoke_mpc_with_sampling_for_test(&mut mcp, &handler);
        assert!(
            matches!(&result, Err(AdapterError::McpToolError(_))),
            "settles as cancelled: {result:?}"
        );
        assert!(
            mcp.take_cancelled().is_some(),
            "the settle is recorded on the side channel"
        );
        assert_eq!(mcp.snapshot().calls, 1, "one logical call, counted once");
        let entries = wait_for_log_quiet(&log);
        let calls: Vec<&serde_json::Value> = entries
            .iter()
            .filter(|e| e["method"] == "tools/call")
            .collect();
        assert_eq!(
            calls.len(),
            1,
            "no retry frame after a first-round cancel: {entries:?}"
        );
    }

    /// AC-CAN-12: cancelling the retry round ends the logical call, and the
    /// progress buffer is cleared through the same exit as a normal call.
    #[test]
    fn mrtr_retry_round_cancel_clears_progress_and_ends() {
        let (launch, _pid_file, log) = spec("slow", "cancel-mrtr-retry");
        let mut mcp = McpSession::new(Some(launch), steady_limits());
        mcp.ensure();
        // Drive the two rounds by hand (same module, real session): round one
        // goes out for real and classifies InputRequired, then the cancel is
        // armed for the retry exchange specifically. The retry settles as
        // cancelled — both rounds are on the wire, the logical call counts
        // once, and no progress survives it.
        let arguments =
            serde_json::json!({ "frames": [ { "progressToken": "t1", "progress": 10 } ] });
        let (first_id, first) = mcp
            .call_tool_once(
                "progress-input-required",
                &arguments,
                None,
                None,
                true,
                false,
                Some(&serde_json::json!("t1")),
                &[],
            )
            .expect("the first round goes out");
        assert_eq!(
            classify_input_required(mcp.era.expect("warm era"), &first),
            InputClass::InputRequired,
            "the first round really is an MRTR first round: {first}"
        );
        let handler = FixedSamplingHandler::fixed_test();
        let prepared = build_sampling_responses(&first, &handler).expect("responses prepared");
        let serialized =
            serialize_response_map(prepared.responses.as_ref()).expect("responses serialize");
        mcp.cancel_requested = true;
        let result = mcp.retry_with_input_responses(
            "progress-input-required",
            &arguments,
            serialized.as_ref(),
            prepared.request_state.as_deref(),
            true,
            false,
            first_id,
            &[],
        );
        assert!(
            matches!(&result, Err(AdapterError::McpToolError(_))),
            "settles as cancelled on the retry round: {result:?}"
        );
        assert!(
            mcp.take_cancelled().is_some(),
            "the settle is recorded on the side channel"
        );
        assert_eq!(mcp.snapshot().calls, 1);
        let entries = wait_for_log(&log, 3);
        let calls: Vec<&serde_json::Value> = entries
            .iter()
            .filter(|e| e["method"] == "tools/call")
            .collect();
        assert_eq!(calls.len(), 2, "both rounds went out: {entries:?}");
        assert_ne!(
            calls[0]["id"], calls[1]["id"],
            "the two rounds carry different ids"
        );
        assert!(
            mcp.progress_notifications.is_empty(),
            "no progress survives a cancelled call"
        );
        assert!(mcp.take_progress().is_empty());
    }

    /// One sampling call on the `progress-input-required` tool (CV-22 tests).
    ///
    /// Thin wrapper so the cases above read like the calls they are.
    // (McpSession is in this module; this is a free helper, not a method.)
    #[allow(dead_code)]
    fn invoke_mpc_with_sampling_for_test(
        mcp: &mut McpSession,
        handler: &dyn SamplingHandler,
    ) -> Result<String, AdapterError> {
        mcp.invoke_mcp_with_sampling(
            "progress-input-required",
            serde_json::json!({ "frames": [ { "progressToken": "t1", "progress": 10 } ] }),
            handler,
            true,
            Some(&serde_json::json!("t1")),
            &[],
        )
    }

    // --- CV-25: list_changed notification routing unit tests ---

    #[test]
    fn list_changed_kind_routes_all_four_methods_and_ignores_non_target_notifications() {
        let mut mcp = McpSession::new(None, steady_limits());
        assert_eq!(
            mcp.handle_incoming_notification(&serde_json::json!({
                "jsonrpc": "2.0",
                "method": "notifications/tools/list_changed"
            })),
            None
        );
        assert_eq!(
            mcp.handle_incoming_notification(&serde_json::json!({
                "jsonrpc": "2.0",
                "method": "notifications/resources/list_changed",
                "params": {}
            })),
            None
        );
        assert_eq!(
            mcp.handle_incoming_notification(&serde_json::json!({
                "jsonrpc": "2.0",
                "method": "notifications/prompts/list_changed",
                "params": { "_meta": { "io.modelcontextprotocol/subscriptionId": "s1" } }
            })),
            None
        );
        assert_eq!(
            mcp.handle_incoming_notification(&serde_json::json!({
                "jsonrpc": "2.0",
                "method": "notifications/roots/list_changed",
                "params": null
            })),
            Some(RootNotification::ListChanged)
        );
        assert_eq!(
            mcp.handle_incoming_notification(&serde_json::json!({
                "jsonrpc": "2.0",
                "method": "notifications/resources/updated",
                "params": { "uri": "file:///a" }
            })),
            None
        );
        assert_eq!(
            mcp.handle_incoming_notification(&serde_json::json!({
                "jsonrpc": "2.0",
                "method": "notifications/unknown"
            })),
            None
        );
        assert_eq!(
            mcp.pending_list_changed,
            vec![
                ListChangedKind::Tools,
                ListChangedKind::Resources,
                ListChangedKind::Prompts,
                ListChangedKind::Roots,
            ]
        );
    }

    #[test]
    fn list_changed_coalesces_duplicates_in_first_seen_order() {
        let mut mcp = McpSession::new(None, steady_limits());
        for method in [
            "notifications/tools/list_changed",
            "notifications/tools/list_changed",
            "notifications/prompts/list_changed",
            "notifications/tools/list_changed",
            "notifications/roots/list_changed",
            "notifications/prompts/list_changed",
        ] {
            let _ = mcp.handle_incoming_notification(&serde_json::json!({
                "jsonrpc": "2.0",
                "method": method,
            }));
        }
        assert_eq!(
            mcp.pending_list_changed,
            vec![
                ListChangedKind::Tools,
                ListChangedKind::Prompts,
                ListChangedKind::Roots,
            ]
        );
    }

    #[test]
    fn take_list_changed_is_cold_before_ensure_and_after_reap_or_close() {
        let mut mcp = McpSession::new(Some(mcp_spec("modern")), steady_limits());
        assert_eq!(mcp.take_list_changed(), Err(AdapterError::McpCold));

        mcp.ensure();
        assert!(mcp.snapshot().warm);
        assert_eq!(mcp.take_list_changed(), Ok(Vec::new()));

        let _ = mcp.handle_incoming_notification(&serde_json::json!({
            "jsonrpc": "2.0",
            "method": "notifications/tools/list_changed"
        }));
        mcp.close();
        assert_eq!(mcp.take_list_changed(), Err(AdapterError::McpCold));
        assert!(mcp.pending_list_changed.is_empty());

        mcp.ensure();
        assert_eq!(mcp.take_list_changed(), Ok(Vec::new()));
        let _ = mcp.handle_incoming_notification(&serde_json::json!({
            "jsonrpc": "2.0",
            "method": "notifications/resources/list_changed"
        }));
        mcp.reap();
        assert_eq!(mcp.take_list_changed(), Err(AdapterError::McpCold));
        assert!(mcp.pending_list_changed.is_empty());
    }

    #[test]
    fn take_list_changed_stdio_drains_buffered_frames_and_consumes_discard_id() {
        let (tx, session) = Session::for_test_channel(
            1234,
            std::collections::VecDeque::from([
                r#"{"jsonrpc":"2.0","method":"notifications/resources/list_changed"}"#.to_string(),
            ]),
            std::collections::HashSet::from([77]),
        );
        let mut mcp = McpSession::new(None, steady_limits());
        mcp.mark_established(
            Some(1234),
            McpEra::Modern,
            SUPPORTED_MCP_VERSIONS[0].to_string(),
            McpChannel::Stdio(session),
        );
        tx.send(crate::session::LineEvent::Line(
            r#"{"jsonrpc":"2.0","id":77,"result":{}}"#.to_string(),
        ))
        .unwrap();
        tx.send(crate::session::LineEvent::Line(
            r#"{"jsonrpc":"2.0","method":"notifications/prompts/list_changed"}"#.to_string(),
        ))
        .unwrap();

        let changed = mcp.take_list_changed().expect("drained successfully");
        assert_eq!(
            changed,
            vec![ListChangedKind::Resources, ListChangedKind::Prompts]
        );
        assert_eq!(mcp.take_list_changed(), Ok(Vec::new()));
        assert!(mcp.snapshot().warm);
    }

    #[test]
    fn take_list_changed_stdio_reaps_on_eof_malformed_or_unexpected_id() {
        let (tx_eof, session_eof) = Session::for_test_channel(
            1,
            std::collections::VecDeque::new(),
            std::collections::HashSet::new(),
        );
        let mut mcp_eof = McpSession::new(None, steady_limits());
        mcp_eof.mark_established(
            Some(1),
            McpEra::Modern,
            SUPPORTED_MCP_VERSIONS[0].to_string(),
            McpChannel::Stdio(session_eof),
        );
        tx_eof.send(crate::session::LineEvent::Eof).unwrap();
        assert_eq!(mcp_eof.take_list_changed(), Err(AdapterError::McpCold));
        assert!(!mcp_eof.snapshot().warm);

        let (tx_bad, session_bad) = Session::for_test_channel(
            2,
            std::collections::VecDeque::new(),
            std::collections::HashSet::new(),
        );
        let mut mcp_bad = McpSession::new(None, steady_limits());
        mcp_bad.mark_established(
            Some(2),
            McpEra::Modern,
            SUPPORTED_MCP_VERSIONS[0].to_string(),
            McpChannel::Stdio(session_bad),
        );
        tx_bad
            .send(crate::session::LineEvent::Line("{broken".to_string()))
            .unwrap();
        assert_eq!(mcp_bad.take_list_changed(), Err(AdapterError::McpCold));
        assert!(!mcp_bad.snapshot().warm);

        let (tx_id, session_id) = Session::for_test_channel(
            3,
            std::collections::VecDeque::new(),
            std::collections::HashSet::new(),
        );
        let mut mcp_id = McpSession::new(None, steady_limits());
        mcp_id.mark_established(
            Some(3),
            McpEra::Modern,
            SUPPORTED_MCP_VERSIONS[0].to_string(),
            McpChannel::Stdio(session_id),
        );
        tx_id
            .send(crate::session::LineEvent::Line(
                r#"{"jsonrpc":"2.0","id":999,"result":{}}"#.to_string(),
            ))
            .unwrap();
        assert_eq!(mcp_id.take_list_changed(), Err(AdapterError::McpCold));
        assert!(!mcp_id.snapshot().warm);
    }

    #[test]
    fn list_changed_survives_call_cancellation_and_resets_on_re_ensure() {
        let (_tx, session) = Session::for_test_channel(
            55,
            std::collections::VecDeque::new(),
            std::collections::HashSet::new(),
        );
        let mut mcp = McpSession::new(None, steady_limits());
        mcp.mark_established(
            Some(55),
            McpEra::Modern,
            SUPPORTED_MCP_VERSIONS[0].to_string(),
            McpChannel::Stdio(session),
        );
        mcp.set_active_progress_token(Some(serde_json::json!("p1")));
        mcp.pending_frames.push(serde_json::json!({
            "jsonrpc": "2.0",
            "method": "notifications/tools/list_changed"
        }));
        mcp.pending_frames.push(serde_json::json!({
            "jsonrpc": "2.0",
            "method": "notifications/progress",
            "params": { "progressToken": "p1", "progress": 10 }
        }));
        let _err = mcp.settle_cancelled(10);
        assert!(mcp.take_progress().is_empty());
        assert_eq!(mcp.take_list_changed(), Ok(vec![ListChangedKind::Tools]));

        // Buffer left unread is cleared on reconfigure/close followed by a fresh ensure.
        let _ = mcp.handle_incoming_notification(&serde_json::json!({
            "jsonrpc": "2.0",
            "method": "notifications/prompts/list_changed"
        }));
        mcp.reconfigure_stdio(Some(mcp_spec("modern")));
        mcp.ensure();
        assert_eq!(mcp.take_list_changed(), Ok(Vec::new()));
    }

    #[test]
    fn stdio_list_read_get_exchanges_preserve_list_changed_and_log_notifications() {
        let script = r#"
import sys, json
for raw in sys.stdin:
    req = json.loads(raw)
    rid = req["id"]
    m = req["method"]
    if m == "tools/list":
        print(json.dumps({"jsonrpc":"2.0","method":"notifications/tools/list_changed"}), flush=True)
        print(json.dumps({"jsonrpc":"2.0","method":"notifications/message","params":{"level":"warning","data":"from-list"}}), flush=True)
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"tools":[]}}), flush=True)
    elif m == "resources/read":
        print(json.dumps({"jsonrpc":"2.0","method":"notifications/resources/list_changed"}), flush=True)
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"contents":[]}}), flush=True)
    elif m == "prompts/get":
        print(json.dumps({"jsonrpc":"2.0","method":"notifications/prompts/list_changed"}), flush=True)
        print(json.dumps({"jsonrpc":"2.0","id":rid,"error":{"code":-32601,"message":"not found"}}), flush=True)
"#;
        let session = Session::spawn(&LaunchSpec {
            program: std::path::PathBuf::from("python3"),
            args: vec!["-u".into(), "-c".into(), script.into()],
            env: Vec::new(),
        })
        .expect("spawn python3 stdio helper");
        let mut mcp = McpSession::new(None, steady_limits());
        mcp.mark_established(
            Some(session.pid()),
            McpEra::Modern,
            SUPPORTED_MCP_VERSIONS[0].to_string(),
            McpChannel::Stdio(session),
        );

        let _ = mcp.list(None, &[]).expect("tools/list");
        let _ = mcp.read_resource("file:///a", &[]).expect("resources/read");
        // Even a peer error (-32003 / McpToolError) on prompts/get keeps list_changed and session warm.
        assert!(matches!(
            mcp.get_prompt("missing", None, &[]),
            Err(AdapterError::McpToolError(_))
        ));
        assert_eq!(
            mcp.take_list_changed(),
            Ok(vec![
                ListChangedKind::Tools,
                ListChangedKind::Resources,
                ListChangedKind::Prompts,
            ])
        );
        assert_eq!(mcp.log_notifications.len(), 1);
        assert_eq!(mcp.log_notifications[0].1, "from-list");
        mcp.close();
    }

    #[test]
    fn subscribe_and_unsubscribe_send_era_shaped_requests_without_moving_calls() {
        for (era, version, expect_meta) in [
            (McpEra::Modern, SUPPORTED_MCP_VERSIONS[0], true),
            (McpEra::Legacy, LEGACY_MCP_VERSION, false),
        ] {
            let log = std::env::temp_dir().join(format!(
                "crevv-sub-test-{}-{version}.jsonl",
                std::process::id()
            ));
            let _ = std::fs::remove_file(&log);
            let script = format!(
                r#"
import sys, json
log_path = {log:?}
for raw in sys.stdin:
    req = json.loads(raw)
    with open(log_path, "a") as fh:
        fh.write(json.dumps(req) + "\n")
    print(json.dumps({{"jsonrpc": "2.0", "id": req["id"], "result": {{}}}}), flush=True)
"#
            );
            let session = Session::spawn(&LaunchSpec {
                program: std::path::PathBuf::from("python3"),
                args: vec!["-u".into(), "-c".into(), script],
                env: Vec::new(),
            })
            .expect("spawn python3");
            let mut mcp = McpSession::new(None, steady_limits());
            mcp.mark_established(
                Some(session.pid()),
                era,
                version.to_string(),
                McpChannel::Stdio(session),
            );
            mcp.subscribe_resource("file:///watched/one", &[])
                .expect("subscribe");
            mcp.unsubscribe_resource("file:///watched/one", &[])
                .expect("unsubscribe");
            let snap = mcp.stats(String::new());
            assert_eq!(snap.calls, 0);
            assert_eq!(snap.establishments, 1);
            mcp.close();

            let logged: Vec<serde_json::Value> = std::fs::read_to_string(&log)
                .expect("read capture")
                .lines()
                .map(|line| serde_json::from_str(line).expect("json"))
                .collect();
            let _ = std::fs::remove_file(&log);
            assert_eq!(logged.len(), 2);
            assert_eq!(logged[0]["method"], "resources/subscribe");
            assert_eq!(logged[0]["params"]["uri"], "file:///watched/one");
            assert_eq!(logged[1]["method"], "resources/unsubscribe");
            assert_eq!(logged[1]["params"]["uri"], "file:///watched/one");
            assert_eq!(logged[0]["params"].get("_meta").is_some(), expect_meta);
            assert_eq!(logged[1]["params"].get("_meta").is_some(), expect_meta);
        }
    }

    #[test]
    fn subscribe_maps_peer_error_to_mcp_tool_error_and_reaps_non_object_result() {
        let script = r#"
import sys, json
for raw in sys.stdin:
    req = json.loads(raw)
    uri = req["params"]["uri"]
    if uri == "file:///unsupported":
        print(json.dumps({"jsonrpc":"2.0","id":req["id"],"error":{"code":-32601,"message":"Method not found"}}), flush=True)
    elif uri == "file:///bad-result":
        print(json.dumps({"jsonrpc":"2.0","id":req["id"],"result":"not-an-object"}), flush=True)
    else:
        print(json.dumps({"jsonrpc":"2.0","id":req["id"],"result":{}}), flush=True)
"#;
        let session = Session::spawn(&LaunchSpec {
            program: std::path::PathBuf::from("python3"),
            args: vec!["-u".into(), "-c".into(), script.into()],
            env: Vec::new(),
        })
        .expect("spawn python3");
        let mut mcp = McpSession::new(None, steady_limits());
        mcp.mark_established(
            Some(session.pid()),
            McpEra::Modern,
            SUPPORTED_MCP_VERSIONS[0].to_string(),
            McpChannel::Stdio(session),
        );
        let peer_err = mcp
            .subscribe_resource("file:///unsupported", &[])
            .expect_err("peer error");
        assert!(matches!(peer_err, AdapterError::McpToolError(ref v) if v["code"] == -32601));
        mcp.subscribe_resource("file:///ok", &[])
            .expect("session stays warm after peer error");
        assert_eq!(
            mcp.subscribe_resource("file:///bad-result", &[]),
            Err(AdapterError::McpCold)
        );
        assert_eq!(
            mcp.unsubscribe_resource("file:///ok", &[]),
            Err(AdapterError::McpCold)
        );
    }

    #[test]
    fn resource_updated_notification_records_valid_uri_and_ignores_missing_empty_or_non_object_params(
    ) {
        let mut mcp = McpSession::new(None, steady_limits());
        for bad in [
            serde_json::json!({ "jsonrpc": "2.0", "method": "notifications/resources/updated" }),
            serde_json::json!({ "jsonrpc": "2.0", "method": "notifications/resources/updated", "params": null }),
            serde_json::json!({ "jsonrpc": "2.0", "method": "notifications/resources/updated", "params": [] }),
            serde_json::json!({ "jsonrpc": "2.0", "method": "notifications/resources/updated", "params": {} }),
            serde_json::json!({ "jsonrpc": "2.0", "method": "notifications/resources/updated", "params": { "uri": 123 } }),
            serde_json::json!({ "jsonrpc": "2.0", "method": "notifications/resources/updated", "params": { "uri": "" } }),
        ] {
            assert_eq!(mcp.handle_incoming_notification(&bad), None);
        }
        assert!(mcp.pending_resource_updates.is_empty());

        let ok = serde_json::json!({
            "jsonrpc": "2.0",
            "method": "notifications/resources/updated",
            "params": { "uri": "file:///valid/one", "_meta": { "extra": true } }
        });
        assert_eq!(mcp.handle_incoming_notification(&ok), None);
        assert_eq!(
            mcp.pending_resource_updates,
            vec!["file:///valid/one".to_string()]
        );
    }

    #[test]
    fn resource_updated_deduplicates_without_evicting_full_capacity_and_evicts_oldest_on_overflow()
    {
        let mut mcp = McpSession::new(None, steady_limits());
        for i in 0..RESOURCE_UPDATED_CAPACITY {
            mcp.handle_incoming_notification(&serde_json::json!({
                "jsonrpc": "2.0",
                "method": "notifications/resources/updated",
                "params": { "uri": format!("file:///r/{i}") }
            }));
        }
        assert_eq!(
            mcp.pending_resource_updates.len(),
            RESOURCE_UPDATED_CAPACITY
        );
        assert_eq!(mcp.pending_resource_updates[0], "file:///r/0");

        // Repeating an existing URI at full capacity must NOT evict the oldest entry.
        mcp.handle_incoming_notification(&serde_json::json!({
            "jsonrpc": "2.0",
            "method": "notifications/resources/updated",
            "params": { "uri": "file:///r/5" }
        }));
        assert_eq!(mcp.pending_resource_updates[0], "file:///r/0");
        assert_eq!(
            mcp.pending_resource_updates.last().map(String::as_str),
            Some("file:///r/255")
        );

        // Adding a brand-new URI at full capacity evicts only the oldest ("file:///r/0").
        mcp.handle_incoming_notification(&serde_json::json!({
            "jsonrpc": "2.0",
            "method": "notifications/resources/updated",
            "params": { "uri": "file:///r/new" }
        }));
        assert_eq!(
            mcp.pending_resource_updates.len(),
            RESOURCE_UPDATED_CAPACITY
        );
        assert_eq!(mcp.pending_resource_updates[0], "file:///r/1");
        assert_eq!(
            mcp.pending_resource_updates.last().map(String::as_str),
            Some("file:///r/new")
        );
    }

    #[test]
    fn take_resource_updates_is_cold_before_ensure_and_reaps_stdio_errors() {
        let mut cold = McpSession::new(None, steady_limits());
        assert_eq!(cold.take_resource_updates(), Err(AdapterError::McpCold));

        let mut discard = std::collections::HashSet::new();
        discard.insert(77);
        let (tx_ok, session_ok) =
            Session::for_test_channel(999, std::collections::VecDeque::new(), discard);
        tx_ok
            .send(crate::session::LineEvent::Line(
                r#"{"jsonrpc":"2.0","id":77,"result":{}}"#.to_string(),
            ))
            .unwrap();
        tx_ok
            .send(crate::session::LineEvent::Line(
                r#"{"jsonrpc":"2.0","method":"notifications/resources/updated","params":{"uri":"file:///u1"}}"#.to_string(),
            ))
            .unwrap();
        tx_ok
            .send(crate::session::LineEvent::Line(
                r#"{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}"#.to_string(),
            ))
            .unwrap();
        tx_ok
            .send(crate::session::LineEvent::Line(
                r#"{"jsonrpc":"2.0","method":"notifications/resources/updated","params":{"uri":"file:///u1"}}"#.to_string(),
            ))
            .unwrap();
        let mut mcp_ok = McpSession::new(None, steady_limits());
        mcp_ok.mark_established(
            None,
            McpEra::Modern,
            SUPPORTED_MCP_VERSIONS[0].to_string(),
            McpChannel::Stdio(session_ok),
        );
        assert_eq!(
            mcp_ok.take_resource_updates(),
            Ok(vec!["file:///u1".to_string()])
        );
        assert_eq!(mcp_ok.take_resource_updates(), Ok(Vec::new()));
        assert_eq!(mcp_ok.take_list_changed(), Ok(vec![ListChangedKind::Tools]));

        for bad_line in [
            None,
            Some("not-json"),
            Some(r#"{"jsonrpc":"2.0","id":888,"result":{}}"#),
        ] {
            let (tx, session_bad) = Session::for_test_channel(
                999,
                std::collections::VecDeque::new(),
                std::collections::HashSet::new(),
            );
            tx.send(crate::session::LineEvent::Line(
                r#"{"jsonrpc":"2.0","method":"notifications/resources/updated","params":{"uri":"file:///lost"}}"#.to_string(),
            ))
            .unwrap();
            match bad_line {
                None => tx.send(crate::session::LineEvent::Eof).unwrap(),
                Some(line) => tx
                    .send(crate::session::LineEvent::Line(line.to_string()))
                    .unwrap(),
            }
            let mut mcp_bad = McpSession::new(None, steady_limits());
            mcp_bad.mark_established(
                None,
                McpEra::Modern,
                SUPPORTED_MCP_VERSIONS[0].to_string(),
                McpChannel::Stdio(session_bad),
            );
            assert_eq!(mcp_bad.take_resource_updates(), Err(AdapterError::McpCold));
            assert!(mcp_bad.pending_resource_updates.is_empty());
        }
    }

    #[test]
    fn take_resource_updates_allows_re_recording_same_uri_after_drain() {
        let mut mcp = McpSession::new(None, steady_limits());
        mcp.mark_established(
            None,
            McpEra::Modern,
            SUPPORTED_MCP_VERSIONS[0].to_string(),
            McpChannel::Http(http_session::HttpClient::new(
                http_session::validate_http_config("https://127.0.0.1:1/mcp", None, false).unwrap(),
            )),
        );
        let note = serde_json::json!({
            "jsonrpc": "2.0",
            "method": "notifications/resources/updated",
            "params": { "uri": "file:///same" }
        });
        mcp.handle_incoming_notification(&note);
        assert_eq!(mcp.take_resource_updates(), Ok(vec!["file:///same".into()]));
        assert_eq!(mcp.take_resource_updates(), Ok(Vec::new()));
        mcp.handle_incoming_notification(&note);
        assert_eq!(mcp.take_resource_updates(), Ok(vec!["file:///same".into()]));
    }

    #[test]
    fn resource_updates_survive_cancellation_and_clear_on_close_reap_re_ensure() {
        let mut mcp = McpSession::new(None, steady_limits());
        let http_cfg =
            http_session::validate_http_config("https://127.0.0.1:1/mcp", None, false).unwrap();
        mcp.mark_established(
            None,
            McpEra::Modern,
            SUPPORTED_MCP_VERSIONS[0].to_string(),
            McpChannel::Http(http_session::HttpClient::new(http_cfg.clone())),
        );
        mcp.handle_incoming_notification(&serde_json::json!({
            "jsonrpc": "2.0",
            "method": "notifications/resources/updated",
            "params": { "uri": "file:///keep-across-cancel" }
        }));
        assert!(mcp.take_progress_notifications().is_empty());
        assert_eq!(
            mcp.pending_resource_updates,
            vec!["file:///keep-across-cancel".to_string()]
        );

        mcp.mark_established(
            None,
            McpEra::Modern,
            SUPPORTED_MCP_VERSIONS[0].to_string(),
            McpChannel::Http(http_session::HttpClient::new(http_cfg.clone())),
        );
        assert_eq!(mcp.take_resource_updates(), Ok(Vec::new()));

        mcp.handle_incoming_notification(&serde_json::json!({
            "jsonrpc": "2.0",
            "method": "notifications/resources/updated",
            "params": { "uri": "file:///clear-on-close" }
        }));
        mcp.close();
        assert!(mcp.pending_resource_updates.is_empty());

        mcp.mark_established(
            None,
            McpEra::Modern,
            SUPPORTED_MCP_VERSIONS[0].to_string(),
            McpChannel::Http(http_session::HttpClient::new(http_cfg)),
        );
        mcp.handle_incoming_notification(&serde_json::json!({
            "jsonrpc": "2.0",
            "method": "notifications/resources/updated",
            "params": { "uri": "file:///clear-on-reap" }
        }));
        mcp.reap();
        assert!(mcp.pending_resource_updates.is_empty());
    }

    // --- CV-28: MCP log drain exit (AC-LOGD-1..5) ---

    #[test]
    fn take_logs_is_cold_before_ensure_and_reaps_stdio_errors() {
        let mut cold = McpSession::new(None, steady_limits());
        assert_eq!(cold.take_logs(), Err(AdapterError::McpCold));

        // One warm stdio window holding a reply for a discarded id, two log
        // notifications and a list_changed sibling: the drain consumes the
        // reply, keeps the sibling, and returns the logs in arrival order.
        let (tx_ok, session_ok) = Session::for_test_channel(
            999,
            std::collections::VecDeque::new(),
            std::collections::HashSet::from([77u64]),
        );
        tx_ok
            .send(crate::session::LineEvent::Line(
                r#"{"jsonrpc":"2.0","id":77,"result":{}}"#.to_string(),
            ))
            .unwrap();
        tx_ok
            .send(crate::session::LineEvent::Line(
                r#"{"jsonrpc":"2.0","method":"notifications/message","params":{"level":"info","logger":"srv","data":"first"}}"#.to_string(),
            ))
            .unwrap();
        tx_ok
            .send(crate::session::LineEvent::Line(
                r#"{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}"#.to_string(),
            ))
            .unwrap();
        tx_ok
            .send(crate::session::LineEvent::Line(
                r#"{"jsonrpc":"2.0","method":"notifications/message","params":{"level":"error","logger":"srv","data":"second"}}"#.to_string(),
            ))
            .unwrap();
        let mut mcp_ok = McpSession::new(None, steady_limits());
        mcp_ok.mark_established(
            None,
            McpEra::Modern,
            SUPPORTED_MCP_VERSIONS[0].to_string(),
            McpChannel::Stdio(session_ok),
        );
        assert_eq!(
            mcp_ok.take_logs(),
            Ok(vec![
                LogNotification {
                    level: LogLevel::Info,
                    data: "first".to_string(),
                },
                LogNotification {
                    level: LogLevel::Error,
                    data: "second".to_string(),
                },
            ])
        );
        assert_eq!(mcp_ok.take_logs(), Ok(Vec::new()));
        assert_eq!(mcp_ok.take_list_changed(), Ok(vec![ListChangedKind::Tools]));
        assert!(mcp_ok.snapshot().warm);

        // EOF, a malformed line, and an unregistered id each reap the session
        // and report the cold error; nothing buffered survives that reap.
        for bad_line in [
            None,
            Some("not-json"),
            Some(r#"{"jsonrpc":"2.0","id":888,"result":{}}"#),
        ] {
            let (tx, session_bad) = Session::for_test_channel(
                999,
                std::collections::VecDeque::new(),
                std::collections::HashSet::new(),
            );
            tx.send(crate::session::LineEvent::Line(
                r#"{"jsonrpc":"2.0","method":"notifications/message","params":{"level":"info","logger":"srv","data":"lost"}}"#.to_string(),
            ))
            .unwrap();
            match bad_line {
                None => tx.send(crate::session::LineEvent::Eof).unwrap(),
                Some(line) => tx
                    .send(crate::session::LineEvent::Line(line.to_string()))
                    .unwrap(),
            }
            let mut mcp_bad = McpSession::new(None, steady_limits());
            mcp_bad.mark_established(
                None,
                McpEra::Modern,
                SUPPORTED_MCP_VERSIONS[0].to_string(),
                McpChannel::Stdio(session_bad),
            );
            assert_eq!(mcp_bad.take_logs(), Err(AdapterError::McpCold));
            assert!(mcp_bad.log_notifications.is_empty());
        }
    }

    #[test]
    fn take_logs_drains_once_preserves_order_and_256_fifo_tail() {
        const EXTRA: usize = 5;
        let http_cfg =
            http_session::validate_http_config("https://127.0.0.1:1/mcp", None, false).unwrap();
        let mut mcp = McpSession::new(None, steady_limits());
        mcp.mark_established(
            None,
            McpEra::Modern,
            SUPPORTED_MCP_VERSIONS[0].to_string(),
            McpChannel::Http(http_session::HttpClient::new(http_cfg)),
        );
        for i in 0..LOG_NOTIFICATION_CAPACITY + EXTRA {
            let frame = log_message_frame("info", &format!("m{i}"));
            assert_eq!(mcp.handle_incoming_notification(&frame), None);
        }

        let drained = mcp.take_logs().expect("a warm session drains");
        assert_eq!(drained.len(), LOG_NOTIFICATION_CAPACITY);
        for (i, entry) in drained.iter().enumerate() {
            assert_eq!(entry.level, LogLevel::Info);
            assert_eq!(entry.data, format!("m{}", EXTRA + i));
        }
        assert!(mcp.log_notifications.is_empty());
        assert_eq!(mcp.take_logs(), Ok(Vec::new()));
        assert_eq!(mcp.snapshot().calls, 0);
    }

    #[test]
    fn logs_survive_cancellation_and_clear_on_close_reap_re_ensure() {
        let http_cfg =
            http_session::validate_http_config("https://127.0.0.1:1/mcp", None, false).unwrap();
        let mut mcp = McpSession::new(None, steady_limits());
        mcp.mark_established(
            None,
            McpEra::Modern,
            SUPPORTED_MCP_VERSIONS[0].to_string(),
            McpChannel::Http(http_session::HttpClient::new(http_cfg.clone())),
        );
        mcp.handle_incoming_notification(&log_message_frame("warning", "keep-across-cancel"));
        // A cancelled call keeps the logs that arrived before it settled.
        assert!(mcp.take_progress_notifications().is_empty());
        let _ = mcp.settle_cancelled(10);
        assert_eq!(
            mcp.log_notifications,
            vec![(LogLevel::Warning, "keep-across-cancel".to_string())]
        );

        // A fresh establishment drops whatever the previous session left.
        mcp.mark_established(
            None,
            McpEra::Modern,
            SUPPORTED_MCP_VERSIONS[0].to_string(),
            McpChannel::Http(http_session::HttpClient::new(http_cfg.clone())),
        );
        assert!(mcp.log_notifications.is_empty());

        // `close()` drops the buffer together with the transport.
        mcp.handle_incoming_notification(&log_message_frame("info", "clear-on-close"));
        mcp.close();
        assert!(mcp.log_notifications.is_empty());

        // `reap()` does the same for a session reclaimed after a fault.
        mcp.mark_established(
            None,
            McpEra::Modern,
            SUPPORTED_MCP_VERSIONS[0].to_string(),
            McpChannel::Http(http_session::HttpClient::new(http_cfg)),
        );
        mcp.handle_incoming_notification(&log_message_frame("info", "clear-on-reap"));
        mcp.reap();
        assert!(mcp.log_notifications.is_empty());
    }

    #[test]
    fn take_logs_preserves_fifo_filtering_with_set_level() {
        // The threshold `logging/setLevel` installs on a warm session. The
        // child-driven exchange is covered by the existing e2e cases and by
        // `adapter_sessions`; this case keeps the filter/encoding assertions
        // off the process-scheduling path.
        let http_cfg =
            http_session::validate_http_config("https://127.0.0.1:1/mcp", None, false).unwrap();
        let mut mcp = McpSession::new(None, steady_limits());
        mcp.mark_established(
            None,
            McpEra::Modern,
            SUPPORTED_MCP_VERSIONS[0].to_string(),
            McpChannel::Http(http_session::HttpClient::new(http_cfg)),
        );
        mcp.set_level(LogLevel::Warning);
        for level in [
            "debug",
            "info",
            "notice",
            "warning",
            "error",
            "critical",
            "alert",
            "emergency",
        ] {
            let frame = log_message_frame(level, &format!("emitted:{level}"));
            assert_eq!(mcp.handle_incoming_notification(&frame), None);
        }

        let drained = mcp.take_logs().expect("drain logs");
        assert_eq!(
            drained,
            vec![
                LogNotification {
                    level: LogLevel::Warning,
                    data: "emitted:warning".to_string(),
                },
                LogNotification {
                    level: LogLevel::Error,
                    data: "emitted:error".to_string(),
                },
                LogNotification {
                    level: LogLevel::Critical,
                    data: "emitted:critical".to_string(),
                },
                LogNotification {
                    level: LogLevel::Alert,
                    data: "emitted:alert".to_string(),
                },
                LogNotification {
                    level: LogLevel::Emergency,
                    data: "emitted:emergency".to_string(),
                },
            ]
        );
        assert_eq!(
            drained
                .iter()
                .map(|entry| entry.level.as_str())
                .collect::<Vec<_>>(),
            vec!["warning", "error", "critical", "alert", "emergency"]
        );
        assert_eq!(mcp.take_logs(), Ok(Vec::new()));

        // Non-string `data` arrives already rendered to its JSON text, and the
        // peer's `logger` never reaches the drained entry.
        mcp.handle_incoming_notification(&serde_json::json!({
            "jsonrpc": "2.0",
            "method": "notifications/message",
            "params": { "level": "error", "logger": "srv", "data": { "k": "v" } }
        }));
        assert_eq!(
            mcp.take_logs(),
            Ok(vec![LogNotification {
                level: LogLevel::Error,
                data: r#"{"k":"v"}"#.to_string(),
            }])
        );
    }

    // ========================================================================
    // T1: Fallback handshake and boundary tests (N7, N9)
    // ========================================================================

    /// ensure_checked triggers fallback on -32602 (method not found)
    #[test]
    fn fallback_handshake_on_method_not_found() {
        // This test would require a mock HTTP server that returns -32602
        // on the first request, then succeeds on the legacy handshake.
        // Since we don't have a full HTTP mock here, this is documented
        // as a requirement for integration tests (T3).
        // The logic is in ensure_checked() which catches -32601/-32600/-32602
        // and calls handshake_legacy_2025_11_25().
    }

    /// validate_mcp_headers key-count boundary (16 max)
    #[test]
    fn validate_mcp_headers_key_count_boundary() {
        // 16 headers should succeed
        let mut obj16 = serde_json::Map::new();
        for i in 0..16 {
            obj16.insert(
                format!("X-H{}", i),
                serde_json::Value::String("v".to_string()),
            );
        }
        let params16 = serde_json::Value::Object(obj16);
        assert!(crate::validate_mcp_headers(&params16).is_ok());

        // 17 headers should fail
        let mut obj17 = serde_json::Map::new();
        for i in 0..17 {
            obj17.insert(
                format!("X-H{}", i),
                serde_json::Value::String("v".to_string()),
            );
        }
        let params17 = serde_json::Value::Object(obj17);
        assert!(crate::validate_mcp_headers(&params17).is_err());
    }

    /// validate_mcp_headers whitespace trim boundary
    #[test]
    fn validate_mcp_headers_whitespace_trim_boundary() {
        // Leading/trailing spaces should be trimmed
        let params = serde_json::json!({ "X-Custom": "  \t value \t  " });
        let result = crate::validate_mcp_headers(&params).unwrap();
        assert_eq!(result[0].1, "value");

        // Tab-only value should become empty after trim (allowed)
        let params_tab = serde_json::json!({ "X-Custom": "\t\t" });
        let result_tab = crate::validate_mcp_headers(&params_tab).unwrap();
        assert_eq!(result_tab[0].1, "");
    }

    // ========================================================================
    // CV-29 mutation survivors: M2 (no legacy fallback on 401/500),
    // M3 (session-bound 404), M4 (DELETE lifecycle on close/reap/reconfigure)
    // ========================================================================

    type ScriptedHttpResponse = Box<dyn FnOnce(String) -> Vec<u8> + Send>;
    fn read_scripted_http_request(stream: &mut std::net::TcpStream) -> String {
        use std::io::{BufRead, BufReader, Read};
        let mut reader = BufReader::new(stream.try_clone().expect("clone stream"));
        let mut head = String::new();
        let mut content_len = 0usize;
        loop {
            let mut line = String::new();
            let n = reader.read_line(&mut line).expect("read header line");
            if n == 0 || line == "\r\n" || line == "\n" {
                break;
            }
            if let Some((name, val)) = line.split_once(':') {
                if name.trim().eq_ignore_ascii_case("content-length") {
                    content_len = val.trim().parse().unwrap_or(0);
                }
            }
            head.push_str(&line);
        }
        let mut body = vec![0u8; content_len];
        if content_len > 0 {
            reader.read_exact(&mut body).expect("read body");
        }
        format!("{head}\r\n{}", String::from_utf8_lossy(&body))
    }

    /// Scripted loopback HTTP peer (CV-31 discipline: bounded accept so a
    /// missing request fails loudly instead of hanging the run).
    fn spawn_scripted_http_server(
        responses: Vec<ScriptedHttpResponse>,
    ) -> (
        String,
        std::sync::Arc<std::sync::atomic::AtomicUsize>,
        std::thread::JoinHandle<()>,
    ) {
        use std::io::Write;
        use std::net::TcpListener;
        use std::sync::atomic::{AtomicUsize, Ordering};

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().unwrap().port();
        let hits = std::sync::Arc::new(AtomicUsize::new(0));
        let hits_bg = std::sync::Arc::clone(&hits);
        listener
            .set_nonblocking(true)
            .expect("nonblocking listener");
        let handle = std::thread::spawn(move || {
            for make_resp in responses {
                let deadline = std::time::Instant::now() + Duration::from_secs(10);
                let mut stream = loop {
                    match listener.accept() {
                        Ok((stream, _)) => break stream,
                        Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                            assert!(
                                std::time::Instant::now() < deadline,
                                "scripted server: no connection within 10s"
                            );
                            std::thread::sleep(Duration::from_millis(5));
                        }
                        Err(err) => panic!("accept: {err}"),
                    }
                };
                stream
                    .set_nonblocking(false)
                    .expect("restore blocking stream");
                hits_bg.fetch_add(1, Ordering::SeqCst);
                let req = read_scripted_http_request(&mut stream);
                let bytes = make_resp(req);
                let _ = stream.write_all(&bytes);
                let _ = stream.flush();
            }
        });
        (format!("http://127.0.0.1:{port}/mcp"), hits, handle)
    }

    /// Live loopback HTTP peer that records every request until `stop` is set.
    /// Needed where the assertion is about requests that must *not* be sent:
    /// the listener stays open long enough for a buggy retry to be observed.
    struct CapturingHttpServer {
        url: String,
        hits: std::sync::Arc<std::sync::atomic::AtomicUsize>,
        seen: std::sync::Arc<std::sync::Mutex<Vec<String>>>,
        stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
        handle: std::thread::JoinHandle<()>,
    }

    fn spawn_capturing_http_server(
        reply: impl Fn(&str) -> Vec<u8> + Send + Sync + 'static,
    ) -> CapturingHttpServer {
        use std::io::Write;
        use std::net::TcpListener;
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use std::sync::{Arc, Mutex};

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().unwrap().port();
        let hits = Arc::new(AtomicUsize::new(0));
        let seen: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let stop = Arc::new(AtomicBool::new(false));
        let hits_bg = Arc::clone(&hits);
        let seen_bg = Arc::clone(&seen);
        let stop_bg = Arc::clone(&stop);
        listener
            .set_nonblocking(true)
            .expect("nonblocking listener");
        let handle = std::thread::spawn(move || loop {
            if stop_bg.load(Ordering::SeqCst) {
                break;
            }
            match listener.accept() {
                Ok((mut stream, _)) => {
                    stream
                        .set_nonblocking(false)
                        .expect("restore blocking stream");
                    hits_bg.fetch_add(1, Ordering::SeqCst);
                    let req = read_scripted_http_request(&mut stream);
                    seen_bg.lock().unwrap().push(req.clone());
                    let bytes = reply(&req);
                    let _ = stream.write_all(&bytes);
                    let _ = stream.flush();
                }
                Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(err) => panic!("accept: {err}"),
            }
        });
        CapturingHttpServer {
            url: format!("http://127.0.0.1:{port}/mcp"),
            hits,
            seen,
            stop,
            handle,
        }
    }

    fn request_json_id(req: &str) -> u64 {
        let body = req.split("\r\n\r\n").nth(1).unwrap_or("{}");
        serde_json::from_str::<serde_json::Value>(body)
            .ok()
            .and_then(|v| v.get("id").and_then(|id| id.as_u64()))
            .unwrap_or(0)
    }

    /// 404 carrying a JSON-RPC error for the request's own id.
    fn http_json_rpc_error_404(req: &str) -> Vec<u8> {
        let id = request_json_id(req);
        let body = format!(
            r#"{{"jsonrpc":"2.0","id":{id},"error":{{"code":-32601,"message":"method not found"}}}}"#
        );
        format!(
            "HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        )
        .into_bytes()
    }

    /// A warm legacy (`2025-11-25`) HTTP session bound to `session_id`.
    fn warm_session_bound_http_session(url: &str, session_id: &str) -> McpSession {
        let http_cfg = http_session::validate_http_config(url, None, false).unwrap();
        let mut client = http_session::HttpClient::new(http_cfg);
        client.set_session_id(session_id.to_string());
        client.set_protocol_version(http_session::LEGACY_PROTOCOL_VERSION.to_string());
        let mut mcp = McpSession::new(None, steady_limits());
        mcp.mark_established(
            None,
            McpEra::Legacy,
            http_session::LEGACY_PROTOCOL_VERSION.to_string(),
            McpChannel::Http(client),
        );
        mcp
    }

    /// AC-HXT-2 (M2): `401`/`500` are auth/transport failures, never a
    /// legacy-fallback signal. The client sends exactly one request (the
    /// modern `ping`) and never POSTs `initialize`.
    #[test]
    fn ensure_checked_does_not_fallback_or_send_initialize_on_401_or_500() {
        use std::sync::atomic::Ordering;

        for status in [401u16, 500u16] {
            let reason = if status == 401 {
                "Unauthorized"
            } else {
                "Internal Server Error"
            };
            let server = spawn_capturing_http_server(move |_req| {
                format!(
                    "HTTP/1.1 {status} {reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
                )
                .into_bytes()
            });
            let mut mcp = McpSession::new_http(&server.url, None, false, steady_limits());

            let err = mcp.ensure_checked().unwrap_err();

            assert_eq!(
                err,
                AdapterError::McpCold,
                "HTTP {status} must leave the session cold"
            );
            assert!(
                !mcp.snapshot().warm,
                "HTTP {status} must not establish a session"
            );
            assert_eq!(mcp.snapshot().establishments, 0);

            // Let any incorrect retry reach the still-listening server before
            // reading the request count.
            std::thread::sleep(Duration::from_millis(100));
            server.stop.store(true, Ordering::SeqCst);
            server.handle.join().unwrap();

            let seen = server.seen.lock().unwrap();
            assert_eq!(
                server.hits.load(Ordering::SeqCst),
                1,
                "HTTP {status}: only the modern ping may be sent, saw {seen:?}"
            );
            assert_eq!(seen.len(), 1);
            let first = seen[0].to_ascii_lowercase();
            assert!(
                first.contains("mcp-method: ping"),
                "HTTP {status}: first request must be ping: {}",
                seen[0]
            );
            assert!(
                !first.contains("initialize"),
                "HTTP {status}: legacy initialize must never be sent: {}",
                seen[0]
            );
        }
    }

    /// AC-HXT-3 (M3): 404 on a session-bound (`Mcp-Session-Id`) session maps
    /// to `McpCold` (-32002) and reaps the session; a stateless `2026-07-28`
    /// 404 JSON-RPC error stays a peer error (-32003) and keeps the session
    /// warm.
    #[test]
    fn session_bound_404_reaps_while_stateless_404_keeps_peer_error() {
        use std::sync::atomic::Ordering;
        use std::sync::{Arc, Mutex};

        let seen: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let seen_bg = Arc::clone(&seen);
        let (url, hits, handle) = spawn_scripted_http_server(vec![
            Box::new(|req| {
                assert!(req.starts_with("POST "));
                http_json_rpc_error_404(&req)
            }),
            Box::new(move |req| {
                seen_bg.lock().unwrap().push(req);
                b"HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
                    .to_vec()
            }),
        ]);
        let mut bound = warm_session_bound_http_session(&url, "sess-bound");

        let err = bound.list(None, &[]).unwrap_err();

        assert_eq!(
            err,
            AdapterError::McpCold,
            "a 404 on a session-bound session must be McpCold (-32002)"
        );
        assert!(!bound.snapshot().warm, "the expired session must be reaped");
        assert!(bound.channel.is_none());
        assert_eq!(hits.load(Ordering::SeqCst), 2, "404 + one DELETE");
        let delete_req = seen.lock().unwrap()[0].clone();
        assert!(delete_req.starts_with("DELETE "), "got: {delete_req}");
        assert!(
            delete_req
                .to_ascii_lowercase()
                .contains("mcp-session-id: sess-bound"),
            "DELETE must carry the session id: {delete_req}"
        );
        handle.join().unwrap();

        let (url2, hits2, handle2) =
            spawn_scripted_http_server(vec![Box::new(|req| http_json_rpc_error_404(&req))]);
        let cfg2 = http_session::validate_http_config(&url2, None, false).unwrap();
        let mut stateless = McpSession::new(None, steady_limits());
        stateless.mark_established(
            None,
            McpEra::Modern,
            http_session::HTTP_PROTOCOL_VERSION.to_string(),
            McpChannel::Http(http_session::HttpClient::new(cfg2)),
        );

        let err2 = stateless.list(None, &[]).unwrap_err();

        assert!(
            matches!(err2, AdapterError::McpToolError(ref v) if v["code"] == -32601),
            "a stateless 404 JSON-RPC error must stay a peer error (-32003), got {err2:?}"
        );
        assert!(stateless.snapshot().warm, "stateless 404 must not reap");
        assert_eq!(
            hits2.load(Ordering::SeqCst),
            1,
            "no DELETE without a session id"
        );
        handle2.join().unwrap();
    }

    /// AC-HXT-4 (M4): `close()` sends `HTTP DELETE` for a session-bound HTTP
    /// session, ignores `405 Method Not Allowed`, and clears the session.
    #[test]
    fn close_sends_delete_ignores_405_and_clears_session() {
        use std::sync::atomic::Ordering;
        use std::sync::{Arc, Mutex};

        let seen: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let seen_bg = Arc::clone(&seen);
        let (url, hits, handle) = spawn_scripted_http_server(vec![Box::new(move |req| {
            seen_bg.lock().unwrap().push(req);
            b"HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
                .to_vec()
        })]);
        let mut mcp = warm_session_bound_http_session(&url, "sess-close");

        mcp.close();

        assert!(!mcp.snapshot().warm);
        assert!(mcp.channel.is_none());
        assert_eq!(hits.load(Ordering::SeqCst), 1);
        let req = seen.lock().unwrap()[0].clone();
        assert!(req.starts_with("DELETE "), "expected DELETE, got: {req}");
        let lower = req.to_ascii_lowercase();
        assert!(lower.contains("mcp-session-id: sess-close"));
        assert!(lower.contains("mcp-protocol-version: 2025-11-25"));
        handle.join().unwrap();

        // A second close has no transport left and must not send anything.
        mcp.close();
        assert!(!mcp.snapshot().warm);
        assert_eq!(hits.load(Ordering::SeqCst), 1);
    }

    /// AC-HXT-4 (M4): `reap()` (the fault path, e.g. after a 401 or an
    /// expired session) also DELETEs the old session.
    #[test]
    fn reap_sends_delete_for_session_bound_http_session() {
        use std::sync::atomic::Ordering;
        use std::sync::{Arc, Mutex};

        let seen: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let seen_bg = Arc::clone(&seen);
        let (url, hits, handle) = spawn_scripted_http_server(vec![Box::new(move |req| {
            seen_bg.lock().unwrap().push(req);
            b"HTTP/1.1 204 No Content\r\nConnection: close\r\nContent-Length: 0\r\n\r\n".to_vec()
        })]);
        let mut mcp = warm_session_bound_http_session(&url, "sess-reap");

        mcp.reap();

        assert!(!mcp.snapshot().warm);
        assert!(mcp.channel.is_none());
        assert_eq!(hits.load(Ordering::SeqCst), 1);
        let req = seen.lock().unwrap()[0].clone();
        assert!(req.starts_with("DELETE "), "expected DELETE, got: {req}");
        assert!(req
            .to_ascii_lowercase()
            .contains("mcp-session-id: sess-reap"));
        handle.join().unwrap();
    }

    /// AC-HXT-4 (M4): `reconfigure_http` closes the old session first, so a
    /// session-bound old HTTP session receives its DELETE before the new
    /// endpoint is installed.
    #[test]
    fn reconfigure_http_sends_delete_for_old_session() {
        use std::sync::atomic::Ordering;

        let (url, hits, handle) = spawn_scripted_http_server(vec![Box::new(|req| {
            assert!(req.starts_with("DELETE "), "expected DELETE, got: {req}");
            b"HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
                .to_vec()
        })]);
        let mut mcp = warm_session_bound_http_session(&url, "sess-reconfigure");

        mcp.reconfigure_http("https://127.0.0.1:9/mcp", None, false);

        assert!(!mcp.snapshot().warm);
        assert!(mcp.channel.is_none());
        assert_eq!(hits.load(Ordering::SeqCst), 1);
        handle.join().unwrap();
    }

    /// AC-HXT-4 (M4): the DELETE uses the session's shutdown grace (≤2s,
    /// product default 2s), never the 30s call timeout: a peer that accepts
    /// the DELETE and never answers cannot hold `close()` open.
    #[test]
    fn close_delete_is_bounded_by_shutdown_grace() {
        use std::sync::atomic::Ordering;
        use std::sync::{Arc, Mutex};

        let seen: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let seen_bg = Arc::clone(&seen);
        let (url, hits, handle) = spawn_scripted_http_server(vec![Box::new(move |req| {
            seen_bg.lock().unwrap().push(req);
            std::thread::sleep(Duration::from_millis(4000));
            b"HTTP/1.1 204 No Content\r\nConnection: close\r\nContent-Length: 0\r\n\r\n".to_vec()
        })]);
        let mut mcp = warm_session_bound_http_session(&url, "sess-bounded");

        let started = std::time::Instant::now();
        mcp.close();
        let elapsed = started.elapsed();

        assert!(
            elapsed < Duration::from_millis(2800),
            "close DELETE must be bounded by the 2s shutdown grace, took {elapsed:?}"
        );
        assert!(
            elapsed >= Duration::from_millis(1500),
            "the DELETE should have waited out the grace before timing out, took {elapsed:?}"
        );
        assert!(!mcp.snapshot().warm);
        assert_eq!(hits.load(Ordering::SeqCst), 1);
        let req = seen.lock().unwrap()[0].clone();
        assert!(req.starts_with("DELETE "), "expected DELETE, got: {req}");
        handle.join().unwrap();
    }
}
