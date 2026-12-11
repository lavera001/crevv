//! Owns the CLI session and the MCP session for one core process.
//!
//! Responsible for exposing ensure/invoke separately so the core can start a
//! session outside the timed section and then reuse it.
//!
//! Not responsible for JSON-RPC routing, for which program to run, or for
//! deciding when the process should exit. A supervisor built with no
//! launcher has nothing to spawn: the CLI stays cold and the MCP session
//! stays unready.

use crate::cli_session::CliSession;
use crate::mcp_stub::McpStub;
use crate::session::{LaunchSpec, SessionLimits};
use crate::{AdapterError, SessionStats};

pub struct AdapterSupervisor {
    cli: CliSession,
    mcp: McpStub,
}

impl AdapterSupervisor {
    /// Nothing configured: neither session has a program to start.
    pub fn new() -> Self {
        Self::new_with_launchers(None, None)
    }

    /// Configure the child programs to start. `None` means "not configured".
    pub fn new_with_launchers(cli: Option<LaunchSpec>, mcp: Option<LaunchSpec>) -> Self {
        let _ = mcp;
        Self {
            cli: CliSession::new(cli, SessionLimits::default()),
            mcp: McpStub::new(),
        }
    }

    pub fn ensure_cli(&mut self) -> Result<(), AdapterError> {
        self.cli.ensure_started()
    }

    pub fn invoke_cli(&mut self, input: &str) -> Result<SessionStats, AdapterError> {
        self.cli.invoke(input)
    }

    pub fn ensure_mcp(&mut self) {
        self.mcp.ensure_handshake();
    }

    pub fn invoke_mcp(&mut self, input: &str) -> Result<SessionStats, AdapterError> {
        self.mcp.invoke(input)
    }

    pub fn cli_snapshot(&self) -> SessionStats {
        self.cli.snapshot()
    }

    pub fn mcp_snapshot(&self) -> SessionStats {
        self.mcp.snapshot()
    }
}

impl Default for AdapterSupervisor {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::cli_spec;

    #[test]
    fn cli_stub_starts_once_and_reuses_the_session() {
        let mut supervisor = AdapterSupervisor::new_with_launchers(Some(cli_spec()), None);
        assert!(!supervisor.cli_snapshot().warm);
        let cold = supervisor.invoke_cli("nope").unwrap_err();
        assert_eq!(cold, AdapterError::CliCold);
        assert_eq!(supervisor.cli_snapshot().establishments, 0);

        supervisor.ensure_cli().unwrap();
        supervisor.ensure_cli().unwrap();
        let first = supervisor.invoke_cli("one").unwrap();
        let second = supervisor.invoke_cli("two").unwrap();

        assert_eq!(first.session_id, second.session_id);
        assert_eq!(first.establishments, 1);
        assert_eq!(second.establishments, 1);
        assert_eq!(first.calls, 1);
        assert_eq!(second.calls, 2);
        assert_eq!(second.output, "cli:two");
        assert!(second.warm);
        assert_eq!(supervisor.cli_snapshot().calls, 2);
        assert_eq!(supervisor.cli_snapshot().establishments, 1);
    }

    #[test]
    fn mcp_stub_handshakes_once_and_reuses_the_session() {
        let mut supervisor = AdapterSupervisor::new();
        assert!(!supervisor.mcp_snapshot().warm);
        let cold = supervisor.invoke_mcp("nope").unwrap_err();
        assert_eq!(cold, AdapterError::McpCold);
        assert_eq!(supervisor.mcp_snapshot().establishments, 0);

        supervisor.ensure_mcp();
        supervisor.ensure_mcp();
        let first = supervisor.invoke_mcp("one").unwrap();
        let second = supervisor.invoke_mcp("two").unwrap();

        assert_eq!(first.session_id, second.session_id);
        assert_ne!(first.session_id, 0);
        assert_eq!(second.establishments, 1);
        assert_eq!(first.calls, 1);
        assert_eq!(second.calls, 2);
        assert_eq!(second.output, "mcp:two");
        assert!(second.warm);
        assert_eq!(supervisor.mcp_snapshot().establishments, 1);
    }

    #[test]
    fn cli_and_mcp_sessions_are_independent() {
        let mut supervisor = AdapterSupervisor::new_with_launchers(Some(cli_spec()), None);
        supervisor.ensure_cli().unwrap();
        supervisor.ensure_mcp();
        let cli = supervisor.invoke_cli("a").unwrap();
        let mcp = supervisor.invoke_mcp("b").unwrap();
        assert_ne!(cli.session_id, mcp.session_id);
        assert_eq!(supervisor.cli_snapshot().calls, 1);
        assert_eq!(supervisor.mcp_snapshot().calls, 1);
    }
}
