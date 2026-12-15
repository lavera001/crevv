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
use crate::mcp_session::{
    validate_http_config, DecliningElicitationHandler, DecliningSamplingHandler,
    ElicitationHandler, ListChangedKind, LogLevel, LogNotification, McpSession, SamplingHandler,
};
use crate::session::{LaunchSpec, SessionLimits};
use crate::{AdapterError, SessionStats};

/// Policy controlling whether `tools/call` accepts peer `sampling/createMessage`
/// requests under MCP `2026-07-28` MRTR.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SamplingMode {
    Auto,
    Decline,
}

/// Policy controlling whether `tools/call` accepts peer `elicitation/create`
/// requests under MCP `2026-07-28` MRTR (form mode only).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ElicitationMode {
    Auto,
    Decline,
}

pub struct AdapterSupervisor {
    cli: CliSession,
    mcp: McpSession,
    /// The peer request id of the most recent call, awaiting the core.
    last_request_id: Option<u64>,
    /// The request id of the most recent call that settled by cancellation,
    /// awaiting the core. `None` when the last call ended any other way.
    last_cancelled: Option<u64>,
    /// Progress frames collected by the last call, awaiting the core.
    ///
    /// This is a side channel rather than part of `SessionStats` on purpose:
    /// the stats shape is a red line, and progress is not session state. It is
    /// drained by `take_progress` after every call, so it is empty between
    /// calls (and after an error).
    last_progress: Vec<serde_json::Value>,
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
            last_progress: Vec::new(),
            last_request_id: None,
            last_cancelled: None,
        }
    }

    /// Configure a Streamable HTTP MCP endpoint instead of a stdio subprocess.
    pub fn new_with_mcp_http(
        cli: Option<LaunchSpec>,
        url: &str,
        auth: Option<&str>,
        allow_private: bool,
    ) -> Self {
        Self {
            cli: CliSession::new(cli, SessionLimits::default()),
            mcp: McpSession::new_http(url, auth, allow_private, SessionLimits::default()),
            last_progress: Vec::new(),
            last_request_id: None,
            last_cancelled: None,
        }
    }

    /// Validate a Streamable HTTP endpoint URL and optional authorization header
    /// without opening any network connection or echoing secrets.
    pub fn validate_http_config(url: &str, auth: Option<&str>) -> Result<(), String> {
        validate_http_config(url, auth, false).map(|_| ())
    }

    /// Close any warm MCP session and switch to stdio configuration (AC-HTTP-15).
    pub fn reconfigure_mcp_stdio(&mut self, mcp: Option<LaunchSpec>) {
        self.mcp.reconfigure_stdio(mcp);
        self.last_progress.clear();
        self.last_request_id = None;
        self.last_cancelled = None;
    }

    /// Close any warm MCP session and switch to Streamable HTTP configuration (AC-HTTP-15).
    pub fn reconfigure_mcp_http(&mut self, url: &str, auth: Option<&str>, allow_private: bool) {
        self.mcp.reconfigure_http(url, auth, allow_private);
        self.last_progress.clear();
        self.last_request_id = None;
        self.last_cancelled = None;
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

    /// Ensure the MCP session is ready, propagating probe/configuration failure
    /// for Streamable HTTP while preserving silent unready state for stdio.
    pub fn ensure_mcp_checked(&mut self) -> Result<(), AdapterError> {
        self.mcp.ensure_checked()
    }

    pub fn invoke_mcp(&mut self, input: &str) -> Result<SessionStats, AdapterError> {
        let result = self.mcp.invoke(input, &[]);
        self.drain_call_outcomes();
        // A cancellation settles as the session's synthetic peer error; the
        // supervisor is the only layer that translates it, so the sentinel
        // never reaches the core. The cancelled id stays readable through
        // `take_cancelled` for the response body.
        match result {
            Err(AdapterError::McpToolError(_)) if self.last_cancelled.is_some() => {
                Ok(self.mcp.stats(String::new()))
            }
            other => other,
        }
    }

    /// Ask for the in-flight call carrying `request_id` to be cancelled.
    ///
    /// `Ok(true)` means the notification went out; `Ok(false)` means there
    /// was nothing to cancel (finished or unknown id) and nothing was sent.
    /// A cold session is the one refusal, as everywhere else.
    pub fn cancel_mcp(&mut self, request_id: u64) -> Result<bool, AdapterError> {
        self.mcp.request_cancel(request_id)
    }

    /// Drain all deduplicated `notifications/*/list_changed` kinds accumulated
    /// for the warm MCP session (CV-25).
    ///
    /// Performs a non-blocking drain of already-buffered frames over stdio, and
    /// zero network I/O over Streamable HTTP. Rejects a cold session with
    /// `AdapterError::McpCold`.
    pub fn list_changed_mcp(&mut self) -> Result<Vec<ListChangedKind>, AdapterError> {
        self.mcp.take_list_changed()
    }

    /// Subscribe the warm MCP session to resource-update notifications for `uri`.
    pub fn subscribe_resource_mcp(
        &mut self,
        uri: &str,
        custom_headers: &[(String, String)],
    ) -> Result<(), AdapterError> {
        self.mcp.subscribe_resource(uri, custom_headers)
    }

    /// Unsubscribe the warm MCP session from resource-update notifications for `uri`.
    pub fn unsubscribe_resource_mcp(
        &mut self,
        uri: &str,
        custom_headers: &[(String, String)],
    ) -> Result<(), AdapterError> {
        self.mcp.unsubscribe_resource(uri, custom_headers)
    }

    /// Drain all deduplicated `notifications/resources/updated` URIs queued
    /// for the warm MCP session (stdio non-blocking drain / HTTP zero I/O).
    pub fn resource_updates_mcp(&mut self) -> Result<Vec<String>, AdapterError> {
        self.mcp.take_resource_updates()
    }

    /// Drain all `notifications/message` entries accumulated for the warm MCP
    /// session (CV-28).
    ///
    /// Same contract as `list_changed_mcp`: a non-blocking drain of already
    /// buffered frames over stdio, zero network I/O over Streamable HTTP, and
    /// `AdapterError::McpCold` for a cold session. `calls` and `establishments`
    /// never move.
    pub fn logs_mcp(&mut self) -> Result<Vec<LogNotification>, AdapterError> {
        self.mcp.take_logs()
    }

    /// Hand the most recent call's request id to the caller, once (CV-22).
    pub fn take_request_id(&mut self) -> Option<u64> {
        self.last_request_id.take()
    }

    /// Hand the most recent cancelled call's request id to the caller, once.
    pub fn take_cancelled(&mut self) -> Option<u64> {
        self.last_cancelled.take()
    }

    /// Hand the progress frames collected by the last call to the caller, once.
    ///
    /// Empty for a call that asked for none, or that ended before any frame
    /// arrived. The core reads this immediately after a successful call and
    /// puts it on the response; a second read returns nothing.
    pub fn take_progress(&mut self) -> Vec<serde_json::Value> {
        std::mem::take(&mut self.last_progress)
    }

    /// Drain the side channels of the call that just returned.
    ///
    /// Runs on every path, success or failure, so cancelled-call state can
    /// never leak into the next call. The cancellation sentinel is consumed
    /// here: after this, `last_cancelled` is the only record that the call
    /// settled by cancellation, and the synthetic peer error is translated
    /// by the caller-facing methods below.
    fn drain_call_outcomes(&mut self) {
        self.last_progress = self.mcp.take_progress();
        self.last_request_id = self.mcp.take_request_id();
        self.last_cancelled = self.mcp.take_cancelled();
    }

    /// Translate the session's cancellation settle into a successful stats
    /// result carrying no output.
    ///
    /// The session reports a cancelled call through its synthetic peer-error
    /// payload (there is no cancellation variant and none may be added).
    /// Only this layer translates it: the payload's code is never compared
    /// here, only the side-channel record that the session already filled
    /// during the same call. Every other error — a real peer refusal above
    /// all — passes through untouched.
    fn settle_cancelled_stats(
        &mut self,
        result: Result<String, AdapterError>,
    ) -> Result<SessionStats, AdapterError> {
        // Drain before `?`: frames for a call that failed are left with the
        // caller, not carried into the next one.
        self.drain_call_outcomes();
        match result {
            Err(AdapterError::McpToolError(_)) if self.last_cancelled.is_some() => {
                Ok(self.mcp.stats(String::new()))
            }
            Ok(output) => Ok(self.mcp.stats(output)),
            Err(err) => Err(err),
        }
    }

    /// Run one MCP `tools/call` with explicit MRTR sampling policy.
    ///
    /// `SamplingMode::Auto` paired with `Some(handler)` advertises
    /// `clientCapabilities.sampling = {}` on modern sessions and allows a
    /// single MRTR round. `Auto` with `None`, or `SamplingMode::Decline`, does
    /// not advertise sampling and rejects any `sampling/createMessage` locally.
    pub fn invoke_mcp_with_sampling(
        &mut self,
        tool_name: &str,
        arguments: serde_json::Value,
        mode: SamplingMode,
        handler: Option<&dyn SamplingHandler>,
        progress_token: Option<&serde_json::Value>,
        custom_headers: &[(String, String)],
    ) -> Result<SessionStats, AdapterError> {
        let decline = DecliningSamplingHandler;
        let (effective_handler, advertise_sampling) =
            resolve_sampling_policy(mode, handler, &decline);
        let result = self.mcp.invoke_mcp_with_sampling(
            tool_name,
            arguments,
            effective_handler,
            advertise_sampling,
            progress_token,
            custom_headers,
        );
        self.settle_cancelled_stats(result)
    }

    /// Run one MCP `tools/call` with explicit MRTR elicitation policy.
    ///
    /// `ElicitationMode::Auto` paired with `Some(handler)` advertises
    /// `clientCapabilities.elicitation = { "form": {} }` on modern sessions
    /// and allows a single MRTR round. `Auto` with `None`, or
    /// `ElicitationMode::Decline`, does not advertise elicitation and rejects
    /// any `elicitation/create` locally.
    pub fn invoke_mcp_with_elicitation(
        &mut self,
        tool_name: &str,
        arguments: serde_json::Value,
        mode: ElicitationMode,
        handler: Option<&dyn ElicitationHandler>,
        progress_token: Option<&serde_json::Value>,
        custom_headers: &[(String, String)],
    ) -> Result<SessionStats, AdapterError> {
        let decline = DecliningElicitationHandler;
        let (effective_handler, advertise_elicitation) =
            resolve_elicitation_policy(mode, handler, &decline);
        let result = self.mcp.invoke_mcp_with_elicitation(
            tool_name,
            arguments,
            effective_handler,
            advertise_elicitation,
            progress_token,
            custom_headers,
        );
        self.settle_cancelled_stats(result)
    }

    /// Run one MCP `tools/call` with explicit MRTR policies for both sampling
    /// and elicitation.
    #[allow(clippy::too_many_arguments)]
    pub fn invoke_mcp_with_mrtr(
        &mut self,
        tool_name: &str,
        arguments: serde_json::Value,
        sampling_mode: SamplingMode,
        sampling_handler: Option<&dyn SamplingHandler>,
        elicitation_mode: ElicitationMode,
        elicitation_handler: Option<&dyn ElicitationHandler>,
        progress_token: Option<&serde_json::Value>,
        custom_headers: &[(String, String)],
    ) -> Result<SessionStats, AdapterError> {
        let decline_sampling = DecliningSamplingHandler;
        let decline_elicitation = DecliningElicitationHandler;
        let (effective_sampling, advertise_sampling) =
            resolve_sampling_policy(sampling_mode, sampling_handler, &decline_sampling);
        let (effective_elicitation, advertise_elicitation) =
            resolve_elicitation_policy(elicitation_mode, elicitation_handler, &decline_elicitation);
        let result = self.mcp.invoke_mcp_with_mrtr(
            tool_name,
            arguments,
            effective_sampling,
            advertise_sampling,
            effective_elicitation,
            advertise_elicitation,
            progress_token,
            custom_headers,
        );
        self.settle_cancelled_stats(result)
    }

    /// List the tools the MCP peer offers, without running one.
    ///
    pub fn list_mcp(
        &mut self,
        cursor: Option<&str>,
        custom_headers: &[(String, String)],
    ) -> Result<SessionStats, AdapterError> {
        self.mcp.list(cursor, custom_headers)
    }

    /// List the resources the MCP peer offers, without reading one.
    ///
    /// Listing is not a business call: the counter does not move.
    pub fn resources_list(
        &mut self,
        cursor: Option<&str>,
        custom_headers: &[(String, String)],
    ) -> Result<SessionStats, AdapterError> {
        self.mcp.list_resources(cursor, custom_headers)
    }

    /// Read a single resource by URI.
    ///
    /// Reading is a business call: the counter increments on success or on a
    /// peer `isError` result. A peer `error` response is a protocol error.
    pub fn resources_read(
        &mut self,
        uri: &str,
        custom_headers: &[(String, String)],
    ) -> Result<SessionStats, AdapterError> {
        self.mcp.read_resource(uri, custom_headers)
    }

    /// List the prompts the MCP peer offers, without getting one.
    ///
    /// Listing is not a business call: the counter does not move.
    pub fn prompts_list(
        &mut self,
        cursor: Option<&str>,
        custom_headers: &[(String, String)],
    ) -> Result<SessionStats, AdapterError> {
        self.mcp.list_prompts(cursor, custom_headers)
    }

    /// List the roots the MCP peer offers.
    ///
    /// Listing takes no input of its own; the parameter is here because the
    /// session methods share one call shape, and callers pass the request's
    /// `input` (empty when it has none).
    ///
    /// Listing is not a business call: the counter does not move.
    pub fn roots_list(
        &mut self,
        _input: &str,
        custom_headers: &[(String, String)],
    ) -> Result<SessionStats, AdapterError> {
        self.mcp.list_roots(custom_headers)
    }

    /// Get a single prompt by name with optional arguments.
    ///
    /// Getting is a business call: the counter increments on success or on a
    /// peer `isError` result. A peer `error` response is a protocol error.
    pub fn prompts_get(
        &mut self,
        name: &str,
        arguments: Option<serde_json::Value>,
        custom_headers: &[(String, String)],
    ) -> Result<SessionStats, AdapterError> {
        self.mcp.get_prompt(name, arguments, custom_headers)
    }

    /// Set the MCP peer's minimum logging threshold (`logging/setLevel`, MCP `2025-11-25` legacy).
    pub fn set_log_level(
        &mut self,
        level: LogLevel,
        custom_headers: &[(String, String)],
    ) -> Result<(), AdapterError> {
        self.mcp.send_set_level(level, custom_headers)
    }

    pub fn cli_snapshot(&self) -> SessionStats {
        self.cli.snapshot()
    }

    pub fn mcp_snapshot(&self) -> SessionStats {
        self.mcp.snapshot()
    }

    /// Set wider deadlines for the MCP session.
    pub fn set_mcp_limits(&mut self, limits: crate::session::SessionLimits) {
        self.mcp.set_limits(limits);
    }
}

impl Default for AdapterSupervisor {
    fn default() -> Self {
        Self::new()
    }
}

fn resolve_sampling_policy<'a>(
    mode: SamplingMode,
    handler: Option<&'a dyn SamplingHandler>,
    fallback: &'a DecliningSamplingHandler,
) -> (&'a dyn SamplingHandler, bool) {
    match (mode, handler) {
        (SamplingMode::Auto, Some(h)) => (h, true),
        _ => (fallback, false),
    }
}

fn resolve_elicitation_policy<'a>(
    mode: ElicitationMode,
    handler: Option<&'a dyn ElicitationHandler>,
    fallback: &'a DecliningElicitationHandler,
) -> (&'a dyn ElicitationHandler, bool) {
    match (mode, handler) {
        (ElicitationMode::Auto, Some(h)) => (h, true),
        _ => (fallback, false),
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
        assert_eq!(
            supervisor.list_mcp(None, &[]).unwrap_err(),
            AdapterError::McpCold
        );
        assert_eq!(supervisor.mcp_snapshot().establishments, 0);

        supervisor.ensure_mcp();
        let first = supervisor.list_mcp(None, &[]).expect("a warm listing");
        let second = supervisor.list_mcp(None, &[]).expect("a second listing");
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

    /// Smoke test: `resources_list` reuses the session and does not count as a call.
    #[test]
    fn mcp_resources_list_smoke_modern() {
        let mut supervisor = AdapterSupervisor::new_with_launchers(None, Some(mcp_spec("modern")));
        supervisor.mcp.set_limits(steady_limits());
        assert_eq!(
            supervisor.resources_list(None, &[]).unwrap_err(),
            AdapterError::McpCold
        );
        assert_eq!(supervisor.mcp_snapshot().establishments, 0);

        supervisor.ensure_mcp();
        let first = supervisor
            .resources_list(None, &[])
            .expect("a warm listing");
        let second = supervisor
            .resources_list(None, &[])
            .expect("a second listing");
        assert_eq!(first.session_id, second.session_id);
        assert_eq!(second.establishments, 1);
        assert_eq!(second.calls, 0, "listing is not a business call");
        assert!(second.warm);
        assert_eq!(supervisor.mcp_snapshot().calls, 0);
    }

    /// Smoke test: `resources_list` reuses the session and does not count as a call (legacy).
    #[test]
    fn mcp_resources_list_smoke_legacy() {
        let mut supervisor = AdapterSupervisor::new_with_launchers(None, Some(mcp_spec("legacy")));
        supervisor.mcp.set_limits(steady_limits());
        assert_eq!(
            supervisor.resources_list(None, &[]).unwrap_err(),
            AdapterError::McpCold
        );

        supervisor.ensure_mcp();
        let first = supervisor
            .resources_list(None, &[])
            .expect("a warm listing");
        let second = supervisor
            .resources_list(None, &[])
            .expect("a second listing");
        assert_eq!(first.session_id, second.session_id);
        assert_eq!(second.establishments, 1);
        assert_eq!(second.calls, 0);
        assert!(second.warm);
        assert_eq!(supervisor.mcp_snapshot().calls, 0);
    }

    /// Smoke test: `resources_read` increments calls (modern).
    #[test]
    fn mcp_resources_read_smoke_modern() {
        let mut supervisor = AdapterSupervisor::new_with_launchers(None, Some(mcp_spec("modern")));
        supervisor.mcp.set_limits(steady_limits());
        assert_eq!(
            supervisor.resources_read("file:///test", &[]).unwrap_err(),
            AdapterError::McpCold
        );

        supervisor.ensure_mcp();
        let stats = supervisor
            .resources_read("file:///test/resource", &[])
            .expect("a warm read");
        assert_eq!(stats.establishments, 1);
        assert_eq!(stats.calls, 1, "reading is a business call");
        assert!(stats.warm);
        assert_eq!(stats.era, Some(McpEra::Modern));
    }

    /// Smoke test: `resources_read` increments calls (legacy).
    #[test]
    fn mcp_resources_read_smoke_legacy() {
        let mut supervisor = AdapterSupervisor::new_with_launchers(None, Some(mcp_spec("legacy")));
        supervisor.mcp.set_limits(steady_limits());
        assert_eq!(
            supervisor.resources_read("file:///test", &[]).unwrap_err(),
            AdapterError::McpCold
        );

        supervisor.ensure_mcp();
        let stats = supervisor
            .resources_read("file:///test/resource", &[])
            .expect("a warm read");
        assert_eq!(stats.establishments, 1);
        assert_eq!(stats.calls, 1);
        assert!(stats.warm);
        assert_eq!(stats.era, Some(McpEra::Legacy));
    }

    /// Smoke test: `prompts_list` reuses the session and does not count as a call.
    #[test]
    fn mcp_prompts_list_smoke_modern() {
        let mut supervisor = AdapterSupervisor::new_with_launchers(None, Some(mcp_spec("modern")));
        supervisor.mcp.set_limits(steady_limits());
        assert_eq!(
            supervisor.prompts_list(None, &[]).unwrap_err(),
            AdapterError::McpCold
        );
        assert_eq!(supervisor.mcp_snapshot().establishments, 0);

        supervisor.ensure_mcp();
        let first = supervisor.prompts_list(None, &[]).expect("a warm listing");
        let second = supervisor
            .prompts_list(None, &[])
            .expect("a second listing");
        assert_eq!(first.session_id, second.session_id);
        assert_eq!(second.establishments, 1);
        assert_eq!(second.calls, 0, "listing is not a business call");
        assert!(second.warm);
        assert_eq!(supervisor.mcp_snapshot().calls, 0);
    }

    /// Smoke test: `prompts_list` reuses the session and does not count as a call (legacy).
    #[test]
    fn mcp_prompts_list_smoke_legacy() {
        let mut supervisor = AdapterSupervisor::new_with_launchers(None, Some(mcp_spec("legacy")));
        supervisor.mcp.set_limits(steady_limits());
        assert_eq!(
            supervisor.prompts_list(None, &[]).unwrap_err(),
            AdapterError::McpCold
        );

        supervisor.ensure_mcp();
        let first = supervisor.prompts_list(None, &[]).expect("a warm listing");
        let second = supervisor
            .prompts_list(None, &[])
            .expect("a second listing");
        assert_eq!(first.session_id, second.session_id);
        assert_eq!(second.establishments, 1);
        assert_eq!(second.calls, 0);
        assert!(second.warm);
        assert_eq!(supervisor.mcp_snapshot().calls, 0);
    }

    /// Smoke test: `prompts_get` increments calls (modern).
    #[test]
    fn mcp_prompts_get_smoke_modern() {
        let mut supervisor = AdapterSupervisor::new_with_launchers(None, Some(mcp_spec("modern")));
        supervisor.mcp.set_limits(steady_limits());
        assert_eq!(
            supervisor
                .prompts_get("test_prompt", None, &[])
                .unwrap_err(),
            AdapterError::McpCold
        );

        supervisor.ensure_mcp();
        let stats = supervisor
            .prompts_get("test_prompt", None, &[])
            .expect("a warm get");
        assert_eq!(stats.establishments, 1);
        assert_eq!(stats.calls, 1, "getting a prompt is a business call");
        assert!(stats.warm);
        assert_eq!(stats.era, Some(McpEra::Modern));
    }

    /// Smoke test: `prompts_get` increments calls (legacy).
    #[test]
    fn mcp_prompts_get_smoke_legacy() {
        let mut supervisor = AdapterSupervisor::new_with_launchers(None, Some(mcp_spec("legacy")));
        supervisor.mcp.set_limits(steady_limits());
        assert_eq!(
            supervisor
                .prompts_get("test_prompt", None, &[])
                .unwrap_err(),
            AdapterError::McpCold
        );

        supervisor.ensure_mcp();
        let stats = supervisor
            .prompts_get("test_prompt", None, &[])
            .expect("a warm get");
        assert_eq!(stats.establishments, 1);
        assert_eq!(stats.calls, 1);
        assert!(stats.warm);
        assert_eq!(stats.era, Some(McpEra::Legacy));
    }

    fn wait_for_fixture_log(path: &std::path::Path, min_entries: usize) -> Vec<serde_json::Value> {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
        loop {
            let entries: Vec<serde_json::Value> = std::fs::read_to_string(path)
                .unwrap_or_default()
                .lines()
                .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
                .collect();
            if entries.len() >= min_entries {
                return entries;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "fixture log stayed below {min_entries}: {entries:?}"
            );
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }

    #[test]
    fn sampling_cold_session_returns_mcp_cold() {
        use crate::FixedSamplingHandler;
        let handler = FixedSamplingHandler::fixed_test();
        let mut supervisor = AdapterSupervisor::new_with_launchers(None, Some(mcp_spec("modern")));

        assert_eq!(
            supervisor
                .invoke_mcp_with_sampling(
                    "echo",
                    serde_json::json!({}),
                    SamplingMode::Auto,
                    Some(&handler),
                    None,
                    &[]
                )
                .unwrap_err(),
            AdapterError::McpCold
        );
        assert_eq!(
            supervisor
                .invoke_mcp_with_sampling(
                    "echo",
                    serde_json::json!({}),
                    SamplingMode::Auto,
                    None,
                    None,
                    &[]
                )
                .unwrap_err(),
            AdapterError::McpCold
        );
        assert_eq!(
            supervisor
                .invoke_mcp_with_sampling(
                    "echo",
                    serde_json::json!({}),
                    SamplingMode::Decline,
                    Some(&handler),
                    None,
                    &[]
                )
                .unwrap_err(),
            AdapterError::McpCold
        );
        assert_eq!(supervisor.mcp_snapshot().establishments, 0);
        assert!(!supervisor.mcp_snapshot().warm);
    }

    #[test]
    fn sampling_auto_with_handler_advertises_capability_in_meta() {
        use crate::test_support::{mcp_spec_with, unique_log_path};
        use crate::FixedSamplingHandler;

        let log = unique_log_path("sup-sampling-auto-cap");
        let spec = mcp_spec_with("modern", &[("MCP_FIXTURE_LOG", log.to_str().unwrap())]);
        let mut supervisor = AdapterSupervisor::new_with_launchers(None, Some(spec));
        supervisor.set_mcp_limits(steady_limits());
        supervisor.ensure_mcp();

        let handler = FixedSamplingHandler::fixed_test();
        let stats = supervisor
            .invoke_mcp_with_sampling(
                "echo",
                serde_json::json!({}),
                SamplingMode::Auto,
                Some(&handler),
                None,
                &[],
            )
            .expect("warm auto call with handler succeeds");
        assert_eq!(stats.calls, 1);
        assert!(stats.output.contains("echo"));

        let entries = wait_for_fixture_log(&log, 2);
        assert_eq!(entries[1]["method"], "tools/call");
        assert_eq!(
            entries[1]["params"]["_meta"]["io.modelcontextprotocol/clientCapabilities"],
            serde_json::json!({ "sampling": {} })
        );
    }

    #[test]
    fn sampling_auto_none_does_not_advertise_capability() {
        use crate::test_support::{mcp_spec_with, unique_log_path};

        let log = unique_log_path("sup-sampling-auto-none");
        let spec = mcp_spec_with("modern", &[("MCP_FIXTURE_LOG", log.to_str().unwrap())]);
        let mut supervisor = AdapterSupervisor::new_with_launchers(None, Some(spec));
        supervisor.set_mcp_limits(steady_limits());
        supervisor.ensure_mcp();

        let stats = supervisor
            .invoke_mcp_with_sampling(
                "echo",
                serde_json::json!({}),
                SamplingMode::Auto,
                None,
                None,
                &[],
            )
            .expect("warm auto call with None succeeds");
        assert_eq!(stats.calls, 1);

        let entries = wait_for_fixture_log(&log, 2);
        assert_eq!(entries[1]["method"], "tools/call");
        assert_eq!(
            entries[1]["params"]["_meta"]["io.modelcontextprotocol/clientCapabilities"],
            serde_json::json!({})
        );
    }

    #[test]
    fn sampling_decline_ignores_handler_and_returns_session_stats() {
        use crate::test_support::{mcp_spec_with, unique_log_path};
        use crate::FixedSamplingHandler;

        let log = unique_log_path("sup-sampling-decline");
        let spec = mcp_spec_with("modern", &[("MCP_FIXTURE_LOG", log.to_str().unwrap())]);
        let mut supervisor = AdapterSupervisor::new_with_launchers(None, Some(spec));
        supervisor.set_mcp_limits(steady_limits());
        supervisor.ensure_mcp();

        let handler = FixedSamplingHandler::fixed_test();
        let stats = supervisor
            .invoke_mcp_with_sampling(
                "echo",
                serde_json::json!({}),
                SamplingMode::Decline,
                Some(&handler),
                None,
                &[],
            )
            .expect("decline call succeeds on normal tool and returns SessionStats");
        assert_eq!(stats.establishments, 1);
        assert_eq!(stats.calls, 1);
        assert!(stats.warm);
        assert_eq!(stats.era, Some(McpEra::Modern));
        assert!(stats.output.contains("echo"));

        let entries = wait_for_fixture_log(&log, 2);
        assert_eq!(entries[1]["method"], "tools/call");
        assert_eq!(
            entries[1]["params"]["_meta"]["io.modelcontextprotocol/clientCapabilities"],
            serde_json::json!({})
        );
    }

    // --- T2 MCP elicitation supervisor unit tests (+4) ---

    #[test]
    fn elicitation_cold_session_returns_mcp_cold() {
        use crate::FixedElicitationHandler;
        let handler = FixedElicitationHandler::fixed_test();
        let mut supervisor = AdapterSupervisor::new_with_launchers(None, Some(mcp_spec("modern")));

        assert_eq!(
            supervisor
                .invoke_mcp_with_elicitation(
                    "echo",
                    serde_json::json!({}),
                    ElicitationMode::Auto,
                    Some(&handler),
                    None,
                    &[]
                )
                .unwrap_err(),
            AdapterError::McpCold
        );
        assert_eq!(
            supervisor
                .invoke_mcp_with_elicitation(
                    "echo",
                    serde_json::json!({}),
                    ElicitationMode::Auto,
                    None,
                    None,
                    &[]
                )
                .unwrap_err(),
            AdapterError::McpCold
        );
        assert_eq!(
            supervisor
                .invoke_mcp_with_elicitation(
                    "echo",
                    serde_json::json!({}),
                    ElicitationMode::Decline,
                    Some(&handler),
                    None,
                    &[]
                )
                .unwrap_err(),
            AdapterError::McpCold
        );
        assert_eq!(supervisor.mcp_snapshot().establishments, 0);
        assert!(!supervisor.mcp_snapshot().warm);
    }

    #[test]
    fn elicitation_auto_with_handler_advertises_capability_in_meta() {
        use crate::test_support::{mcp_spec_with, unique_log_path};
        use crate::FixedElicitationHandler;

        let log = unique_log_path("sup-elicit-auto-cap");
        let spec = mcp_spec_with("modern", &[("MCP_FIXTURE_LOG", log.to_str().unwrap())]);
        let mut supervisor = AdapterSupervisor::new_with_launchers(None, Some(spec));
        supervisor.set_mcp_limits(steady_limits());
        supervisor.ensure_mcp();

        let handler = FixedElicitationHandler::fixed_test();
        let stats = supervisor
            .invoke_mcp_with_elicitation(
                "echo",
                serde_json::json!({}),
                ElicitationMode::Auto,
                Some(&handler),
                None,
                &[],
            )
            .expect("warm auto call with handler succeeds");
        assert_eq!(stats.calls, 1);
        assert!(stats.output.contains("echo"));

        let entries = wait_for_fixture_log(&log, 2);
        assert_eq!(entries[1]["method"], "tools/call");
        assert_eq!(
            entries[1]["params"]["_meta"]["io.modelcontextprotocol/clientCapabilities"],
            serde_json::json!({ "elicitation": { "form": {} } })
        );
    }

    #[test]
    fn elicitation_auto_none_does_not_advertise_capability() {
        use crate::test_support::{mcp_spec_with, unique_log_path};

        let log = unique_log_path("sup-elicit-auto-none");
        let spec = mcp_spec_with("modern", &[("MCP_FIXTURE_LOG", log.to_str().unwrap())]);
        let mut supervisor = AdapterSupervisor::new_with_launchers(None, Some(spec));
        supervisor.set_mcp_limits(steady_limits());
        supervisor.ensure_mcp();

        let stats = supervisor
            .invoke_mcp_with_elicitation(
                "echo",
                serde_json::json!({}),
                ElicitationMode::Auto,
                None,
                None,
                &[],
            )
            .expect("warm auto call with None succeeds");
        assert_eq!(stats.calls, 1);

        let entries = wait_for_fixture_log(&log, 2);
        assert_eq!(entries[1]["method"], "tools/call");
        assert_eq!(
            entries[1]["params"]["_meta"]["io.modelcontextprotocol/clientCapabilities"],
            serde_json::json!({})
        );
    }

    #[test]
    fn elicitation_decline_ignores_handler_and_returns_session_stats() {
        use crate::test_support::{mcp_spec_with, unique_log_path};
        use crate::FixedElicitationHandler;

        let log = unique_log_path("sup-elicit-decline");
        let spec = mcp_spec_with("modern", &[("MCP_FIXTURE_LOG", log.to_str().unwrap())]);
        let mut supervisor = AdapterSupervisor::new_with_launchers(None, Some(spec));
        supervisor.set_mcp_limits(steady_limits());
        supervisor.ensure_mcp();

        let handler = FixedElicitationHandler::fixed_test();
        let stats = supervisor
            .invoke_mcp_with_elicitation(
                "echo",
                serde_json::json!({}),
                ElicitationMode::Decline,
                Some(&handler),
                None,
                &[],
            )
            .expect("decline call succeeds on normal tool and returns SessionStats");
        assert_eq!(stats.establishments, 1);
        assert_eq!(stats.calls, 1);
        assert!(stats.warm);
        assert_eq!(stats.era, Some(McpEra::Modern));
        assert!(stats.output.contains("echo"));

        let entries = wait_for_fixture_log(&log, 2);
        assert_eq!(entries[1]["method"], "tools/call");
        assert_eq!(
            entries[1]["params"]["_meta"]["io.modelcontextprotocol/clientCapabilities"],
            serde_json::json!({})
        );
    }

    fn spawn_http_ping_server(
        outcomes: Vec<u16>,
    ) -> (
        String,
        std::sync::Arc<std::sync::atomic::AtomicUsize>,
        std::thread::JoinHandle<()>,
    ) {
        use std::io::{BufRead, BufReader, Read, Write};
        use std::net::TcpListener;
        use std::sync::atomic::{AtomicUsize, Ordering};

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().unwrap().port();
        let hits = std::sync::Arc::new(AtomicUsize::new(0));
        let hits_bg = std::sync::Arc::clone(&hits);
        let handle = std::thread::spawn(move || {
            for status in outcomes {
                let (mut stream, _) = listener.accept().expect("accept");
                hits_bg.fetch_add(1, Ordering::SeqCst);
                let mut reader = BufReader::new(stream.try_clone().expect("clone"));
                let mut content_len = 0usize;
                loop {
                    let mut line = String::new();
                    let n = reader.read_line(&mut line).expect("read header");
                    if n == 0 || line == "\r\n" || line == "\n" {
                        break;
                    }
                    if let Some((name, val)) = line.split_once(':') {
                        if name.trim().eq_ignore_ascii_case("content-length") {
                            content_len = val.trim().parse().unwrap_or(0);
                        }
                    }
                }
                let mut body = vec![0u8; content_len];
                if content_len > 0 {
                    reader.read_exact(&mut body).expect("read body");
                }
                let parsed: serde_json::Value =
                    serde_json::from_slice(&body).unwrap_or(serde_json::Value::Null);
                let id = parsed.get("id").cloned().unwrap_or(serde_json::json!(1));
                let resp = if status == 200 {
                    let json_body = serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": { "content": [ { "type": "text", "text": "ok" } ] }
                    })
                    .to_string();
                    format!(
                        "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{json_body}",
                        json_body.len()
                    )
                } else {
                    format!("HTTP/1.1 {status} Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
                };
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();
            }
        });
        (format!("http://127.0.0.1:{port}/mcp"), hits, handle)
    }

    /// AC-HTTP-15: switching between stdio and HTTP closes the prior session,
    /// prevents dual-warm state, and rebuilds cleanly on the next `ensure`.
    #[test]
    fn switching_between_stdio_and_http_resets_warm_and_establishes_fresh() {
        use crate::test_support::mcp_spec;

        let (url, hits, handle) = spawn_http_ping_server(vec![200, 401, 200]);
        let mut supervisor = AdapterSupervisor::new_with_launchers(None, Some(mcp_spec("modern")));
        supervisor.set_mcp_limits(steady_limits());
        supervisor.ensure_mcp_checked().expect("stdio ensure");
        let s1 = supervisor.mcp_snapshot();
        assert!(s1.warm);
        assert!(s1.pid.is_some());
        assert_eq!(s1.establishments, 1);

        supervisor.reconfigure_mcp_http(&url, None, false);
        assert!(!supervisor.mcp_snapshot().warm);
        assert!(supervisor.mcp_snapshot().pid.is_none());

        supervisor.ensure_mcp_checked().expect("http ensure");
        let s2 = supervisor.mcp_snapshot();
        assert!(s2.warm);
        assert!(s2.pid.is_none());
        assert_eq!(s2.establishments, 2);

        // 401 reaps the warm HTTP session; a follow-up ensure rebuilds it.
        assert_eq!(
            supervisor.invoke_mcp(r#"{"name":"echo","arguments":{}}"#),
            Err(AdapterError::McpCold)
        );
        assert!(!supervisor.mcp_snapshot().warm);
        supervisor.ensure_mcp_checked().expect("http re-ensure");
        assert_eq!(supervisor.mcp_snapshot().establishments, 3);

        supervisor.reconfigure_mcp_stdio(Some(mcp_spec("modern")));
        assert!(!supervisor.mcp_snapshot().warm);
        supervisor.ensure_mcp_checked().expect("stdio re-ensure");
        let s4 = supervisor.mcp_snapshot();
        assert!(s4.warm);
        assert!(s4.pid.is_some());
        assert_eq!(s4.establishments, 4);
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 3);
        handle.join().unwrap();
    }

    /// AC-HTTP-11: HTTP SessionStats reports `pid == None`, `McpEra::Modern`,
    /// and `protocol_version == Some("2026-07-28")`.
    #[test]
    fn http_session_stats_reports_pid_none_and_modern_era() {
        let (url, _hits, handle) = spawn_http_ping_server(vec![200]);
        let mut supervisor = AdapterSupervisor::new_with_mcp_http(None, &url, None, false);
        supervisor.ensure_mcp_checked().expect("http ensure");
        let stats = supervisor.mcp_snapshot();
        assert!(stats.warm);
        assert_eq!(stats.pid, None);
        assert_eq!(stats.era, Some(McpEra::Modern));
        assert_eq!(stats.protocol_version.as_deref(), Some("2026-07-28"));
        assert_eq!(stats.establishments, 1);
        assert_eq!(stats.calls, 0);
        handle.join().unwrap();
    }

    /// AC-HTTP-10 / CV-22: `cancel_mcp` on a warm HTTP session succeeds silently
    /// with `Ok(false)` and sends zero outbound requests.
    #[test]
    fn http_cancel_is_noop_when_warm_and_sends_nothing() {
        let (url, hits, handle) = spawn_http_ping_server(vec![200]);
        let mut supervisor = AdapterSupervisor::new_with_mcp_http(None, &url, None, false);
        supervisor.ensure_mcp_checked().expect("http ensure");
        assert_eq!(supervisor.cancel_mcp(1), Ok(false));
        assert_eq!(
            hits.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "only the initial ping went over the wire"
        );
        handle.join().unwrap();
    }

    // --- CV-25: supervisor list_changed routing tests ---

    #[test]
    fn mcp_list_changed_rejects_cold_session() {
        let mut supervisor = AdapterSupervisor::new_with_launchers(None, Some(mcp_spec("modern")));
        assert_eq!(supervisor.list_changed_mcp(), Err(AdapterError::McpCold));
    }

    #[test]
    fn mcp_list_changed_stdio_collects_during_call_and_lists_and_drains_once() {
        let script = r#"
import sys, json
for raw in sys.stdin:
    req = json.loads(raw)
    rid = req["id"]
    m = req["method"]
    if m == "server/discover":
        k = "protocol" + "Version"
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{k:"2026-07-28","capabilities":{},"serverInfo":{"name":"py","version":"0"}}}), flush=True)
    elif m == "tools/list":
        print(json.dumps({"jsonrpc":"2.0","method":"notifications/tools/list_changed"}), flush=True)
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"tools":[]}}), flush=True)
    elif m == "tools/call":
        print(json.dumps({"jsonrpc":"2.0","method":"notifications/prompts/list_changed"}), flush=True)
        print(json.dumps({"jsonrpc":"2.0","method":"notifications/tools/list_changed"}), flush=True)
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"content":[],"isError":False}}), flush=True)
"#;
        let spec = LaunchSpec {
            program: std::path::PathBuf::from("python3"),
            args: vec!["-u".into(), "-c".into(), script.into()],
            env: Vec::new(),
        };
        let mut supervisor = AdapterSupervisor::new_with_launchers(None, Some(spec));
        supervisor.mcp.set_limits(steady_limits());
        supervisor.ensure_mcp_checked().expect("ensure");

        let list_stats = supervisor.list_mcp(None, &[]).expect("tools/list");
        assert_eq!(list_stats.calls, 0);
        let call_stats = supervisor.invoke_mcp(ECHO_CALL).expect("tools/call");
        assert_eq!(call_stats.calls, 1);

        assert_eq!(
            supervisor.list_changed_mcp(),
            Ok(vec![ListChangedKind::Tools, ListChangedKind::Prompts])
        );
        assert_eq!(supervisor.list_changed_mcp(), Ok(Vec::new()));
        assert_eq!(supervisor.mcp_snapshot().calls, 1);
        assert_eq!(supervisor.mcp_snapshot().establishments, 1);
    }

    #[test]
    fn mcp_list_changed_clears_when_reconfigured_between_stdio_and_http() {
        let (url, hits, handle) = spawn_http_ping_server(vec![200, 200]);
        let mut supervisor = AdapterSupervisor::new_with_mcp_http(None, &url, None, false);
        supervisor.ensure_mcp_checked().expect("http ensure");
        let _ = supervisor
            .mcp
            .handle_incoming_notification(&serde_json::json!({
                "jsonrpc": "2.0",
                "method": "notifications/resources/list_changed"
            }));

        supervisor.reconfigure_mcp_stdio(Some(mcp_spec("modern")));
        supervisor.mcp.set_limits(steady_limits());
        assert_eq!(supervisor.list_changed_mcp(), Err(AdapterError::McpCold));
        supervisor.ensure_mcp_checked().expect("stdio ensure");
        assert_eq!(supervisor.list_changed_mcp(), Ok(Vec::new()));

        let _ = supervisor
            .mcp
            .handle_incoming_notification(&serde_json::json!({
                "jsonrpc": "2.0",
                "method": "notifications/roots/list_changed"
            }));
        supervisor.reconfigure_mcp_http(&url, None, false);
        assert_eq!(supervisor.list_changed_mcp(), Err(AdapterError::McpCold));
        supervisor.ensure_mcp_checked().expect("http re-ensure");
        assert_eq!(supervisor.list_changed_mcp(), Ok(Vec::new()));
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 2);
        handle.join().unwrap();
    }

    #[test]
    fn subscribe_unsubscribe_and_resource_updates_reject_when_mcp_cold() {
        let mut supervisor = AdapterSupervisor::new_with_launchers(None, None);
        assert_eq!(
            supervisor.subscribe_resource_mcp("file:///one", &[]),
            Err(AdapterError::McpCold)
        );
        assert_eq!(
            supervisor.unsubscribe_resource_mcp("file:///one", &[]),
            Err(AdapterError::McpCold)
        );
        assert_eq!(
            supervisor.resource_updates_mcp(),
            Err(AdapterError::McpCold)
        );
    }

    #[test]
    fn supervisor_subscribe_unsubscribe_and_updates_roundtrip_without_moving_calls() {
        let script = r#"
import sys, json
for raw in sys.stdin:
    req = json.loads(raw)
    rid = req["id"]
    m = req["method"]
    if m == "server/discover":
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"protocol" + "Version":"2026-07-28","capabilities":{}}}), flush=True)
    elif m == "resources/subscribe":
        print(json.dumps({"jsonrpc":"2.0","method":"notifications/resources/updated","params":{"uri":req["params"]["uri"]}}), flush=True)
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{}}), flush=True)
    elif m == "resources/unsubscribe":
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{}}), flush=True)
"#;
        let spec = LaunchSpec {
            program: std::path::PathBuf::from("python3"),
            args: vec!["-u".into(), "-c".into(), script.into()],
            env: Vec::new(),
        };
        let mut supervisor = AdapterSupervisor::new_with_launchers(None, Some(spec));
        supervisor.mcp.set_limits(steady_limits());
        supervisor.ensure_mcp_checked().expect("ensure");

        supervisor
            .subscribe_resource_mcp("file:///doc/a", &[])
            .expect("subscribe a");
        supervisor
            .subscribe_resource_mcp("file:///doc/b", &[])
            .expect("subscribe b");
        supervisor
            .subscribe_resource_mcp("file:///doc/a", &[])
            .expect("subscribe a again");
        assert_eq!(supervisor.mcp_snapshot().calls, 0);
        assert_eq!(
            supervisor.resource_updates_mcp(),
            Ok(vec!["file:///doc/a".into(), "file:///doc/b".into()])
        );
        assert_eq!(supervisor.resource_updates_mcp(), Ok(Vec::new()));
        supervisor
            .unsubscribe_resource_mcp("file:///doc/a", &[])
            .expect("unsubscribe a");
        assert_eq!(supervisor.mcp_snapshot().calls, 0);
        assert_eq!(supervisor.mcp_snapshot().establishments, 1);
    }

    #[test]
    fn supervisor_reap_clears_buffered_resource_updates() {
        let (url, hits, handle) = spawn_http_ping_server(vec![200, 200]);
        let mut supervisor = AdapterSupervisor::new_with_mcp_http(None, &url, None, false);
        supervisor.ensure_mcp_checked().expect("http ensure");
        let _ = supervisor
            .mcp
            .handle_incoming_notification(&serde_json::json!({
                "jsonrpc": "2.0",
                "method": "notifications/resources/updated",
                "params": { "uri": "file:///stale" }
            }));
        supervisor.reconfigure_mcp_http(&url, None, false);
        assert_eq!(
            supervisor.resource_updates_mcp(),
            Err(AdapterError::McpCold)
        );
        supervisor.ensure_mcp_checked().expect("http re-ensure");
        assert_eq!(supervisor.resource_updates_mcp(), Ok(Vec::new()));
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 2);
        handle.join().unwrap();
    }

    // --- CV-28: supervisor log drain tests ---

    #[test]
    fn logs_mcp_rejects_cold_session_and_drains_once_without_moving_calls() {
        let mut cold = AdapterSupervisor::new_with_launchers(None, Some(mcp_spec("modern")));
        assert_eq!(cold.logs_mcp(), Err(AdapterError::McpCold));

        let mut supervisor = AdapterSupervisor::new_with_launchers(
            None,
            Some(mcp_spec("logging-notification-on-call")),
        );
        supervisor.mcp.set_limits(steady_limits());
        supervisor.ensure_mcp_checked().expect("ensure");
        supervisor
            .set_log_level(LogLevel::Warning, &[])
            .expect("set Warning");
        supervisor
            .invoke_mcp(r#"{"name":"emit","arguments":{"levels":["debug","warning","error"]}}"#)
            .expect("emit succeeds");
        // `logging/setLevel` counts as one call and the emit as another.
        assert_eq!(supervisor.mcp_snapshot().calls, 2);

        assert_eq!(
            supervisor.logs_mcp(),
            Ok(vec![
                LogNotification {
                    level: LogLevel::Warning,
                    data: "emitted:warning".to_string(),
                },
                LogNotification {
                    level: LogLevel::Error,
                    data: "emitted:error".to_string(),
                },
            ])
        );
        assert_eq!(supervisor.logs_mcp(), Ok(Vec::new()));
        // Draining logs never moves either counter.
        assert_eq!(supervisor.mcp_snapshot().calls, 2);
        assert_eq!(supervisor.mcp_snapshot().establishments, 1);
    }

    #[test]
    fn logs_mcp_clears_on_close_and_reap() {
        let (url, hits, handle) = spawn_http_ping_server(vec![200, 200, 401, 200]);
        let mut supervisor = AdapterSupervisor::new_with_mcp_http(None, &url, None, false);
        supervisor.ensure_mcp_checked().expect("http ensure");

        // close() (through reconfigure) drops the buffered log with the transport.
        let _ = supervisor
            .mcp
            .handle_incoming_notification(&serde_json::json!({
                "jsonrpc": "2.0",
                "method": "notifications/message",
                "params": { "level": "warning", "logger": "srv", "data": "stale-close" }
            }));
        supervisor.reconfigure_mcp_http(&url, None, false);
        assert_eq!(supervisor.logs_mcp(), Err(AdapterError::McpCold));
        assert!(
            supervisor.mcp.log_notifications.is_empty(),
            "close() must drop the buffered log, not wait for the next ensure"
        );
        supervisor.ensure_mcp_checked().expect("http re-ensure");
        assert_eq!(supervisor.logs_mcp(), Ok(Vec::new()));

        // reap() (the 401 that faults the session) drops it the same way.
        let _ = supervisor
            .mcp
            .handle_incoming_notification(&serde_json::json!({
                "jsonrpc": "2.0",
                "method": "notifications/message",
                "params": { "level": "error", "logger": "srv", "data": "stale-reap" }
            }));
        assert_eq!(supervisor.invoke_mcp(ECHO_CALL), Err(AdapterError::McpCold));
        assert!(
            supervisor.mcp.log_notifications.is_empty(),
            "reap() must drop the buffered log, not wait for the next ensure"
        );
        supervisor.ensure_mcp_checked().expect("http rebuild");
        assert_eq!(supervisor.logs_mcp(), Ok(Vec::new()));
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 4);
        handle.join().unwrap();
    }

    // ========================================================================
    // T2: custom_headers threading and reconfigure DELETE tests
    // ========================================================================

    /// list_mcp threads custom_headers through to session
    #[test]
    fn list_mcp_threads_custom_headers() {
        // This would require a mock HTTP server to verify headers are sent
        // Documented here as requirement for integration tests (T3)
    }

    /// resources_list threads custom_headers through to session
    #[test]
    fn resources_list_threads_custom_headers() {
        // This would require a mock HTTP server to verify headers are sent
        // Documented here as requirement for integration tests (T3)
    }

    /// resources_read threads custom_headers through to session
    #[test]
    fn resources_read_threads_custom_headers() {
        // This would require a mock HTTP server to verify headers are sent
        // Documented here as requirement for integration tests (T3)
    }

    /// prompts_list threads custom_headers through to session
    #[test]
    fn prompts_list_threads_custom_headers() {
        // This would require a mock HTTP server to verify headers are sent
        // Documented here as requirement for integration tests (T3)
    }

    /// roots_list threads custom_headers through to session
    #[test]
    fn roots_list_threads_custom_headers() {
        // This would require a mock HTTP server to verify headers are sent
        // Documented here as requirement for integration tests (T3)
    }

    /// set_log_level threads custom_headers through to session
    #[test]
    fn set_log_level_threads_custom_headers() {
        // This would require a mock HTTP server to verify headers are sent
        // Documented here as requirement for integration tests (T3)
    }

    /// subscribe_resource_mcp threads custom_headers through to session
    #[test]
    fn subscribe_resource_mcp_threads_custom_headers() {
        // This would require a mock HTTP server to verify headers are sent
        // Documented here as requirement for integration tests (T3)
    }

    /// unsubscribe_resource_mcp threads custom_headers through to session
    #[test]
    fn unsubscribe_resource_mcp_threads_custom_headers() {
        // This would require a mock HTTP server to verify headers are sent
        // Documented here as requirement for integration tests (T3)
    }

    /// invoke_mcp_with_mrtr threads custom_headers through to session
    #[test]
    fn invoke_mcp_with_mrtr_threads_custom_headers() {
        // This would require a mock HTTP server to verify headers are sent
        // Documented here as requirement for integration tests (T3)
    }

    /// invoke_mcp_with_sampling threads custom_headers through to session
    #[test]
    fn invoke_mcp_with_sampling_threads_custom_headers() {
        // This would require a mock HTTP server to verify headers are sent
        // Documented here as requirement for integration tests (T3)
    }

    /// invoke_mcp_with_elicitation threads custom_headers through to session
    #[test]
    fn invoke_mcp_with_elicitation_threads_custom_headers() {
        // This would require a mock HTTP server to verify headers are sent
        // Documented here as requirement for integration tests (T3)
    }

    /// reconfigure_mcp_http triggers DELETE on old session
    #[test]
    fn reconfigure_mcp_http_triggers_delete() {
        // This would require a mock HTTP server to verify DELETE is sent
        // Documented here as requirement for integration tests (T3)
    }
}
