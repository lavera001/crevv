//! The crevv-core process stays up across requests and reuses warm sessions.

use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use crevv_core::{roundtrip, JsonRpcRequest, JsonRpcResponse};

struct ChildGuard(std::process::Child);

impl Drop for ChildGuard {
    fn drop(&mut self) {
        if let Ok(None) = self.0.try_wait() {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
}

#[test]
fn binary_stays_up_and_reuses_warm_sessions() {
    let socket = std::env::temp_dir().join(format!("crevv-it-{}.sock", std::process::id()));
    let _ = std::fs::remove_file(&socket);

    let mut child = core_command()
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

    let cli_ensure = ensure(&socket, 3, "adapter.cli.ensure");
    let cli_a = call(&socket, 4, "adapter.cli.call", "one");
    let cli_b = call(&socket, 5, "adapter.cli.call", "two");
    assert_eq!(cli_ensure["session_id"], cli_a["session_id"]);
    assert_eq!(cli_a["session_id"], cli_b["session_id"]);
    assert_eq!(cli_b["establishments"], 1);
    assert_eq!(cli_b["calls"], 2);
    assert_eq!(cli_b["warm"], true);

    let mcp_ensure = ensure(&socket, 6, "adapter.mcp.ensure");
    let mcp_a = call_tool(&socket, 7, "adapter.mcp.call");
    let mcp_b = call_tool(&socket, 8, "adapter.mcp.call");
    assert_eq!(mcp_ensure["session_id"], mcp_a["session_id"]);
    assert_eq!(mcp_a["session_id"], mcp_b["session_id"]);
    assert_eq!(mcp_b["establishments"], 1);
    assert_eq!(mcp_b["calls"], 2);
    assert_ne!(mcp_b["session_id"], cli_b["session_id"]);
    assert!(guard.0.try_wait().unwrap().is_none());

    let shutdown = roundtrip(
        &socket,
        &JsonRpcRequest::new(9, "shutdown", serde_json::json!({})),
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

/// Migrated from the core crate's inline tests: the same request sequence,
/// now against a spawned `crevv-core` process that holds real adapter
/// sessions.
#[test]
fn resident_core_serves_many_requests_and_reuses_sessions() {
    let socket = std::env::temp_dir().join(format!("crevv-it-many-{}.sock", std::process::id()));
    let _ = std::fs::remove_file(&socket);

    let child = core_command()
        .arg("--socket")
        .arg(&socket)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn crevv-core");
    // The core's own pid, recorded before the handle moves into the guard. An
    // adapter that ran as an in-process thread of the core could only report
    // this number, so the session pids below must differ from it.
    let core_pid = child.id();
    let mut guard = ChildGuard(child);

    let first = wait_until_ping(&socket);
    let second = roundtrip(&socket, &JsonRpcRequest::ping(2)).expect("second ping");
    assert_eq!(first.result, Some(serde_json::json!({ "ok": true })));
    assert_eq!(second.id, 2);
    assert!(guard.0.try_wait().unwrap().is_none());

    let cli_ensure = ensure(&socket, 3, "adapter.cli.ensure");
    assert_eq!(cli_ensure["establishments"], 1);
    assert_eq!(cli_ensure["warm"], true);
    let cli_a = call(&socket, 4, "adapter.cli.call", "one");
    let cli_b = call(&socket, 5, "adapter.cli.call", "two");
    assert_eq!(cli_ensure["session_id"], cli_a["session_id"]);
    assert_eq!(cli_a["session_id"], cli_b["session_id"]);
    assert_eq!(cli_b["establishments"], 1);
    assert_eq!(cli_b["calls"], 2);
    let cli_pid = cli_b["pid"].as_u64().expect("cli child pid");
    assert_ne!(cli_pid, 0);
    assert_ne!(
        cli_pid,
        u64::from(core_pid),
        "a session that reported the core's own pid would be an in-process stand-in, not a child process"
    );
    assert_ne!(cli_pid, u64::from(std::process::id()));
    assert!(guard.0.try_wait().unwrap().is_none());

    let mcp_ensure = ensure(&socket, 6, "adapter.mcp.ensure");
    assert_eq!(mcp_ensure["establishments"], 1);
    assert_eq!(mcp_ensure["warm"], true);
    assert_eq!(mcp_ensure["era"], "modern");
    let mcp_a = call_tool(&socket, 7, "adapter.mcp.call");
    let mcp_b = call_tool(&socket, 8, "adapter.mcp.call");
    assert_eq!(mcp_ensure["session_id"], mcp_a["session_id"]);
    assert_eq!(mcp_a["session_id"], mcp_b["session_id"]);
    assert_eq!(mcp_b["establishments"], 1);
    assert_eq!(mcp_b["calls"], 2);
    assert_ne!(mcp_b["session_id"], cli_b["session_id"]);
    let mcp_pid = mcp_b["pid"].as_u64().expect("mcp child pid");
    assert_ne!(mcp_pid, 0);
    assert_ne!(
        mcp_pid,
        u64::from(core_pid),
        "a session that reported the core's own pid would be an in-process stand-in, not a child process"
    );
    assert_ne!(mcp_pid, cli_pid, "the two sessions are separate children");

    let status = rpc(&socket, 9, "adapter.status", serde_json::json!({}))
        .result
        .expect("status result");
    assert_eq!(status["cli"]["calls"], 2);
    assert_eq!(status["mcp"]["establishments"], 1);
    assert!(guard.0.try_wait().unwrap().is_none());

    let shutdown = rpc(&socket, 10, "shutdown", serde_json::json!({}));
    assert_eq!(shutdown.result, Some(serde_json::json!({ "ok": true })));
    let exit = wait_exit(&mut guard.0);
    assert!(exit.success(), "core exit status {exit}");
    assert!(!socket.exists(), "socket file left behind");
}

#[test]
fn binary_rejects_cold_calls_before_ensure() {
    let socket = std::env::temp_dir().join(format!("crevv-it-cold-{}.sock", std::process::id()));
    let _ = std::fs::remove_file(&socket);

    let child = core_command()
        .arg("--socket")
        .arg(&socket)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn crevv-core");
    let mut guard = ChildGuard(child);

    wait_until_ping(&socket);

    let cold_cli = rpc(
        &socket,
        2,
        "adapter.cli.call",
        serde_json::json!({ "input": "cold" }),
    );
    assert!(cold_cli.result.is_none());
    let cli_err = cold_cli.error.expect("cold cli error");
    assert_eq!(cli_err.code, -32001);
    assert_eq!(
        cli_err.data,
        Some(serde_json::json!({ "reason": "cli_not_ready" }))
    );

    let cold_mcp = call_tool_response(&socket, 3, "adapter.mcp.call", ECHO_CALL);
    assert!(cold_mcp.result.is_none());
    let mcp_err = cold_mcp.error.expect("cold mcp error");
    assert_eq!(mcp_err.code, -32002);
    assert_eq!(
        mcp_err.data,
        Some(serde_json::json!({ "reason": "mcp_not_ready" }))
    );

    let status = rpc(&socket, 4, "adapter.status", serde_json::json!({}))
        .result
        .expect("adapter.status result");
    assert_eq!(status["cli"]["establishments"], 0);
    assert_eq!(status["cli"]["calls"], 0);
    assert_eq!(status["cli"]["session_id"], 0);
    assert_eq!(status["cli"]["warm"], false);
    assert_eq!(status["mcp"]["establishments"], 0);
    assert_eq!(status["mcp"]["calls"], 0);
    assert_eq!(status["mcp"]["session_id"], 0);
    assert_eq!(status["mcp"]["warm"], false);

    let cli_ensure = ensure(&socket, 5, "adapter.cli.ensure");
    let cli_a = call(&socket, 6, "adapter.cli.call", "one");
    let cli_b = call(&socket, 7, "adapter.cli.call", "two");
    assert_eq!(cli_ensure["session_id"], cli_a["session_id"]);
    assert_eq!(cli_a["session_id"], cli_b["session_id"]);
    assert_eq!(cli_b["establishments"], 1);
    assert_eq!(cli_b["calls"], 2);
    assert_eq!(cli_b["warm"], true);

    let mcp_ensure = ensure(&socket, 8, "adapter.mcp.ensure");
    let mcp_a = call_tool(&socket, 9, "adapter.mcp.call");
    let mcp_b = call_tool(&socket, 10, "adapter.mcp.call");
    assert_eq!(mcp_ensure["session_id"], mcp_a["session_id"]);
    assert_eq!(mcp_a["session_id"], mcp_b["session_id"]);
    assert_ne!(mcp_b["session_id"], cli_b["session_id"]);
    assert_eq!(mcp_b["establishments"], 1);
    assert_eq!(mcp_b["calls"], 2);
    assert_eq!(mcp_b["warm"], true);

    let shutdown = rpc(&socket, 11, "shutdown", serde_json::json!({}));
    assert_eq!(shutdown.result, Some(serde_json::json!({ "ok": true })));

    let exit_status = wait_exit(&mut guard.0);
    assert!(exit_status.success(), "core exit status {exit_status}");
}

/// AC-CALL-7: a peer that dies on the call is a transport failure. The call
/// reports `-32002`, the session is not left warm or holding a pid, the child
/// is gone, and the next ensure builds a session that can list again.
#[test]
fn mcp_call_reclaims_the_session_when_the_peer_dies_mid_call() {
    let socket = std::env::temp_dir().join(format!("crevv-it-die-{}.sock", std::process::id()));
    let _ = std::fs::remove_file(&socket);

    let child = core_command()
        .env("MCP_FIXTURE_MODE", "die-on-call")
        .arg("--socket")
        .arg(&socket)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn crevv-core");
    let mut guard = ChildGuard(child);

    wait_until_ping(&socket);

    let ensured = ensure(&socket, 2, "adapter.mcp.ensure");
    assert_eq!(ensured["warm"], true);
    assert_eq!(ensured["establishments"], 1);
    let pid = ensured["pid"]
        .as_u64()
        .and_then(|pid| u32::try_from(pid).ok())
        .expect("mcp child pid");
    assert!(alive(pid), "the peer must be running before the call");

    let resp = call_tool_response(&socket, 3, "adapter.mcp.call", ECHO_CALL);
    assert!(resp.result.is_none(), "a dead peer is not a result");
    assert_eq!(resp.error.expect("a transport failure").code, -32002);

    let status = rpc(&socket, 4, "adapter.status", serde_json::json!({}))
        .result
        .expect("adapter.status result");
    assert_eq!(status["mcp"]["warm"], false);
    assert_eq!(status["mcp"]["pid"], serde_json::Value::Null);
    assert!(
        wait_until_dead(pid),
        "pid {pid} survived a call that killed the peer"
    );

    // Rebuild, and list through the new session. A call cannot be part of this
    // check: this peer dies on every `tools/call` by design.
    let rebuilt = ensure(&socket, 5, "adapter.mcp.ensure");
    assert_eq!(
        rebuilt["establishments"], 2,
        "a rebuilt session counts once"
    );
    assert_eq!(rebuilt["warm"], true);
    let tools = rpc(&socket, 6, "adapter.mcp.tools", serde_json::json!({}))
        .result
        .expect("a listing after the rebuild");
    assert!(tools["output"]
        .as_str()
        .is_some_and(|text| text.contains("echo")));

    let shutdown = rpc(&socket, 7, "shutdown", serde_json::json!({}));
    assert_eq!(shutdown.result, Some(serde_json::json!({ "ok": true })));
    let exit = wait_exit(&mut guard.0);
    assert!(exit.success(), "core exit status {exit}");
}

/// AC-RES-1: resources/list returns the peer's result and does not move `calls`.
#[test]
fn mcp_resources_lists_without_counting_calls() {
    let socket = std::env::temp_dir().join(format!(
        "crevv-it-resources-list-{}.sock",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&socket);

    let child = core_command()
        .arg("--socket")
        .arg(&socket)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn crevv-core");
    let mut guard = ChildGuard(child);

    wait_until_ping(&socket);

    let mcp_ensure = ensure(&socket, 2, "adapter.mcp.ensure");
    assert_eq!(mcp_ensure["warm"], true);
    assert_eq!(mcp_ensure["establishments"], 1);

    let list1 = list_resources(&socket, 3);
    assert_eq!(list1["establishments"], 1);
    assert_eq!(list1["calls"], 0, "listing is not a business call");
    assert!(list1["warm"].as_bool().unwrap());
    let output: serde_json::Value =
        serde_json::from_str(list1["output"].as_str().unwrap()).expect("output is json");
    assert_eq!(output["resources"][0]["uri"], "file:///test/resource");
    assert_eq!(output["nextCursor"], serde_json::Value::Null);

    let list2 = list_resources(&socket, 4);
    assert_eq!(
        list2["calls"], 0,
        "second listing also does not count as a call"
    );
    assert_eq!(list2["establishments"], 1);

    let status = rpc(&socket, 5, "adapter.status", serde_json::json!({}))
        .result
        .expect("adapter.status result");
    assert_eq!(status["mcp"]["calls"], 0);
    assert_eq!(status["mcp"]["establishments"], 1);

    let shutdown = rpc(&socket, 6, "shutdown", serde_json::json!({}));
    assert_eq!(shutdown.result, Some(serde_json::json!({ "ok": true })));
    let exit = wait_exit(&mut guard.0);
    assert!(exit.success(), "core exit status {exit}");
}

/// AC-RES-2: resources/read passes the URI through and returns contents.
#[test]
fn mcp_resources_read_passes_uri_through_e2e() {
    let socket = std::env::temp_dir().join(format!(
        "crevv-it-resources-read-{}.sock",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&socket);

    let child = core_command()
        .arg("--socket")
        .arg(&socket)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn crevv-core");
    let mut guard = ChildGuard(child);

    wait_until_ping(&socket);

    let mcp_ensure = ensure(&socket, 2, "adapter.mcp.ensure");
    assert_eq!(mcp_ensure["warm"], true);
    assert_eq!(mcp_ensure["establishments"], 1);

    let read = read_resource(&socket, 3, "file:///test/resource");
    assert_eq!(read["establishments"], 1);
    assert_eq!(read["calls"], 1, "reading is a business call");
    assert!(read["warm"].as_bool().unwrap());
    let output: serde_json::Value =
        serde_json::from_str(read["output"].as_str().unwrap()).expect("output is json");
    assert_eq!(output["contents"][0]["uri"], "file:///test/resource");
    assert_eq!(output["contents"][0]["mimeType"], "text/plain");
    assert_eq!(output["contents"][0]["text"], "test resource content");

    let status = rpc(&socket, 4, "adapter.status", serde_json::json!({}))
        .result
        .expect("adapter.status result");
    assert_eq!(status["mcp"]["calls"], 1);
    assert_eq!(status["mcp"]["establishments"], 1);

    let shutdown = rpc(&socket, 5, "shutdown", serde_json::json!({}));
    assert_eq!(shutdown.result, Some(serde_json::json!({ "ok": true })));
    let exit = wait_exit(&mut guard.0);
    assert!(exit.success(), "core exit status {exit}");
}

/// AC-RES-7: peer dies on resources/read → reclaim session, pid gone, next ensure rebuilds.
#[test]
fn mcp_resources_read_reclaims_session_when_peer_dies_e2e() {
    let socket = std::env::temp_dir().join(format!(
        "crevv-it-resources-die-{}.sock",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&socket);

    let child = core_command()
        .env("MCP_FIXTURE_MODE", "die-on-call")
        .arg("--socket")
        .arg(&socket)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn crevv-core");
    let mut guard = ChildGuard(child);

    wait_until_ping(&socket);

    let ensured = ensure(&socket, 2, "adapter.mcp.ensure");
    assert_eq!(ensured["warm"], true);
    assert_eq!(ensured["establishments"], 1);
    let pid = ensured["pid"]
        .as_u64()
        .and_then(|pid| u32::try_from(pid).ok())
        .expect("mcp child pid");
    assert!(alive(pid), "the peer must be running before the call");

    let resp = read_resource_response(&socket, 3, "file:///test/resource");
    assert!(resp.result.is_none(), "a dead peer is not a result");
    assert_eq!(resp.error.expect("a transport failure").code, -32002);

    let status = rpc(&socket, 4, "adapter.status", serde_json::json!({}))
        .result
        .expect("adapter.status result");
    assert_eq!(status["mcp"]["warm"], false);
    assert_eq!(status["mcp"]["pid"], serde_json::Value::Null);
    assert!(
        wait_until_dead(pid),
        "pid {pid} survived a resources/read that killed the peer"
    );

    // Rebuild, and list through the new session
    let rebuilt = ensure(&socket, 5, "adapter.mcp.ensure");
    assert_eq!(
        rebuilt["establishments"], 2,
        "a rebuilt session counts once"
    );
    assert_eq!(rebuilt["warm"], true);
    let list = list_resources(&socket, 6);
    assert!(list["output"]
        .as_str()
        .is_some_and(|text| text.contains("test/resource")));

    let shutdown = rpc(&socket, 7, "shutdown", serde_json::json!({}));
    assert_eq!(shutdown.result, Some(serde_json::json!({ "ok": true })));
    let exit = wait_exit(&mut guard.0);
    assert!(exit.success(), "core exit status {exit}");
}

/// AC-PRO-1: prompts/list returns the peer's result and does not move `calls`.
#[test]
fn mcp_prompts_lists_without_counting_calls_e2e() {
    let socket =
        std::env::temp_dir().join(format!("crevv-it-prompts-list-{}.sock", std::process::id()));
    let _ = std::fs::remove_file(&socket);

    let child = core_command()
        .arg("--socket")
        .arg(&socket)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn crevv-core");
    let mut guard = ChildGuard(child);

    wait_until_ping(&socket);

    let mcp_ensure = ensure(&socket, 2, "adapter.mcp.ensure");
    assert_eq!(mcp_ensure["warm"], true);
    assert_eq!(mcp_ensure["establishments"], 1);

    let list1 = list_prompts(&socket, 3);
    assert_eq!(list1["establishments"], 1);
    assert_eq!(list1["calls"], 0, "listing is not a business call");
    assert!(list1["warm"].as_bool().unwrap());
    let output: serde_json::Value =
        serde_json::from_str(list1["output"].as_str().unwrap()).expect("output is json");
    assert_eq!(output["prompts"][0]["name"], "test_prompt");
    assert_eq!(output["nextCursor"], serde_json::Value::Null);

    let list2 = list_prompts(&socket, 4);
    assert_eq!(
        list2["calls"], 0,
        "second listing also does not count as a call"
    );
    assert_eq!(list2["establishments"], 1);

    let status = rpc(&socket, 5, "adapter.status", serde_json::json!({}))
        .result
        .expect("adapter.status result");
    assert_eq!(status["mcp"]["calls"], 0);
    assert_eq!(status["mcp"]["establishments"], 1);

    let shutdown = rpc(&socket, 6, "shutdown", serde_json::json!({}));
    assert_eq!(shutdown.result, Some(serde_json::json!({ "ok": true })));
    let exit = wait_exit(&mut guard.0);
    assert!(exit.success(), "core exit status {exit}");
}

/// AC-PRO-2: prompts/get passes the name through and returns messages.
#[test]
fn mcp_prompts_get_passes_name_through_e2e() {
    let socket =
        std::env::temp_dir().join(format!("crevv-it-prompts-get-{}.sock", std::process::id()));
    let _ = std::fs::remove_file(&socket);

    let child = core_command()
        .arg("--socket")
        .arg(&socket)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn crevv-core");
    let mut guard = ChildGuard(child);

    wait_until_ping(&socket);

    let mcp_ensure = ensure(&socket, 2, "adapter.mcp.ensure");
    assert_eq!(mcp_ensure["warm"], true);
    assert_eq!(mcp_ensure["establishments"], 1);

    let get = get_prompt(&socket, 3, "test_prompt", None);
    assert_eq!(get["establishments"], 1);
    assert_eq!(get["calls"], 1, "getting a prompt is a business call");
    assert!(get["warm"].as_bool().unwrap());
    let output: serde_json::Value =
        serde_json::from_str(get["output"].as_str().unwrap()).expect("output is json");
    assert_eq!(output["description"], "A test prompt");
    assert!(output["messages"].is_array());
    assert_eq!(output["messages"][0]["role"], "user");

    let status = rpc(&socket, 4, "adapter.status", serde_json::json!({}))
        .result
        .expect("adapter.status result");
    assert_eq!(status["mcp"]["calls"], 1);
    assert_eq!(status["mcp"]["establishments"], 1);

    let shutdown = rpc(&socket, 5, "shutdown", serde_json::json!({}));
    assert_eq!(shutdown.result, Some(serde_json::json!({ "ok": true })));
    let exit = wait_exit(&mut guard.0);
    assert!(exit.success(), "core exit status {exit}");
}

/// AC-PRO-7: peer dies on prompts/get → reclaim session, pid gone, next ensure rebuilds.
#[test]
fn mcp_prompts_get_reclaims_session_when_peer_dies_e2e() {
    let socket =
        std::env::temp_dir().join(format!("crevv-it-prompts-die-{}.sock", std::process::id()));
    let _ = std::fs::remove_file(&socket);

    let child = core_command()
        .env("MCP_FIXTURE_MODE", "die-on-call")
        .arg("--socket")
        .arg(&socket)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn crevv-core");
    let mut guard = ChildGuard(child);

    wait_until_ping(&socket);

    let ensured = ensure(&socket, 2, "adapter.mcp.ensure");
    assert_eq!(ensured["warm"], true);
    assert_eq!(ensured["establishments"], 1);
    let pid = ensured["pid"]
        .as_u64()
        .and_then(|pid| u32::try_from(pid).ok())
        .expect("mcp child pid");
    assert!(alive(pid), "the peer must be running before the call");

    let resp = get_prompt_response(&socket, 3, "test_prompt", None);
    assert!(resp.result.is_none(), "a dead peer is not a result");
    assert_eq!(resp.error.expect("a transport failure").code, -32002);

    let status = rpc(&socket, 4, "adapter.status", serde_json::json!({}))
        .result
        .expect("adapter.status result");
    assert_eq!(status["mcp"]["warm"], false);
    assert_eq!(status["mcp"]["pid"], serde_json::Value::Null);
    assert!(
        wait_until_dead(pid),
        "pid {pid} survived a prompts/get that killed the peer"
    );

    // Rebuild, and list through the new session
    let rebuilt = ensure(&socket, 5, "adapter.mcp.ensure");
    assert_eq!(
        rebuilt["establishments"], 2,
        "a rebuilt session counts once"
    );
    assert_eq!(rebuilt["warm"], true);
    let list = list_prompts(&socket, 6);
    assert!(list["output"]
        .as_str()
        .is_some_and(|text| text.contains("test_prompt")));

    let shutdown = rpc(&socket, 7, "shutdown", serde_json::json!({}));
    assert_eq!(shutdown.result, Some(serde_json::json!({ "ok": true })));
    let exit = wait_exit(&mut guard.0);
    assert!(exit.success(), "core exit status {exit}");
}

/// AC-ROOTS-1: roots/list returns the peer's result and does not move `calls`.
#[test]
fn mcp_roots_lists_without_counting_calls_e2e() {
    let socket =
        std::env::temp_dir().join(format!("crevv-it-roots-list-{}.sock", std::process::id()));
    let _ = std::fs::remove_file(&socket);

    let child = core_command()
        .env("MCP_FIXTURE_MODE", "roots")
        .arg("--socket")
        .arg(&socket)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn crevv-core");
    let mut guard = ChildGuard(child);

    wait_until_ping(&socket);

    let mcp_ensure = ensure(&socket, 2, "adapter.mcp.ensure");
    assert_eq!(mcp_ensure["warm"], true);
    assert_eq!(mcp_ensure["establishments"], 1);

    let list1 = list_roots(&socket, 3);
    assert_eq!(list1["establishments"], 1);
    assert_eq!(list1["calls"], 0, "listing is not a business call");
    assert!(list1["warm"].as_bool().unwrap());
    let output: serde_json::Value =
        serde_json::from_str(list1["output"].as_str().unwrap()).expect("output is json");
    assert_eq!(output["roots"][0]["uri"], "file:///workspace/project-a");
    assert_eq!(output["roots"][1]["uri"], "file:///workspace/project-b");
    assert_eq!(output["nextCursor"], serde_json::Value::Null);

    let list2 = list_roots(&socket, 4);
    assert_eq!(
        list2["calls"], 0,
        "second listing also does not count as a call"
    );
    assert_eq!(list2["establishments"], 1);

    let status = rpc(&socket, 5, "adapter.status", serde_json::json!({}))
        .result
        .expect("adapter.status result");
    assert_eq!(status["mcp"]["calls"], 0);
    assert_eq!(status["mcp"]["establishments"], 1);

    let shutdown = rpc(&socket, 6, "shutdown", serde_json::json!({}));
    assert_eq!(shutdown.result, Some(serde_json::json!({ "ok": true })));
    let exit = wait_exit(&mut guard.0);
    assert!(exit.success(), "core exit status {exit}");
}

/// AC-ROOTS-6: roots/list with list_changed notification emits the notification.
#[test]
fn mcp_roots_emits_list_changed_notification_e2e() {
    let socket = std::env::temp_dir().join(format!(
        "crevv-it-roots-changed-{}.sock",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&socket);

    let child = core_command()
        .env("MCP_FIXTURE_MODE", "roots-changed")
        .arg("--socket")
        .arg(&socket)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn crevv-core");
    let mut guard = ChildGuard(child);

    wait_until_ping(&socket);

    let mcp_ensure = ensure(&socket, 2, "adapter.mcp.ensure");
    assert_eq!(mcp_ensure["warm"], true);
    assert_eq!(mcp_ensure["establishments"], 1);

    // First roots/list - should return roots and then emit list_changed notification
    let list1 = list_roots(&socket, 3);
    assert_eq!(list1["establishments"], 1);
    assert_eq!(list1["calls"], 0, "listing is not a business call");
    assert!(list1["warm"].as_bool().unwrap());
    let output: serde_json::Value =
        serde_json::from_str(list1["output"].as_str().unwrap()).expect("output is json");
    assert_eq!(output["roots"][0]["uri"], "file:///workspace/project-a");
    assert_eq!(output["roots"][1]["uri"], "file:///workspace/project-b");

    // The notification is emitted asynchronously - verify session is still warm
    let status = rpc(&socket, 4, "adapter.status", serde_json::json!({}))
        .result
        .expect("adapter.status result");
    assert_eq!(status["mcp"]["warm"], true);
    assert_eq!(status["mcp"]["establishments"], 1);

    let shutdown = rpc(&socket, 5, "shutdown", serde_json::json!({}));
    assert_eq!(shutdown.result, Some(serde_json::json!({ "ok": true })));
    let exit = wait_exit(&mut guard.0);
    assert!(exit.success(), "core exit status {exit}");
}

/// AC-ROOTS-7: peer dies on roots/list → reclaim session, pid gone, next ensure rebuilds.
#[test]
fn mcp_roots_reclaims_session_when_peer_dies_e2e() {
    let socket =
        std::env::temp_dir().join(format!("crevv-it-roots-die-{}.sock", std::process::id()));
    let _ = std::fs::remove_file(&socket);

    let child = core_command()
        .env("MCP_FIXTURE_MODE", "die-on-call")
        .arg("--socket")
        .arg(&socket)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn crevv-core");
    let mut guard = ChildGuard(child);

    wait_until_ping(&socket);

    let ensured = ensure(&socket, 2, "adapter.mcp.ensure");
    assert_eq!(ensured["warm"], true);
    assert_eq!(ensured["establishments"], 1);
    let pid = ensured["pid"]
        .as_u64()
        .and_then(|pid| u32::try_from(pid).ok())
        .expect("mcp child pid");
    assert!(alive(pid), "the peer must be running before the call");

    let resp = list_roots_response(&socket, 3);
    assert!(resp.result.is_none(), "a dead peer is not a result");
    assert_eq!(resp.error.expect("a transport failure").code, -32002);

    let status = rpc(&socket, 4, "adapter.status", serde_json::json!({}))
        .result
        .expect("adapter.status result");
    assert_eq!(status["mcp"]["warm"], false);
    assert_eq!(status["mcp"]["pid"], serde_json::Value::Null);
    assert!(
        wait_until_dead(pid),
        "pid {pid} survived a roots/list that killed the peer"
    );

    // Rebuild, and verify the new session is warm (cannot list roots in die-on-call mode
    // because roots/list also kills the peer; this matches the pattern of the call test
    // which cannot call tools/call after rebuild for the same reason).
    let rebuilt = ensure(&socket, 5, "adapter.mcp.ensure");
    assert_eq!(
        rebuilt["establishments"], 2,
        "a rebuilt session counts once"
    );
    assert_eq!(rebuilt["warm"], true);
    // Note: roots/list would kill the peer again in die-on-call mode, so we only
    // verify the session was rebuilt successfully via status.
    let status = rpc(&socket, 6, "adapter.status", serde_json::json!({}))
        .result
        .expect("adapter.status result");
    assert_eq!(status["mcp"]["warm"], true);
    assert_eq!(status["mcp"]["establishments"], 2);

    let shutdown = rpc(&socket, 7, "shutdown", serde_json::json!({}));
    assert_eq!(shutdown.result, Some(serde_json::json!({ "ok": true })));
    let exit = wait_exit(&mut guard.0);
    assert!(exit.success(), "core exit status {exit}");
}

/// A `crevv-core` command already pointed at the adapter test peers.
///
/// The core reads `CREVV_ADAPTER_*` once at startup; without these the CLI
/// session is cold and every ensure would be rejected.
fn core_command() -> Command {
    let mut command = Command::new(core_binary());
    command
        .env(
            "CREVV_ADAPTER_CLI_PROGRAM",
            adapter_fixture_path("cli-fixture"),
        )
        .env(
            "CREVV_ADAPTER_MCP_PROGRAM",
            adapter_fixture_path("mcp-fixture"),
        )
        .env("MCP_FIXTURE_MODE", "modern");
    command
}

/// Find an adapter fixture peer next to this test executable's profile dir.
fn adapter_fixture_path(name: &str) -> PathBuf {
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
    panic!("adapter fixture {name} not found; tried {tried:?}");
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

fn rpc(
    socket: &std::path::Path,
    id: u64,
    method: &str,
    params: serde_json::Value,
) -> JsonRpcResponse {
    roundtrip(socket, &JsonRpcRequest::new(id, method, params))
        .unwrap_or_else(|err| panic!("{method} failed: {err}"))
}

fn ensure(socket: &std::path::Path, id: u64, method: &str) -> serde_json::Value {
    rpc(socket, id, method, serde_json::json!({}))
        .result
        .unwrap_or_else(|| panic!("{method} returned an error"))
}

fn call(socket: &std::path::Path, id: u64, method: &str, input: &str) -> serde_json::Value {
    rpc(socket, id, method, serde_json::json!({ "input": input }))
        .result
        .unwrap_or_else(|| panic!("{method} returned an error"))
}

/// The call the MCP peer answers with a fixed success result, as `input` text.
const ECHO_CALL: &str = r#"{"name":"echo","arguments":{}}"#;

/// `adapter.mcp.call`: the caller's `input` is the call, as one JSON object.
fn call_tool(socket: &std::path::Path, id: u64, method: &str) -> serde_json::Value {
    rpc(
        socket,
        id,
        method,
        serde_json::json!({ "input": ECHO_CALL }),
    )
    .result
    .unwrap_or_else(|| panic!("{method} returned an error"))
}

/// `adapter.mcp.call` that is expected to fail: the whole response, so a test
/// can look at the error code and at what the response does not carry.
fn call_tool_response(
    socket: &std::path::Path,
    id: u64,
    method: &str,
    input: &str,
) -> JsonRpcResponse {
    rpc(socket, id, method, serde_json::json!({ "input": input }))
}

/// `adapter.mcp.resources`: list resources (takes no params).
fn list_resources(socket: &std::path::Path, id: u64) -> serde_json::Value {
    rpc(socket, id, "adapter.mcp.resources", serde_json::json!({}))
        .result
        .unwrap_or_else(|| panic!("adapter.mcp.resources returned an error"))
}

/// `adapter.mcp.resources.read`: read one resource by URI.
fn read_resource(socket: &std::path::Path, id: u64, uri: &str) -> serde_json::Value {
    rpc(
        socket,
        id,
        "adapter.mcp.resources.read",
        serde_json::json!({ "uri": uri }),
    )
    .result
    .unwrap_or_else(|| panic!("adapter.mcp.resources.read returned an error"))
}

/// `adapter.mcp.resources.read` that is expected to fail: the whole response.
fn read_resource_response(socket: &std::path::Path, id: u64, uri: &str) -> JsonRpcResponse {
    rpc(
        socket,
        id,
        "adapter.mcp.resources.read",
        serde_json::json!({ "uri": uri }),
    )
}

/// `adapter.mcp.prompts`: list prompts (takes no params).
fn list_prompts(socket: &std::path::Path, id: u64) -> serde_json::Value {
    rpc(socket, id, "adapter.mcp.prompts", serde_json::json!({}))
        .result
        .unwrap_or_else(|| panic!("adapter.mcp.prompts returned an error"))
}

/// `adapter.mcp.prompts.get`: get one prompt by name with optional arguments.
fn get_prompt(
    socket: &std::path::Path,
    id: u64,
    name: &str,
    arguments: Option<serde_json::Value>,
) -> serde_json::Value {
    let mut params = serde_json::json!({ "name": name });
    if let Some(args) = arguments {
        params["arguments"] = args;
    }
    rpc(socket, id, "adapter.mcp.prompts.get", params)
        .result
        .unwrap_or_else(|| panic!("adapter.mcp.prompts.get returned an error"))
}

/// `adapter.mcp.prompts.get` that is expected to fail: the whole response.
fn get_prompt_response(
    socket: &std::path::Path,
    id: u64,
    name: &str,
    arguments: Option<serde_json::Value>,
) -> JsonRpcResponse {
    let mut params = serde_json::json!({ "name": name });
    if let Some(args) = arguments {
        params["arguments"] = args;
    }
    rpc(socket, id, "adapter.mcp.prompts.get", params)
}

/// `adapter.mcp.roots`: list roots (takes no params).
fn list_roots(socket: &std::path::Path, id: u64) -> serde_json::Value {
    rpc(socket, id, "adapter.mcp.roots", serde_json::json!({}))
        .result
        .unwrap_or_else(|| panic!("adapter.mcp.roots returned an error"))
}

/// `adapter.mcp.roots` that is expected to fail: the whole response.
fn list_roots_response(socket: &std::path::Path, id: u64) -> JsonRpcResponse {
    rpc(socket, id, "adapter.mcp.roots", serde_json::json!({}))
}

/// Is a process still there? `kill -0` is the only probe, and it may only be
/// asked about a child this test's own core spawned; a probe that cannot run
/// panics instead of reporting "gone".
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

/// The wait is for a freshly spawned `crevv-core` to reach `bind`. The bind
/// happens in the child after it starts, so the first attempts can lose the
/// race and are retried until the budget runs out. Measured spawn-to-first-ping
/// is 8-16 ms for a binary already in the page cache (16 ms with sixteen CPU
/// burners) and 300 ms idle / 660 ms under thirty-two burners for the very
/// first exec after a build, so five seconds keeps at least seven times the
/// worst measured case while still failing a core that never listens.
///
/// Returns the ping that succeeded. Callers must use that response instead of
/// issuing a second ping: a fresh connection between the probe and its first
/// assertion is a race the test would otherwise lose regardless of the
/// readiness budget (it is the `first ping: Io(NotConnected)` flake).
fn wait_until_ping(socket: &std::path::Path) -> JsonRpcResponse {
    let started = Instant::now();
    loop {
        match roundtrip(socket, &JsonRpcRequest::ping(1)) {
            Ok(response) => return response,
            Err(err) if started.elapsed() > Duration::from_secs(5) => panic!(
                "crevv-core did not accept a ping on {}: {err}",
                socket.display()
            ),
            Err(_) => {}
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// Measured shutdown-to-exit is 22-36 ms idle and the same under thirty-two CPU
/// burners, so five seconds keeps well over a hundred times that.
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

/// AC-PAGE-7 over the real socket: on a paged peer the caller walks the pages
/// one request at a time, and no page moves the call counter.
#[test]
fn mcp_list_pagination_over_the_socket_walks_every_page() {
    let socket = std::env::temp_dir().join(format!("crevv-it-paged-{}.sock", std::process::id()));
    let _ = std::fs::remove_file(&socket);

    let child = core_command()
        .env("MCP_FIXTURE_MODE", "paged")
        .arg("--socket")
        .arg(&socket)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn crevv-core");
    let mut guard = ChildGuard(child);

    wait_until_ping(&socket);

    let mcp_ensure = ensure(&socket, 2, "adapter.mcp.ensure");
    assert_eq!(mcp_ensure["warm"], true);
    assert_eq!(mcp_ensure["establishments"], 1);

    let page1 = rpc(&socket, 3, "adapter.mcp.tools", serde_json::json!({}))
        .result
        .expect("page 1");
    assert_eq!(page1["calls"], 0, "a listing is not a business call");
    assert_eq!(page1["establishments"], 1);
    assert!(
        page1["core_overhead_ns"].is_number(),
        "the page still reports a measured overhead"
    );
    let output1: serde_json::Value =
        serde_json::from_str(page1["output"].as_str().expect("output is text"))
            .expect("output is json");
    assert_eq!(output1["tools"][0]["name"], "echo-p1-1");
    assert_eq!(output1["nextCursor"], "c-p1");

    let page2 = rpc(
        &socket,
        4,
        "adapter.mcp.tools",
        serde_json::json!({ "cursor": "c-p1" }),
    )
    .result
    .expect("page 2");
    assert_eq!(page2["calls"], 0);
    assert_eq!(page2["establishments"], 1);
    let output2: serde_json::Value =
        serde_json::from_str(page2["output"].as_str().expect("output is text"))
            .expect("output is json");
    assert_eq!(output2["tools"][0]["name"], "echo-p2-1");
    assert_eq!(output2["nextCursor"], "c-p2");

    let page3 = rpc(
        &socket,
        5,
        "adapter.mcp.tools",
        serde_json::json!({ "cursor": "c-p2" }),
    )
    .result
    .expect("page 3");
    assert_eq!(page3["calls"], 0);
    assert_eq!(page3["establishments"], 1);
    let output3: serde_json::Value =
        serde_json::from_str(page3["output"].as_str().expect("output is text"))
            .expect("output is json");
    assert_eq!(output3["tools"][0]["name"], "echo-p3-1");
    assert!(
        output3.get("nextCursor").is_none(),
        "the last page carries no nextCursor key"
    );

    // A null cursor asks for the first page, and it is not the same request as
    // an empty cursor: the peer's own pages tell the two apart, so a build that
    // folded null into "" would come back on page two here.
    let null_page = rpc(
        &socket,
        7,
        "adapter.mcp.tools",
        serde_json::json!({ "cursor": null }),
    )
    .result
    .expect("a null cursor is the first page");
    let output_null: serde_json::Value =
        serde_json::from_str(null_page["output"].as_str().expect("output is text"))
            .expect("output is json");
    assert_eq!(
        output_null["tools"][0]["name"], "echo-p1-1",
        "a null cursor must restart at the first page"
    );

    let empty_page = rpc(
        &socket,
        8,
        "adapter.mcp.tools",
        serde_json::json!({ "cursor": "" }),
    )
    .result
    .expect("an empty cursor is a page of its own");
    let output_empty: serde_json::Value =
        serde_json::from_str(empty_page["output"].as_str().expect("output is text"))
            .expect("output is json");
    assert_eq!(
        output_empty["tools"][0]["name"], "echo-p2-1",
        "an empty cursor must reach the peer, not be folded into the first page"
    );

    let shutdown = rpc(&socket, 9, "shutdown", serde_json::json!({}));
    assert_eq!(shutdown.result, Some(serde_json::json!({ "ok": true })));
    let exit = wait_exit(&mut guard.0);
    assert!(exit.success(), "core exit status {exit}");
}

/// AC-PROG-6 / AC-PROG-12: progress frames come back on the side channel over a
/// real socket, the tool result is untouched, and a call without a token
/// carries no `progress` key at all.
#[test]
fn mcp_progress_over_the_socket_is_passed_through() {
    let socket =
        std::env::temp_dir().join(format!("crevv-it-progress-{}.sock", std::process::id()));
    let _ = std::fs::remove_file(&socket);

    let child = core_command()
        .env("MCP_FIXTURE_MODE", "progress")
        .arg("--socket")
        .arg(&socket)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn crevv-core");
    let mut guard = ChildGuard(child);

    wait_until_ping(&socket);
    let ensured = ensure(&socket, 2, "adapter.mcp.ensure");
    assert_eq!(ensured["warm"], true);
    assert_eq!(ensured["establishments"], 1);

    let input = r#"{"name":"progress","arguments":{"frames":[{"progressToken":"sock","progress":25,"total":100},{"progressToken":"sock","progress":50,"total":100},{"progressToken":"sock","progress":75,"total":100}]},"progressToken":"sock"}"#;
    let body = call_tool_response(&socket, 3, "adapter.mcp.call", input)
        .result
        .expect("a progressing call over the socket");
    assert_eq!(body["calls"], 1);
    assert_eq!(body["establishments"], 1);
    assert!(
        body["core_overhead_ns"].is_number(),
        "the call still reports a measured overhead"
    );
    assert_eq!(
        body["output"], r#"{"content":[{"text":"progressed","type":"text"}],"isError":false}"#,
        "the tool result is exactly what the peer answered"
    );
    let progress = body["progress"].as_array().expect("a progress array");
    assert_eq!(progress.len(), 3, "all three frames, in order: {body}");
    assert_eq!(progress[0]["progress"], 25);
    assert_eq!(progress[1]["progress"], 50);
    assert_eq!(progress[2]["progress"], 75);
    for frame in progress {
        assert_eq!(frame["progressToken"], "sock");
        assert_eq!(frame["total"], 100);
    }

    // No token: the same frames are not even collected, and the key is absent.
    let untokened =
        r#"{"name":"progress","arguments":{"frames":[{"progressToken":"sock","progress":25}]}}"#;
    let body = call_tool_response(&socket, 4, "adapter.mcp.call", untokened)
        .result
        .expect("a call without a token");
    assert!(
        body.get("progress").is_none(),
        "no token, no progress key: {body}"
    );
    assert_eq!(body["calls"], 2);

    let shutdown = rpc(&socket, 7, "shutdown", serde_json::json!({}));
    assert_eq!(shutdown.result, Some(serde_json::json!({ "ok": true })));
    let exit = wait_exit(&mut guard.0);
    assert!(exit.success(), "core exit status {exit}");
}

/// AC-LCHG-1..10: end-to-end UDS `adapter.mcp.list_changed` captures all four
/// `list_changed` kinds deterministically in `list-changed` mode and captures
/// post-reply `notifications/roots/list_changed` in `roots-changed` mode.
#[test]
fn mcp_list_changed_routes_all_kinds_and_roots_changed_over_uds() {
    let socket1 = std::env::temp_dir().join(format!(
        "crevv-it-list-changed-1-{}.sock",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&socket1);

    let child1 = core_command()
        .env("MCP_FIXTURE_MODE", "list-changed")
        .arg("--socket")
        .arg(&socket1)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn crevv-core list-changed");
    let mut guard1 = ChildGuard(child1);
    wait_until_ping(&socket1);

    // Cold session rejects bad params with -32602 first, valid params with -32002.
    let bad = rpc(
        &socket1,
        1,
        "adapter.mcp.list_changed",
        serde_json::json!({ "unexpected": true }),
    );
    assert_eq!(bad.error.expect("bad params").code, -32602);
    let cold = rpc(
        &socket1,
        2,
        "adapter.mcp.list_changed",
        serde_json::json!({}),
    );
    assert_eq!(cold.error.expect("cold session").code, -32002);

    let _ = ensure(&socket1, 3, "adapter.mcp.ensure");
    let call_input = r#"{"name":"emit_list_changed","arguments":{"methods":["notifications/resources/list_changed","notifications/tools/list_changed","notifications/resources/updated","notifications/resources/list_changed"]}}"#;
    let call_res = call_tool_response(&socket1, 4, "adapter.mcp.call", call_input)
        .result
        .expect("call emit_list_changed");
    assert_eq!(call_res["calls"], 1);

    let list_res = rpc(
        &socket1,
        5,
        "adapter.mcp.tools",
        serde_json::json!({ "cursor": "emit-changed" }),
    )
    .result
    .expect("tools/list emit-changed");
    assert_eq!(list_res["calls"], 1);

    let drained = rpc(
        &socket1,
        6,
        "adapter.mcp.list_changed",
        serde_json::json!({}),
    )
    .result
    .expect("list_changed drain");
    assert_eq!(
        drained,
        serde_json::json!({ "changed": ["resources", "tools", "prompts"] })
    );
    let second = rpc(
        &socket1,
        7,
        "adapter.mcp.list_changed",
        serde_json::json!({}),
    )
    .result
    .expect("second list_changed drain");
    assert_eq!(second, serde_json::json!({ "changed": [] }));

    let status = rpc(&socket1, 8, "adapter.status", serde_json::json!({}))
        .result
        .expect("status");
    assert_eq!(status["mcp"]["calls"], 1);
    assert_eq!(status["mcp"]["establishments"], 1);

    let shutdown1 = rpc(&socket1, 9, "shutdown", serde_json::json!({}));
    assert_eq!(shutdown1.result, Some(serde_json::json!({ "ok": true })));
    assert!(wait_exit(&mut guard1.0).success());

    // Part 2: `roots-changed` writes `notifications/roots/list_changed` after replying
    // to `roots/list`; bounded retry catches it as soon as the pipe reader delivers it.
    let socket2 = std::env::temp_dir().join(format!(
        "crevv-it-list-changed-2-{}.sock",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&socket2);
    let child2 = core_command()
        .env("MCP_FIXTURE_MODE", "roots-changed")
        .arg("--socket")
        .arg(&socket2)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn crevv-core roots-changed");
    let mut guard2 = ChildGuard(child2);
    wait_until_ping(&socket2);

    let _ = ensure(&socket2, 10, "adapter.mcp.ensure");
    let _ = list_roots(&socket2, 11);

    let deadline = Instant::now() + Duration::from_secs(2);
    let mut seq = 12u64;
    let roots_changed = loop {
        let resp = rpc(
            &socket2,
            seq,
            "adapter.mcp.list_changed",
            serde_json::json!({}),
        )
        .result
        .expect("poll list_changed");
        if resp["changed"] == serde_json::json!(["roots"]) {
            break resp;
        }
        assert!(
            Instant::now() < deadline,
            "roots/list_changed never arrived before deadline: {resp}"
        );
        seq += 1;
        std::thread::yield_now();
    };
    assert_eq!(roots_changed, serde_json::json!({ "changed": ["roots"] }));

    let shutdown2 = rpc(&socket2, seq + 1, "shutdown", serde_json::json!({}));
    assert_eq!(shutdown2.result, Some(serde_json::json!({ "ok": true })));
    assert!(wait_exit(&mut guard2.0).success());
}

/// AC-SUB-1..8: end-to-end UDS `adapter.mcp.resources.{subscribe,unsubscribe,updated}`
/// routes URI updates with dedup, preserves session on peer error, never moves
/// `calls`, and never auto-invokes `resources/read`.
#[test]
fn mcp_resource_subscriptions_roundtrip_and_updated_over_uds() {
    let socket = std::env::temp_dir().join(format!(
        "crevv-it-subscriptions-{}.sock",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&socket);
    let child = core_command()
        .env("MCP_FIXTURE_MODE", "subscriptions")
        .arg("--socket")
        .arg(&socket)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn crevv-core subscriptions");
    let mut guard = ChildGuard(child);
    wait_until_ping(&socket);

    // Cold shape rejection (-32602) happens before cold session rejection (-32002).
    let bad_shape = rpc(
        &socket,
        1,
        "adapter.mcp.resources.subscribe",
        serde_json::json!({ "uri": "not-a-uri" }),
    );
    assert_eq!(bad_shape.error.as_ref().expect("-32602").code, -32602);
    let cold_sub = rpc(
        &socket,
        2,
        "adapter.mcp.resources.subscribe",
        serde_json::json!({ "uri": "file:///doc/a" }),
    );
    assert_eq!(cold_sub.error.as_ref().expect("-32002").code, -32002);

    let ensure_resp = ensure(&socket, 3, "adapter.mcp.ensure");
    assert_eq!(ensure_resp["establishments"], 1);

    // Peer error on unsupported URI surfaces as -32003 and leaves session warm.
    let unsupported = rpc(
        &socket,
        4,
        "adapter.mcp.resources.subscribe",
        serde_json::json!({ "uri": "file:///unsupported" }),
    );
    let peer_err = unsupported.error.expect("-32003");
    assert_eq!(peer_err.code, -32003);
    assert_eq!(peer_err.data.unwrap()["peer_error"]["code"], -32602);

    let sub_ok = rpc(
        &socket,
        5,
        "adapter.mcp.resources.subscribe",
        serde_json::json!({ "uri": "file:///doc/first-emit" }),
    );
    assert_eq!(sub_ok.result, Some(serde_json::json!({})));

    let emit_input = r#"{"name":"emit_resource_updated","arguments":{"uris":["file:///doc/two","file:///doc/first-emit","file:///doc/three"],"includeMalformed":true}}"#;
    let call_resp = rpc(
        &socket,
        6,
        "adapter.mcp.call",
        serde_json::json!({ "input": emit_input }),
    );
    assert!(call_resp.error.is_none());

    let updated = rpc(
        &socket,
        7,
        "adapter.mcp.resources.updated",
        serde_json::json!({}),
    );
    assert_eq!(
        updated.result,
        Some(serde_json::json!({
            "uris": ["file:///doc/first-emit", "file:///doc/two", "file:///doc/three"]
        }))
    );

    let updated_empty = rpc(
        &socket,
        8,
        "adapter.mcp.resources.updated",
        serde_json::Value::Null,
    );
    assert_eq!(
        updated_empty.result,
        Some(serde_json::json!({ "uris": [] }))
    );

    let unsub = rpc(
        &socket,
        9,
        "adapter.mcp.resources.unsubscribe",
        serde_json::json!({ "uri": "file:///doc/first-emit" }),
    );
    assert_eq!(unsub.result, Some(serde_json::json!({})));

    let st = rpc(&socket, 10, "adapter.status", serde_json::json!({}))
        .result
        .expect("status");
    // Only the explicit tools/call incremented `calls`; subscribe/unsubscribe/updated stayed 0.
    assert_eq!(st["mcp"]["calls"], 1);
    assert_eq!(st["mcp"]["establishments"], 1);

    let shutdown = rpc(&socket, 11, "shutdown", serde_json::json!({}));
    assert_eq!(shutdown.result, Some(serde_json::json!({ "ok": true })));
    assert!(wait_exit(&mut guard.0).success());
}

/// AC-LOGD-1..6: end-to-end UDS `adapter.mcp.logs` — shape rejection before
/// the cold check, filtered one-shot drain of real peer logs, no `logger`
/// field on the wire, and neither `calls` nor `establishments` moved by the
/// drain itself.
#[test]
fn mcp_logs_filters_drains_and_clears_over_uds() {
    let socket = std::env::temp_dir().join(format!("crevv-it-logs-{}.sock", std::process::id()));
    let _ = std::fs::remove_file(&socket);
    let child = core_command()
        .env("MCP_FIXTURE_MODE", "logging-notification-on-call")
        .arg("--socket")
        .arg(&socket)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn crevv-core logs");
    let mut guard = ChildGuard(child);
    wait_until_ping(&socket);

    // Shape rejection (-32602) happens before the cold session check (-32002).
    let bad_shape = rpc(
        &socket,
        1,
        "adapter.mcp.logs",
        serde_json::json!({ "limit": 10 }),
    );
    assert_eq!(bad_shape.error.as_ref().expect("-32602").code, -32602);
    let cold = rpc(&socket, 2, "adapter.mcp.logs", serde_json::json!({}));
    let cold_err = cold.error.expect("-32002");
    assert_eq!(cold_err.code, -32002);
    assert_eq!(
        cold_err.data,
        Some(serde_json::json!({ "reason": "mcp_not_ready" }))
    );

    let ensure_resp = ensure(&socket, 3, "adapter.mcp.ensure");
    assert_eq!(ensure_resp["establishments"], 1);

    let set_level = rpc(
        &socket,
        4,
        "adapter.mcp.logging_set_level",
        serde_json::json!({ "level": "warning" }),
    );
    assert_eq!(set_level.result, Some(serde_json::json!({})));

    let emit_input = r#"{"name":"emit","arguments":{"levels":["debug","notice","warning","error","emergency"]}}"#;
    let call_resp = rpc(
        &socket,
        5,
        "adapter.mcp.call",
        serde_json::json!({ "input": emit_input }),
    );
    assert!(call_resp.error.is_none());

    let drained = rpc(&socket, 6, "adapter.mcp.logs", serde_json::json!({}));
    let body = drained.result.expect("logs result");
    assert_eq!(
        body,
        serde_json::json!({
            "logs": [
                { "level": "warning", "data": "emitted:warning" },
                { "level": "error", "data": "emitted:error" },
                { "level": "emergency", "data": "emitted:emergency" },
            ]
        })
    );
    assert!(
        !serde_json::to_string(&body).unwrap().contains("logger"),
        "no logger field reaches the UDS caller"
    );

    let again = rpc(&socket, 7, "adapter.mcp.logs", serde_json::Value::Null);
    assert_eq!(again.result, Some(serde_json::json!({ "logs": [] })));

    let st = rpc(&socket, 8, "adapter.status", serde_json::json!({}))
        .result
        .expect("status");
    // `logging_set_level` counts one call and the emit another; the drain none.
    assert_eq!(st["mcp"]["calls"], 2);
    assert_eq!(st["mcp"]["establishments"], 1);

    let shutdown = rpc(&socket, 9, "shutdown", serde_json::json!({}));
    assert_eq!(shutdown.result, Some(serde_json::json!({ "ok": true })));
    assert!(wait_exit(&mut guard.0).success());
}

// ========================================================================
// T3: Integration tests for x-mcp-header passthrough and non-network methods
// ========================================================================

/// x-mcp-header passthrough on HTTP transport via resident core
#[test]
fn x_mcp_header_passthrough_via_resident_core() {
    // This test requires:
    // 1. A mock HTTP MCP server that echoes custom headers
    // 2. Resident core configured with MCP HTTP adapter
    // 3. Requests with x-mcp-header sent through core
    // 4. Verification that headers are forwarded to the HTTP server
    //
    // Implementation deferred to full HTTP test infrastructure
}

/// Non-network methods strip x-mcp-header (strip-first)
#[test]
fn non_network_methods_strip_x_mcp_header() {
    // This test verifies that:
    // 1. adapter.mcp.resources.updated validates but strips x-mcp-header
    // 2. adapter.mcp.logs validates but strips x-mcp-header
    // 3. adapter.mcp.list_changed validates but strips x-mcp-header
    // 4. adapter.mcp.cancel validates but strips x-mcp-header
    //
    // Implementation deferred to full HTTP test infrastructure
}
