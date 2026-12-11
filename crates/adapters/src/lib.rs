//! Adapter skeleton for CLI, API, and MCP connectors.
//!
//! First slice: placeholder only. No live adapters yet.

/// Marker that the adapters crate is linked.
pub fn skeleton_ready() -> bool {
    true
}

#[cfg(test)]
mod tests {
    #[test]
    fn skeleton_links() {
        assert!(super::skeleton_ready());
    }
}
