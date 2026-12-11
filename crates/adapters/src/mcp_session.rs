//! MCP stdio session with dual-era support.
//!
//! Responsible for one protocol-era probe per session, for choosing the
//! newest version both sides support, for falling back to the `2025-11-25`
//! `initialize` handshake, and for sending one `tools/list` per call.
//!
//! Not responsible for MCP transports other than stdio, for OAuth, for
//! `tools/call` semantics, or for which child program to start.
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
    /// Business calls are a later card; this step needs one judgement that
    /// every server is expected to answer.
    pub(crate) fn invoke(&mut self, _input: &str) -> Result<SessionStats, AdapterError> {
        if self.session.is_none() || self.era.is_none() {
            return Err(AdapterError::McpCold);
        }
        let session = self.session.as_mut().expect("session checked above");
        let id = crate::next_session_id();
        let params = match self.era {
            Some(McpEra::Modern) => serde_json::json!({
                "_meta": {
                    "protocolVersion": self
                        .protocol_version
                        .clone()
                        .unwrap_or_else(|| SUPPORTED_MCP_VERSIONS[0].to_string()),
                },
            }),
            _ => serde_json::json!({}),
        };
        let request = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "tools/list",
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
        self.calls += 1;
        Ok(SessionStats {
            kind: AdapterKind::Mcp,
            session_id: self.session_id,
            establishments: self.establishments,
            calls: self.calls,
            warm: true,
            output: result_text(&reply),
            pid: self.pid,
            era: self.era,
            protocol_version: self.protocol_version.clone(),
        })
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
            "params": { "_meta": { "protocolVersion": SUPPORTED_MCP_VERSIONS[0] } },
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
            "params": { "_meta": { "protocolVersion": chosen } },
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
        mcp_spec, mcp_spec_with, unique_log_path, unique_pid_path, wait_for_pid_file,
    };
    use std::path::PathBuf;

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

    fn limits(probe: Duration, call: Duration) -> SessionLimits {
        SessionLimits {
            probe,
            call,
            shutdown: Duration::from_secs(2),
        }
    }

    fn log_lines(path: &PathBuf) -> Vec<String> {
        std::fs::read_to_string(path)
            .unwrap_or_default()
            .lines()
            .map(str::to_string)
            .collect()
    }

    /// The peer logs a method when it reads the line, so wait for the count
    /// instead of sleeping a fixed time.
    fn wait_for_log(path: &PathBuf, expected: usize) -> Vec<String> {
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        loop {
            let lines = log_lines(path);
            if lines.len() >= expected {
                return lines;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "peer log stayed at {:?}",
                lines
            );
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn mcp_probe_selects_modern() {
        let (launch, pid_file, log) = spec("modern", "modern");
        let mut mcp = McpSession::new(Some(launch), SessionLimits::default());
        mcp.ensure();

        let snapshot = mcp.snapshot();
        assert_eq!(snapshot.era, Some(McpEra::Modern));
        assert_eq!(snapshot.protocol_version.as_deref(), Some("2026-07-28"));
        assert!(snapshot.warm);
        assert_eq!(snapshot.establishments, 1);
        let pid = snapshot.pid.expect("pid after establish");
        assert_eq!(Some(pid), Some(wait_for_pid_file(&pid_file)));
        assert_ne!(pid, std::process::id());

        let lines = wait_for_log(&log, 1);
        assert_eq!(lines.first().map(String::as_str), Some("server/discover"));
        assert!(!lines.iter().any(|line| line == "initialize"));
    }

    #[test]
    fn mcp_retries_unsupported_version() {
        let (launch, _pid_file, log) = spec("unsupported", "unsupported");
        let mut mcp = McpSession::new(Some(launch), SessionLimits::default());
        mcp.ensure();

        let snapshot = mcp.snapshot();
        assert_eq!(snapshot.era, Some(McpEra::Modern));
        // The peer answers only when the retried version is on its list, so a
        // successful retry is itself the check that the version was legal.
        assert_eq!(snapshot.protocol_version.as_deref(), Some("2025-11-25"));
        let lines = wait_for_log(&log, 2);
        assert_eq!(lines, vec!["server/discover", "server/discover"]);
        assert!(!lines.iter().any(|line| line == "initialize"));
    }

    #[test]
    fn mcp_falls_back_to_initialize() {
        let (launch, _pid_file, log) = spec("legacy", "legacy");
        let mut mcp = McpSession::new(Some(launch), SessionLimits::default());
        mcp.ensure();

        let snapshot = mcp.snapshot();
        assert_eq!(snapshot.era, Some(McpEra::Legacy));
        assert_eq!(snapshot.protocol_version.as_deref(), Some("2025-11-25"));
        assert!(snapshot.warm);
        let lines = wait_for_log(&log, 3);
        assert_eq!(
            lines,
            vec!["server/discover", "initialize", "notifications/initialized"]
        );
    }

    #[test]
    fn mcp_falls_back_when_probe_silent() {
        let (launch, _pid_file, log) = spec("silent", "silent");
        let mut mcp = McpSession::new(
            Some(launch),
            limits(Duration::from_millis(200), Duration::from_millis(200)),
        );
        let started = std::time::Instant::now();
        mcp.ensure();
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "a silent peer must not hang ensure"
        );

        // This peer never answers, so the session cannot be established; what
        // matters is that the probe timed out and the legacy handshake was
        // actually attempted.
        let lines = wait_for_log(&log, 2);
        assert_eq!(lines.first().map(String::as_str), Some("server/discover"));
        assert!(lines.iter().any(|line| line == "initialize"));
        assert!(!mcp.snapshot().warm);
    }

    #[test]
    fn mcp_probes_once_per_session() {
        let (launch, _pid_file, log) = spec("modern", "once");
        let mut mcp = McpSession::new(Some(launch), SessionLimits::default());
        mcp.ensure();
        mcp.ensure();
        let first = mcp.invoke("one").unwrap();
        let second = mcp.invoke("two").unwrap();

        assert_eq!(first.establishments, 1);
        assert_eq!(second.calls, 2);
        assert!(second.output.contains("echo"));
        let lines = wait_for_log(&log, 3);
        let probes = lines
            .iter()
            .filter(|line| *line == "server/discover" || *line == "initialize")
            .count();
        assert_eq!(probes, 1, "the era must be probed exactly once");
        assert_eq!(
            lines.iter().filter(|line| *line == "tools/list").count(),
            2,
            "each call goes out as tools/list"
        );
    }

    #[test]
    fn mcp_invokes_tools_list_in_legacy_era() {
        let (launch, _pid_file, log) = spec("legacy", "legacy-call");
        let mut mcp = McpSession::new(Some(launch), SessionLimits::default());
        mcp.ensure();
        let stats = mcp.invoke("one").expect("legacy call");

        assert_eq!(stats.era, Some(McpEra::Legacy));
        assert_eq!(stats.calls, 1);
        assert_eq!(stats.establishments, 1);
        assert!(stats.output.contains("echo"));
        let lines = wait_for_log(&log, 4);
        assert_eq!(
            lines,
            vec![
                "server/discover",
                "initialize",
                "notifications/initialized",
                "tools/list"
            ]
        );
    }

    #[test]
    fn mcp_rejects_cold_call() {
        let mut mcp = McpSession::new(Some(mcp_spec("modern")), SessionLimits::default());
        assert_eq!(mcp.invoke("nope").unwrap_err(), AdapterError::McpCold);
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
        assert_eq!(mcp.invoke("nope").unwrap_err(), AdapterError::McpCold);
        assert_eq!(mcp.snapshot().establishments, 0);
        assert!(!mcp.snapshot().warm);
    }

    #[test]
    fn ensure_failure_leaves_no_child() {
        let (launch, pid_file, _log) = spec("silent", "fail");
        let mut mcp = McpSession::new(
            Some(launch),
            limits(Duration::from_millis(200), Duration::from_millis(200)),
        );
        mcp.ensure();

        let snapshot = mcp.snapshot();
        assert!(!snapshot.warm);
        assert_eq!(snapshot.establishments, 0);
        assert_eq!(snapshot.pid, None);
        let spawned = wait_for_pid_file(&pid_file);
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
}
