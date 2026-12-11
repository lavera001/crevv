//! Test-only helpers: where the fixture peers live and how to launch them.
//!
//! This module exists only in test builds. Production code never reads a
//! fixture name; it only knows the environment names and `LaunchSpec` values
//! it is handed.

use std::path::PathBuf;

use crate::session::LaunchSpec;

/// Find a fixture peer next to the test executable's `target/<profile>` dir.
///
/// Panics with every path it tried when the peer is missing: a missing peer
/// must fail the test, never be skipped and never be replaced by another
/// program.
pub(crate) fn fixture_path(name: &str) -> PathBuf {
    let mut tried = Vec::new();
    let mut dir = std::env::current_exe()
        .expect("test executable path")
        .parent()
        .map(PathBuf::from)
        .expect("test executable parent");
    for _ in 0..8 {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return candidate;
        }
        tried.push(candidate);
        if !dir.pop() {
            break;
        }
    }
    panic!("fixture {name} not found; tried {tried:?}; run `cargo build --workspace` first");
}

pub(crate) fn cli_spec() -> LaunchSpec {
    LaunchSpec {
        program: fixture_path("cli-fixture"),
        args: Vec::new(),
        env: Vec::new(),
    }
}
