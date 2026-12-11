//! Test-only helpers: where the adapter fixture peers live and how to launch
//! them from a core unit test.
//!
//! This module exists only in test builds. Production code reads the
//! `CREVV_ADAPTER_*` environment variables instead, so the same launch path
//! is exercised; unit tests cannot set process-wide variables safely, so they
//! hand a `LaunchSpec` straight to the supervisor.

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use crevv_adapters::LaunchSpec;

static NEXT_PID_FILE: AtomicU64 = AtomicU64::new(1);

/// Find a fixture peer next to the test executable's `target/<profile>` dir.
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

fn scratch_path(extension: &str) -> PathBuf {
    let ticket = NEXT_PID_FILE.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!(
        "crevv-core-unit-{}-{ticket}.{extension}",
        std::process::id()
    ))
}

pub(crate) fn cli_spec() -> LaunchSpec {
    LaunchSpec {
        program: fixture_path("cli-fixture"),
        args: Vec::new(),
        env: vec![(
            "CLI_FIXTURE_PID_FILE".to_string(),
            scratch_path("cli.pid").display().to_string(),
        )],
    }
}

pub(crate) fn mcp_spec(mode: &str) -> LaunchSpec {
    LaunchSpec {
        program: fixture_path("mcp-fixture"),
        args: Vec::new(),
        env: vec![
            ("MCP_FIXTURE_MODE".to_string(), mode.to_string()),
            (
                "MCP_FIXTURE_PID_FILE".to_string(),
                scratch_path("mcp.pid").display().to_string(),
            ),
        ],
    }
}
