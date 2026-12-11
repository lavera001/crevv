//! Adapter supervisor for the local core.
//!
//! Responsible for one synthetic CLI session and one synthetic MCP session.
//! Each session is started or handshaken once and then reused.
//!
//! Not responsible for real user CLIs, real MCP servers, credentials, network
//! connections, or the core's socket.
//!
//! Exists so the core can call a tool that is already running instead of
//! paying session startup on every request.

mod cli_stub;
mod mcp_stub;
mod session;
mod supervisor;

#[cfg(test)]
mod test_support;

pub use cli_stub::CliStub;
pub use mcp_stub::McpStub;
pub use supervisor::AdapterSupervisor;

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

/// Observable state of one stub session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionStats {
    pub kind: AdapterKind,
    pub session_id: u64,
    /// How many times this session has been started or handshaken.
    pub establishments: u64,
    pub calls: u64,
    pub warm: bool,
    pub output: String,
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum AdapterError {
    #[error("cli session is not started")]
    CliCold,
    #[error("mcp session has not completed handshake")]
    McpCold,
    #[error("cli session stopped")]
    CliStopped,
}
