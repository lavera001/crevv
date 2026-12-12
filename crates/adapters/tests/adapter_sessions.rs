//! Adapter sessions driven through the public supervisor API against the
//! test peers, with production deadlines.
//!
//! Nothing here is a product entry point.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use crevv_adapters::{AdapterSupervisor, LaunchSpec};

/// What `adapter.mcp.call` takes as `input`: one call, as JSON text.
const ECHO_CALL: &str = r#"{"name":"echo","arguments":{}}"#;

fn peer(name: &str) -> PathBuf {
    match name {
        "cli-fixture" => PathBuf::from(env!("CARGO_BIN_EXE_cli-fixture")),
        "mcp-fixture" => PathBuf::from(env!("CARGO_BIN_EXE_mcp-fixture")),
        other => panic!("unknown test peer {other}"),
    }
}

fn spec(name: &str, env: &[(&str, &str)]) -> LaunchSpec {
    LaunchSpec {
        program: peer(name),
        args: Vec::new(),
        env: env
            .iter()
            .map(|(key, value)| ((*key).to_string(), (*value).to_string()))
            .collect(),
    }
}

fn scratch_path(tag: &str, extension: &str) -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "crevv-adapter-it-{}-{tag}.{extension}",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&path);
    path
}

/// Wait for the pid a peer wrote at startup. The wait is for the peer to be
/// scheduled, not for the protocol to answer, so it is deliberately longer
/// than any product deadline.
fn wait_for_pid(path: &Path) -> u32 {
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        if let Ok(text) = std::fs::read_to_string(path) {
            if let Ok(pid) = text.trim().parse::<u32>() {
                return pid;
            }
        }
        assert!(Instant::now() < deadline, "no pid in {}", path.display());
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// `kill -0` is the only probe. Every pid checked here belongs to a child this
/// test spawned, so `EPERM` cannot occur and exit code 1 has exactly one
/// realistic source: `ESRCH`. A zombie still answers `kill -0`, so "alive"
/// means "not reaped yet", which is what the orphan checks claim.
///
/// A probe that cannot run panics instead of reporting "gone": an `Err` from
/// launching `/bin/kill`, or any exit code other than 0 or 1 (126/127 when
/// execution is denied), must never be read as "the process died".
fn alive(pid: u32) -> bool {
    let status = Command::new("/bin/kill")
        .arg("-0")
        .arg(pid.to_string())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    match status {
        Ok(status) => match status.code() {
            Some(0) => true,
            Some(1) => false,
            other => panic!("cannot probe pid {pid}: kill -0 exited with {other:?}"),
        },
        Err(err) => panic!("cannot probe pid {pid}: {err}"),
    }
}

fn wait_until_dead(pid: u32) -> bool {
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if !alive(pid) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    !alive(pid)
}

/// AC-REAL-10: a peer that ignores stdin EOF is still killed, and the core
/// side of the supervisor is left usable while it waits.
#[test]
fn shutdown_kills_fixture_that_ignores_eof() {
    let pid_file = scratch_path("ignore-eof", "pid");
    let mut supervisor = AdapterSupervisor::new_with_launchers(
        None,
        Some(spec(
            "mcp-fixture",
            &[
                ("MCP_FIXTURE_MODE", "ignore-eof"),
                ("MCP_FIXTURE_PID_FILE", pid_file.to_str().unwrap()),
            ],
        )),
    );
    // `ensure_mcp` here runs on the product deadlines, and its probe is two
    // seconds: a peer that is still being scheduled when that expires looks
    // exactly like a peer that is not modern. Wait for readiness instead of
    // assuming the first attempt wins. A peer that is truly broken still fails
    // this test — `establishments` only counts successful ensures, and the wait
    // is bounded.
    let ready = Instant::now() + Duration::from_secs(15);
    while !supervisor.mcp_snapshot().warm {
        assert!(
            Instant::now() < ready,
            "mcp peer never became ready within fifteen seconds"
        );
        supervisor.ensure_mcp();
    }
    let pid = wait_for_pid(&pid_file);
    assert_eq!(supervisor.mcp_snapshot().pid, Some(pid));
    assert_eq!(supervisor.mcp_snapshot().establishments, 1);
    assert!(alive(pid));

    // Dropping the supervisor is the shutdown path: stdin closes, the peer
    // ignores EOF, so the grace period runs out and the child is killed.
    drop(supervisor);
    assert!(
        wait_until_dead(pid),
        "peer {pid} ignored EOF and survived shutdown"
    );
}

/// AC-REAL-2: a peer that writes a lot to stderr still answers on stdout, and
/// its stderr is never read as a protocol frame.
#[test]
fn cli_call_survives_one_mebibyte_of_stderr() {
    let mut supervisor =
        AdapterSupervisor::new_with_launchers(Some(spec("cli-fixture", &[])), None);
    supervisor.ensure_cli().unwrap();
    let stats = supervisor
        .invoke_cli("noisy")
        .expect("call after a mebibyte on stderr");
    assert_eq!(stats.output, "cli:noisy");
    assert_eq!(stats.calls, 1);
    assert_eq!(stats.establishments, 1);
    assert!(stats.pid.is_some_and(|pid| pid > 0));
    assert_ne!(stats.pid, Some(std::process::id()));
}

/// AC-REAL-3: an unconfigured supervisor spawns nothing and stays cold.
#[test]
fn unconfigured_supervisor_stays_cold() {
    let mut supervisor = AdapterSupervisor::new();
    assert!(!supervisor.cli_snapshot().warm);
    assert!(!supervisor.mcp_snapshot().warm);

    assert!(supervisor.ensure_cli().is_err());
    supervisor.ensure_mcp();

    let cli = supervisor.cli_snapshot();
    let mcp = supervisor.mcp_snapshot();
    assert_eq!(cli.establishments, 0);
    assert_eq!(cli.pid, None);
    assert!(!cli.warm);
    assert_eq!(mcp.establishments, 0);
    assert_eq!(mcp.pid, None);
    assert!(!mcp.warm);
    assert!(supervisor.invoke_cli("cold").is_err());
    assert!(supervisor.invoke_mcp(ECHO_CALL).is_err());
}
