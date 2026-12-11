//! Synthetic MCP session.
//!
//! Responsible for a one-time local handshake and for serving later calls
//! from that same session.
//!
//! Not responsible for speaking to a real MCP server, opening a network
//! connection, or reading credentials.
//!
//! `ensure_handshake` records the handshake. `invoke` does not handshake, so
//! a timed call can reuse the session without counting handshake work.

use crate::{AdapterError, AdapterKind, SessionStats};

pub struct McpStub {
    session_id: u64,
    establishments: u64,
    calls: u64,
}

impl McpStub {
    pub fn new() -> Self {
        Self {
            session_id: 0,
            establishments: 0,
            calls: 0,
        }
    }

    pub fn snapshot(&self) -> SessionStats {
        SessionStats {
            kind: AdapterKind::Mcp,
            session_id: self.session_id,
            establishments: self.establishments,
            calls: self.calls,
            warm: self.establishments > 0,
            output: String::new(),
            pid: None,
            era: None,
            protocol_version: None,
        }
    }

    /// Complete the local handshake once. A second call keeps the same id.
    pub fn ensure_handshake(&mut self) {
        if self.establishments > 0 {
            return;
        }
        self.session_id = crate::next_session_id();
        self.establishments = 1;
    }

    /// Use the session that already completed handshake.
    pub fn invoke(&mut self, input: &str) -> Result<SessionStats, AdapterError> {
        if self.establishments == 0 {
            return Err(AdapterError::McpCold);
        }
        self.calls += 1;
        Ok(SessionStats {
            kind: AdapterKind::Mcp,
            session_id: self.session_id,
            establishments: self.establishments,
            calls: self.calls,
            warm: true,
            output: format!("mcp:{input}"),
            pid: None,
            era: None,
            protocol_version: None,
        })
    }
}

impl Default for McpStub {
    fn default() -> Self {
        Self::new()
    }
}
