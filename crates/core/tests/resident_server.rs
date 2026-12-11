//! The crevv-core process stays up across requests and reuses warm sessions.

use std::io::{BufRead, BufReader};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use crevv_core::{roundtrip, JsonRpcRequest};

struct ChildGuard(std::process::Child);

impl Drop for ChildGuard {
    fn drop(&mut self) {
        match self.0.try_wait() {
            Ok(None) => {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
            _ => {}
        }
    }
}

#[test]
fn binary_stays_up_and_reuses_warm_sessions() {
    let socket = std::env::temp_dir().join(format!("crevv-it-{}.sock", std::process::id()));
    let _ = std::fs::remove_file(&socket);

    let mut child = Command::new(core_binary())
        .arg("--socket")
        .arg(&socket)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn crevv-core");
    let stderr = child.stderr.take().expect("stderr");
    let mut guard = ChildGuard(child);

    wait_until_ping(&socket);

    let second = roundtrip(&socket, &JsonRpcRequest::ping(2)).expect("second ping");
    assert_eq!(second.result, Some(serde_json::json!({ "ok": true })));
    assert!(
        guard.0.try_wait().unwrap().is_none(),
        "core exited after requests"
    );

    let cli_a = call(&socket, 3, "adapter.cli.call", "one");
    let cli_b = call(&socket, 4, "adapter.cli.call", "two");
    assert_eq!(cli_a["session_id"], cli_b["session_id"]);
    assert_eq!(cli_b["establishments"], 1);
    assert_eq!(cli_b["calls"], 2);
    assert_eq!(cli_b["warm"], true);

    let mcp_a = call(&socket, 5, "adapter.mcp.call", "one");
    let mcp_b = call(&socket, 6, "adapter.mcp.call", "two");
    assert_eq!(mcp_a["session_id"], mcp_b["session_id"]);
    assert_eq!(mcp_b["establishments"], 1);
    assert_eq!(mcp_b["calls"], 2);
    assert_ne!(mcp_b["session_id"], cli_b["session_id"]);
    assert!(guard.0.try_wait().unwrap().is_none());

    let shutdown = roundtrip(
        &socket,
        &JsonRpcRequest::new(7, "shutdown", serde_json::json!({})),
    )
    .expect("shutdown");
    assert_eq!(shutdown.result, Some(serde_json::json!({ "ok": true })));

    let status = wait_exit(&mut guard.0);
    assert!(status.success(), "core exit status {status}");

    let mut err_text = String::new();
    BufReader::new(stderr).read_line(&mut err_text).ok();
    assert!(
        err_text.contains("profile="),
        "startup line should name the compiled data profile, got {err_text:?}"
    );
}

fn core_binary() -> std::path::PathBuf {
    if let Ok(path) = std::env::var("CARGO_BIN_EXE_crevv_core") {
        let path = std::path::PathBuf::from(path);
        if path.is_file() {
            return path;
        }
    }
    let mut dir = std::env::current_exe().expect("test executable path");
    while dir.pop() {
        let candidate = dir.join("crevv-core");
        if candidate.is_file() {
            return candidate;
        }
    }
    panic!("crevv-core binary not found");
}

fn call(socket: &std::path::Path, id: u64, method: &str, input: &str) -> serde_json::Value {
    roundtrip(
        socket,
        &JsonRpcRequest::new(id, method, serde_json::json!({ "input": input })),
    )
    .unwrap_or_else(|err| panic!("{method} failed: {err}"))
    .result
    .unwrap_or_else(|| panic!("{method} returned an error"))
}

fn wait_until_ping(socket: &std::path::Path) {
    let started = Instant::now();
    loop {
        if roundtrip(socket, &JsonRpcRequest::ping(1)).is_ok() {
            return;
        }
        if started.elapsed() > Duration::from_secs(5) {
            panic!("crevv-core did not accept a ping on {}", socket.display());
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn wait_exit(child: &mut std::process::Child) -> std::process::ExitStatus {
    let started = Instant::now();
    loop {
        if let Some(status) = child.try_wait().unwrap() {
            return status;
        }
        if started.elapsed() > Duration::from_secs(5) {
            panic!("crevv-core did not exit after shutdown");
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}
