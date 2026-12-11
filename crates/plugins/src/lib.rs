//! Plugin host skeleton.
//!
//! First slice: placeholder only. Plugins run out-of-process later.

/// Marker that the plugins crate is linked.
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
