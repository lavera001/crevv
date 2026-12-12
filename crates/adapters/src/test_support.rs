//! Test-only helpers: where the fixture peers live and how to launch them.
//!
//! This module exists only in test builds. Production code never reads a
//! fixture name; it only knows the environment names and `LaunchSpec` values
//! it is handed.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crate::session::{LaunchSpec, SessionLimits, CALL_TIMEOUT, SHUTDOWN_GRACE};

/// Deadlines for a test that drives a real peer and expects it to work.
///
/// The product deadlines are unchanged (`PROBE_TIMEOUT = 2s`,
/// `CALL_TIMEOUT = 30s`); these wider values are a test construction
/// parameter, and they exist because of one measured property: a freshly
/// spawned child is not scheduled the instant `spawn()` returns. Where the
/// machine is busy that gap is the only thing between "the peer answered" and
/// "the peer must be broken", so the deadlines a test uses to judge a *working*
/// peer have to be far larger than the gap. The narrow deadlines belong to the
/// cases that assert a timeout, which never need the peer to be quick.
pub(crate) fn steady_limits() -> SessionLimits {
    SessionLimits {
        probe: Duration::from_secs(20),
        call: CALL_TIMEOUT,
        shutdown: SHUTDOWN_GRACE,
    }
}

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
    cli_spec_with(&[])
}

/// A CLI peer launch spec plus any extra environment the peer should see.
pub(crate) fn cli_spec_with(env: &[(&str, &str)]) -> LaunchSpec {
    LaunchSpec {
        program: fixture_path("cli-fixture"),
        args: Vec::new(),
        env: env
            .iter()
            .map(|(key, value)| ((*key).to_string(), (*value).to_string()))
            .collect(),
    }
}

/// A fresh path in the temp dir for a fixture's own log.
pub(crate) fn unique_log_path(tag: &str) -> PathBuf {
    let path = std::env::temp_dir().join(format!("crevv-adapter-{}-{tag}.log", std::process::id()));
    let _ = std::fs::remove_file(&path);
    path
}

/// A fresh path in the temp dir for a child to report its own pid into.
pub(crate) fn unique_pid_path(tag: &str) -> PathBuf {
    let path = std::env::temp_dir().join(format!("crevv-adapter-{}-{tag}.pid", std::process::id()));
    let _ = std::fs::remove_file(&path);
    path
}

/// Poll for the pid a child wrote at startup. Panics after fifteen seconds.
///
/// The pid file is written by the child itself, so the wait is for the child to
/// be scheduled, not for the protocol to answer; a busy machine can stretch
/// that far beyond the product deadlines without anything being wrong.
pub(crate) fn wait_for_pid_file(path: &Path) -> u32 {
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        if let Ok(text) = std::fs::read_to_string(path) {
            if let Ok(pid) = text.trim().parse::<u32>() {
                return pid;
            }
        }
        if Instant::now() > deadline {
            panic!("no pid in {} after fifteen seconds", path.display());
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

pub(crate) fn mcp_spec(mode: &str) -> LaunchSpec {
    mcp_spec_with(mode, &[])
}

/// An MCP peer launch spec in `mode`, plus any extra environment it needs.
pub(crate) fn mcp_spec_with(mode: &str, env: &[(&str, &str)]) -> LaunchSpec {
    let mut entries = vec![("MCP_FIXTURE_MODE", mode)];
    entries.extend_from_slice(env);
    LaunchSpec {
        program: fixture_path("mcp-fixture"),
        args: Vec::new(),
        env: entries
            .iter()
            .map(|(key, value)| ((*key).to_string(), (*value).to_string()))
            .collect(),
    }
}
