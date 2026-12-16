//! Lightweight adapter probe for the `Your tools` cards.
//!
//! Responsible for mapping a configured tool's warm/cold state to the three
//! display statuses (`logged_in` / `logged_out` / `unreachable`) and for
//! stamping a `checked_at`. It reads only configuration and session snapshots;
//! it never opens a connection or touches an adapter session. That boundary is
//! deliberate: the session layer is a shared hot zone, and a probe must be
//! safe to call on every first screen without disturbing it.
//!
//! Not responsible for logging in — per handbook §2.7, login is always an
//! explicit user click. A `logged_out` status only renders a "connect" affordance.
//!
//! The three failure paths (timeout / rejected / protocol error) are modeled
//! as inputs to a pure classifier so they can be tested without spawning a
//! peer; the live probe supplies them from configuration and snapshot state.

use crate::adapter_config::{rfc3339_now, AdapterConfig};

/// Timeout budget for a probe, in seconds. Aligned with handbook §2.7 and the
/// approved spec (`adapter.probe` 超时 5s).
pub const PROBE_TIMEOUT_SECS: u64 = 5;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProbeStatus {
    LoggedIn,
    LoggedOut,
    Unreachable,
}

impl ProbeStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            ProbeStatus::LoggedIn => "logged_in",
            ProbeStatus::LoggedOut => "logged_out",
            ProbeStatus::Unreachable => "unreachable",
        }
    }
}

/// The reason a probe could not reach a usable state. Kept internal: it is
/// evidence/diagnostics, never a login trigger.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProbeFailure {
    /// No response within PROBE_TIMEOUT_SECS.
    Timeout,
    /// Peer or config refused (unauthorized / rejected).
    Rejected,
    /// Peer answered but the protocol was not understood.
    Protocol,
}

/// Classify a single tool from its configured presence, warm state, config
/// validity, and any observed failure. Pure so all three failure paths are
/// deterministically testable.
///
/// Precedence: a hard failure wins (unreachable), then unconfigured/invalid
/// config (unreachable), then warm (logged_in), else cold-but-configured
/// (logged_out).
pub fn classify(
    configured: bool,
    warm: bool,
    config_valid: bool,
    failure: Option<ProbeFailure>,
) -> ProbeStatus {
    if failure.is_some() {
        return ProbeStatus::Unreachable;
    }
    if !configured || !config_valid {
        return ProbeStatus::Unreachable;
    }
    if warm {
        ProbeStatus::LoggedIn
    } else {
        ProbeStatus::LoggedOut
    }
}

/// Look up a tool id in a loaded config. `cli` maps to the CLI engine slot;
/// `mcp:<name>` / a server id maps to the configured MCP server. Returns
/// `(configured, config_valid)` — a malformed server (both stdio and HTTP,
/// or neither) counts as invalid even if `load` let it through.
pub fn configured_state(config: &AdapterConfig, tool_id: &str) -> (bool, bool) {
    if tool_id == "cli" {
        let found = config.cli_engines.iter().any(|e| e.id == "cli");
        return (found, found);
    }
    if let Some(server) = config.mcp_servers.iter().find(|s| s.id == tool_id) {
        let has_command = server
            .command
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty());
        let has_url = server.url.as_deref().is_some_and(|s| !s.trim().is_empty());
        let valid = has_command ^ has_url; // exactly one transport
        return (true, valid);
    }
    (false, false)
}

/// Build the probe result object once a status is decided.
pub fn result_json(tool_id: &str, status: ProbeStatus) -> serde_json::Value {
    serde_json::json!({
        "status": status.as_str(),
        "checked_at": rfc3339_now(),
        "tool_id": tool_id,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adapter_config::{CliEngineEntry, McpServerEntry};

    fn cfg() -> AdapterConfig {
        AdapterConfig {
            version: 1,
            cli_engines: vec![CliEngineEntry {
                id: "cli".into(),
                name: "CLI".into(),
                command: "claude".into(),
                args: vec![],
            }],
            mcp_servers: vec![
                McpServerEntry {
                    id: "mcp:stdio".into(),
                    name: "stdio".into(),
                    command: Some("npx".into()),
                    args: vec![],
                    url: None,
                },
                McpServerEntry {
                    id: "mcp:broken".into(),
                    name: "broken".into(),
                    command: Some("npx".into()),
                    args: vec![],
                    url: Some("http://127.0.0.1/mcp".into()),
                },
            ],
        }
    }

    #[test]
    fn configured_and_warm_is_logged_in() {
        assert_eq!(classify(true, true, true, None), ProbeStatus::LoggedIn);
    }

    #[test]
    fn configured_but_cold_is_logged_out_not_unreachable() {
        assert_eq!(classify(true, false, true, None), ProbeStatus::LoggedOut);
    }

    #[test]
    fn unconfigured_is_unreachable() {
        assert_eq!(classify(false, false, true, None), ProbeStatus::Unreachable);
    }

    #[test]
    fn failure_path_timeout_is_unreachable() {
        assert_eq!(
            classify(true, true, true, Some(ProbeFailure::Timeout)),
            ProbeStatus::Unreachable
        );
    }

    #[test]
    fn failure_path_rejected_is_unreachable() {
        assert_eq!(
            classify(true, false, true, Some(ProbeFailure::Rejected)),
            ProbeStatus::Unreachable
        );
    }

    #[test]
    fn failure_path_protocol_is_unreachable() {
        assert_eq!(
            classify(true, true, true, Some(ProbeFailure::Protocol)),
            ProbeStatus::Unreachable
        );
    }

    #[test]
    fn configured_state_resolves_cli_and_mcp() {
        let c = cfg();
        assert_eq!(configured_state(&c, "cli"), (true, true));
        assert_eq!(configured_state(&c, "mcp:stdio"), (true, true));
        assert_eq!(configured_state(&c, "mcp:broken"), (true, false));
        assert_eq!(configured_state(&c, "mcp:missing"), (false, false));
    }

    #[test]
    fn status_strings_match_contract() {
        assert_eq!(ProbeStatus::LoggedIn.as_str(), "logged_in");
        assert_eq!(ProbeStatus::LoggedOut.as_str(), "logged_out");
        assert_eq!(ProbeStatus::Unreachable.as_str(), "unreachable");
        assert_eq!(PROBE_TIMEOUT_SECS, 5);
    }

    #[test]
    fn result_json_carries_all_contract_fields() {
        let value = result_json("cli", ProbeStatus::LoggedOut);
        assert_eq!(value["status"], "logged_out");
        assert_eq!(value["tool_id"], "cli");
        assert!(value["checked_at"].as_str().unwrap().ends_with('Z'));
    }
}
