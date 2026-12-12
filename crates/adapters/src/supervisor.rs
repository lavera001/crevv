//! Owns the CLI session and the MCP session for one core process.
//!
//! Responsible for exposing ensure/invoke separately so the core can start a
//! session outside the timed section and then reuse it, and for keeping both
//! sessions on real child processes.
//!
//! Not responsible for JSON-RPC routing, for which program to run, or for
//! deciding when the process should exit. A supervisor built with no
//! launcher has nothing to spawn: `ensure_cli` reports the CLI as cold and
//! `ensure_mcp` leaves the MCP session unready, so the next MCP call is
//! rejected as cold.

use crate::cli_session::CliSession;
use crate::mcp_session::McpSession;
use crate::session::{LaunchSpec, SessionLimits};
use crate::{AdapterError, SessionStats};

pub struct AdapterSupervisor {
    cli: CliSession,
    mcp: McpSession,
}

impl AdapterSupervisor {
    /// Nothing configured: neither session has a program to start.
    pub fn new() -> Self {
        Self::new_with_launchers(None, None)
    }

    /// Configure the child programs to start. `None` means "not configured".
    pub fn new_with_launchers(cli: Option<LaunchSpec>, mcp: Option<LaunchSpec>) -> Self {
        Self {
            cli: CliSession::new(cli, SessionLimits::default()),
            mcp: McpSession::new(mcp, SessionLimits::default()),
        }
    }

    pub fn ensure_cli(&mut self) -> Result<(), AdapterError> {
        self.cli.ensure_started()
    }

    pub fn invoke_cli(&mut self, input: &str) -> Result<SessionStats, AdapterError> {
        self.cli.invoke(input)
    }

    pub fn ensure_mcp(&mut self) {
        self.mcp.ensure();
    }

    pub fn invoke_mcp(&mut self, input: &str) -> Result<SessionStats, AdapterError> {
        self.mcp.invoke(input)
    }

    /// List the tools the MCP peer offers, without running one.
    ///
    /// Listing takes no input of its own; the parameter is here because the
    /// session methods share one call shape, and callers pass the request's
    /// `input` (empty when it has none).
    pub fn list_mcp(&mut self, _input: &str) -> Result<SessionStats, AdapterError> {
        self.mcp.list()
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
    use crate::mcp_session::McpEra;
    use crate::test_support::{cli_spec, mcp_spec, steady_limits};

    /// The call the fixture answers with a fixed success result.
    const ECHO_CALL: &str = r#"{"name":"echo","arguments":{}}"#;

    // The three cases below kept their historic names so the regression trail
    // stays readable. They used to drive in-process stand-ins; they now drive
    // real child processes, with the same assertions except where a real peer
    // decides the payload (MCP `output` is the peer's own tool result).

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
        let pid = second.pid.expect("cli child pid");
        assert_ne!(pid, std::process::id());
    }

    #[test]
    fn mcp_stub_handshakes_once_and_reuses_the_session() {
        let mut supervisor = AdapterSupervisor::new_with_launchers(None, Some(mcp_spec("modern")));
        // `new_with_launchers` installs the product deadlines, and the probe
        // is only two seconds: on a loaded machine a fresh child can still be
        // waiting to be scheduled when it expires, which would read as "this
        // peer is not modern". Widen the test's own deadlines only.
        supervisor.mcp.set_limits(steady_limits());
        assert!(!supervisor.mcp_snapshot().warm);
        let cold = supervisor.invoke_mcp(ECHO_CALL).unwrap_err();
        assert_eq!(cold, AdapterError::McpCold);
        assert_eq!(supervisor.mcp_snapshot().establishments, 0);

        supervisor.ensure_mcp();
        supervisor.ensure_mcp();
        let first = supervisor.invoke_mcp(ECHO_CALL).unwrap();
        let second = supervisor.invoke_mcp(ECHO_CALL).unwrap();

        assert_eq!(first.session_id, second.session_id);
        assert_ne!(first.session_id, 0);
        assert_eq!(second.establishments, 1);
        assert_eq!(first.calls, 1);
        assert_eq!(second.calls, 2);
        assert_eq!(second.era, Some(McpEra::Modern));
        assert!(second.output.contains("echo"));
        assert!(second.warm);
        assert_eq!(supervisor.mcp_snapshot().establishments, 1);
        let pid = second.pid.expect("mcp child pid");
        assert_ne!(pid, std::process::id());
    }

    /// AC-CALL-1: `list_mcp` reuses the session and does not count as a call.
    #[test]
    fn mcp_list_mcp_lists_without_counting_a_call() {
        let mut supervisor = AdapterSupervisor::new_with_launchers(None, Some(mcp_spec("modern")));
        supervisor.mcp.set_limits(steady_limits());
        assert_eq!(supervisor.list_mcp("").unwrap_err(), AdapterError::McpCold);
        assert_eq!(supervisor.mcp_snapshot().establishments, 0);

        supervisor.ensure_mcp();
        let first = supervisor.list_mcp("").expect("a warm listing");
        let second = supervisor.list_mcp("").expect("a second listing");
        assert_eq!(first.session_id, second.session_id);
        assert_eq!(second.establishments, 1);
        assert_eq!(second.calls, 0, "listing is not a business call");
        assert!(second.warm);
        assert!(second.output.contains("echo"));
        assert_eq!(supervisor.mcp_snapshot().calls, 0);
    }

    #[test]
    fn cli_and_mcp_sessions_are_independent() {
        let mut supervisor =
            AdapterSupervisor::new_with_launchers(Some(cli_spec()), Some(mcp_spec("modern")));
        // Same reason as above: this case needs the MCP peer to answer, so it
        // cannot be judged with a probe deadline that expires while the child
        // is still starting.
        supervisor.mcp.set_limits(steady_limits());
        supervisor.ensure_cli().unwrap();
        supervisor.ensure_mcp();
        let cli = supervisor.invoke_cli("a").unwrap();
        let mcp = supervisor.invoke_mcp(ECHO_CALL).unwrap();
        assert_ne!(cli.session_id, mcp.session_id);
        assert_eq!(supervisor.cli_snapshot().calls, 1);
        assert_eq!(supervisor.mcp_snapshot().calls, 1);
    }
}
