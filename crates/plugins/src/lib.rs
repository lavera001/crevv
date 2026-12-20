//! Plugin host skeleton.
//!
//! First slice: placeholder only. Plugins run out-of-process later.
//! The deterministic execution core lives in `exec` and is independently
//! testable without launching any real external binary.

pub mod exec;
pub mod topic_loop;
pub mod video_gen;

pub use exec::{
    build_command, execute_with, read_script_version, weekday_for_date, weekday_for_iso, ExecError,
    ScriptCommand, ScriptOutcome, Weekday,
};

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
