//! Adapter supervisor for the local core.
//!
//! Responsible for one CLI session and one MCP session, each backed by a real
//! child process on the machine. Each session is started (CLI) or negotiated
//! (MCP) once and then reused.
//!
//! Not responsible for a third-party CLI's private call format, for MCP
//! transports other than stdio, for credentials, or for the core's socket.
//! Connecting a user's own CLI still needs a shim, which this crate does not
//! ship yet: it only speaks this product's line protocol and MCP stdio.
//!
//! Exists so the core can call a tool that is already running instead of
//! paying session startup on every request.

mod cli_session;
mod mcp_session;
mod session;
mod supervisor;

#[cfg(test)]
mod test_support;

pub use mcp_session::{
    build_public_https_agent, build_public_https_agent_with_lookup, is_ip_allowed, parse_mcp_call_input,
    resolve_public_host_443, validate_mcp_headers, validate_public_url_443,
    DecliningElicitationHandler, DecliningSamplingHandler, DnsLookup, ElicitAction,
    ElicitRequestParams, ElicitResult, ElicitationHandler, ElicitationHandlerError,
    FailingElicitationHandler, FailingSamplingHandler, FixedElicitationHandler,
    FixedSamplingHandler, InputRequiredResult, ListChangedKind, LogLevel, LogNotification,
    McpCallRequest, McpEra, ModelHint, ModelPreferences, PinnedDnsResolver, Root,
    RootNotification, RootsListChangedParams, RootsListParams, RootsListResult, SamplingContent,
    SamplingCreateMessageParams, SamplingCreateMessageRequest, SamplingCreateMessageResponse,
    SamplingHandler, SamplingHandlerError, SamplingMessage, SamplingMessageContent,
    SUPPORTED_MCP_VERSIONS,
};
pub use session::{LaunchSpec, SessionLimits};
pub use supervisor::{AdapterSupervisor, ElicitationMode, SamplingMode};

use std::sync::atomic::{AtomicU64, Ordering};

use thiserror::Error;

static NEXT_SESSION: AtomicU64 = AtomicU64::new(1);

pub(crate) fn next_session_id() -> u64 {
    NEXT_SESSION.fetch_add(1, Ordering::Relaxed)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AdapterKind {
    Cli,
    Mcp,
}

/// Observable state of one adapter session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionStats {
    pub kind: AdapterKind,
    pub session_id: u64,
    /// How many times this session has been established successfully.
    pub establishments: u64,
    pub calls: u64,
    pub warm: bool,
    pub output: String,
    /// Operating-system pid of the child backing this session, when one runs.
    pub pid: Option<u32>,
    /// Which MCP protocol era the session settled on (`None` for CLI and for
    /// a session that is not ready).
    pub era: Option<McpEra>,
    /// The MCP protocol version this session agreed on, when it is ready.
    pub protocol_version: Option<String>,
}

/// Why a session operation failed.
///
/// `PartialEq` only: the fourth variant carries the peer's own error object,
/// and `serde_json::Value` has no `Eq`. Nothing compares errors by identity,
/// so dropping `Eq` changes no behaviour.
#[derive(Debug, Error, PartialEq)]
pub enum AdapterError {
    #[error("cli session is not started")]
    CliCold,
    #[error("mcp session has not completed handshake")]
    McpCold,
    #[error("cli session stopped")]
    CliStopped,
    /// The peer answered a business call with a JSON-RPC `error` frame.
    ///
    /// The payload is the peer's own `{code, message, data}` object, kept
    /// verbatim so the caller can see what the peer actually said.
    #[error("mcp peer rejected the call")]
    McpToolError(serde_json::Value),
}
