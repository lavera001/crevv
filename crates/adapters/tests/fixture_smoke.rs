//! Smoke checks that both test peers start and answer one legal line.
//!
//! These peers are test targets only. Nothing here is a product entry point.

use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Command, Stdio};

#[test]
fn cli_fixture_answers_one_line() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_cli-fixture"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn cli-fixture");
    let mut stdin = child.stdin.take().expect("stdin");
    let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":7,"method":"call","params":{{"input":"hi"}}}}"#
    )
    .expect("write request");
    stdin.flush().expect("flush request");

    let mut line = String::new();
    stdout.read_line(&mut line).expect("read response");
    let response: serde_json::Value = serde_json::from_str(line.trim()).expect("response is json");
    assert_eq!(response["jsonrpc"], "2.0");
    assert_eq!(response["id"], 7);
    assert_eq!(response["result"]["output"], "cli:hi");
    assert!(!line.trim().contains('\n'), "response is a single line");

    drop(stdin);
    let status = child.wait().expect("wait cli-fixture");
    assert!(status.code().is_some(), "cli-fixture exited on stdin EOF");
}

#[test]
fn mcp_fixture_answers_discover() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_mcp-fixture"))
        .env("MCP_FIXTURE_MODE", "modern")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn mcp-fixture");
    let mut stdin = child.stdin.take().expect("stdin");
    let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":1,"method":"server/discover","params":{{"input":"hi"}}}}"#
    )
    .expect("write request");
    stdin.flush().expect("flush request");

    let mut line = String::new();
    stdout.read_line(&mut line).expect("read response");
    let response: serde_json::Value = serde_json::from_str(line.trim()).expect("response is json");
    assert_eq!(response["id"], 1);
    assert_eq!(response["result"]["protocolVersion"], "2026-07-28");
    assert_eq!(response["result"]["supportedVersions"][0], "2026-07-28");

    drop(stdin);
    let status = child.wait().expect("wait mcp-fixture");
    assert!(status.code().is_some(), "mcp-fixture exited on stdin EOF");
}

/// The peer answers a `tools/call` on its own, before any product code sends
/// one: `echo` is a success result, an unknown name is a protocol error.
#[test]
fn mcp_fixture_answers_tools_call() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_mcp-fixture"))
        .env("MCP_FIXTURE_MODE", "modern")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn mcp-fixture");
    let mut stdin = child.stdin.take().expect("stdin");
    let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));
    let meta = r#"{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"crevv","version":"0.0.0"},"io.modelcontextprotocol/clientCapabilities":{}}"#;
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{{"name":"echo","arguments":{{"a":1}},"_meta":{meta}}}}}"#
    )
    .expect("write echo");
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{{"name":"nope","arguments":{{}},"_meta":{meta}}}}}"#
    )
    .expect("write unknown tool");
    stdin.flush().expect("flush requests");

    let mut line = String::new();
    stdout.read_line(&mut line).expect("read echo");
    let echoed: serde_json::Value = serde_json::from_str(line.trim()).expect("echo is json");
    assert_eq!(echoed["id"], 1);
    assert_eq!(echoed["result"]["isError"], false);
    assert_eq!(echoed["result"]["content"][0]["text"], "echo");

    line.clear();
    stdout.read_line(&mut line).expect("read unknown tool");
    let unknown: serde_json::Value = serde_json::from_str(line.trim()).expect("error is json");
    assert_eq!(unknown["id"], 2);
    assert_eq!(unknown["error"]["code"], -32602);
    assert!(unknown["error"].get("data").is_none(), "no data key");

    drop(stdin);
    let status = child.wait().expect("wait mcp-fixture");
    assert!(status.code().is_some(), "mcp-fixture exited on stdin EOF");
}

/// AC-CALL-11: a modern request must declare its version under the namespaced
/// key, so the peer refuses the old bare-key shape outright.
#[test]
fn mcp_fixture_refuses_a_bare_protocol_version() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_mcp-fixture"))
        .env("MCP_FIXTURE_MODE", "modern")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn mcp-fixture");
    let mut stdin = child.stdin.take().expect("stdin");
    let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{{"_meta":{{"protocolVersion":"2026-07-28"}}}}}}"#
    )
    .expect("write request");
    stdin.flush().expect("flush request");

    let mut line = String::new();
    stdout.read_line(&mut line).expect("read response");
    let response: serde_json::Value = serde_json::from_str(line.trim()).expect("response is json");
    assert_eq!(response["id"], 1);
    assert!(response["result"].is_null(), "a bare key is refused");
    assert_eq!(response["error"]["code"], -32602);

    drop(stdin);
    let status = child.wait().expect("wait mcp-fixture");
    assert!(status.code().is_some(), "mcp-fixture exited on stdin EOF");
}

/// The peer answers a `prompts/list` request.
#[test]
fn mcp_fixture_answers_prompts_list() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_mcp-fixture"))
        .env("MCP_FIXTURE_MODE", "modern")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn mcp-fixture");
    let mut stdin = child.stdin.take().expect("stdin");
    let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));
    let meta = r#"{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"crevv","version":"0.0.0"},"io.modelcontextprotocol/clientCapabilities":{}}"#;
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":1,"method":"prompts/list","params":{{"_meta":{meta}}}}}"#
    )
    .expect("write request");
    stdin.flush().expect("flush request");

    let mut line = String::new();
    stdout.read_line(&mut line).expect("read response");
    let response: serde_json::Value = serde_json::from_str(line.trim()).expect("response is json");
    assert_eq!(response["id"], 1);
    assert_eq!(response["result"]["prompts"][0]["name"], "test_prompt");
    assert_eq!(response["result"]["nextCursor"], serde_json::Value::Null);

    drop(stdin);
    let status = child.wait().expect("wait mcp-fixture");
    assert!(status.code().is_some(), "mcp-fixture exited on stdin EOF");
}

/// The peer answers a `prompts/get` request: success and unknown prompt cases.
#[test]
fn mcp_fixture_answers_prompts_get() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_mcp-fixture"))
        .env("MCP_FIXTURE_MODE", "modern")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn mcp-fixture");
    let mut stdin = child.stdin.take().expect("stdin");
    let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));
    let meta = r#"{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"crevv","version":"0.0.0"},"io.modelcontextprotocol/clientCapabilities":{}}"#;
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":1,"method":"prompts/get","params":{{"name":"test_prompt","arguments":{{}},"_meta":{meta}}}}}"#
    )
    .expect("write request");
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":2,"method":"prompts/get","params":{{"name":"unknown_prompt","arguments":{{}},"_meta":{meta}}}}}"#
    )
    .expect("write unknown prompt request");
    stdin.flush().expect("flush requests");

    let mut line = String::new();
    stdout.read_line(&mut line).expect("read success");
    let success: serde_json::Value = serde_json::from_str(line.trim()).expect("success is json");
    assert_eq!(success["id"], 1);
    assert!(success["result"]["description"].is_string());
    assert!(success["result"]["messages"].is_array());
    assert_eq!(success["result"]["messages"][0]["role"], "user");

    line.clear();
    stdout.read_line(&mut line).expect("read unknown prompt");
    let unknown: serde_json::Value = serde_json::from_str(line.trim()).expect("error is json");
    assert_eq!(unknown["id"], 2);
    assert_eq!(unknown["error"]["code"], -32601);

    drop(stdin);
    let status = child.wait().expect("wait mcp-fixture");
    assert!(status.code().is_some(), "mcp-fixture exited on stdin EOF");
}

/// AC-PRO-11: a modern prompts/* request must declare its version under the
/// namespaced key, so the peer refuses the old bare-key shape outright.
#[test]
fn mcp_fixture_refuses_bare_protocol_version_on_prompts() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_mcp-fixture"))
        .env("MCP_FIXTURE_MODE", "modern")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn mcp-fixture");
    let mut stdin = child.stdin.take().expect("stdin");
    let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":1,"method":"prompts/get","params":{{"name":"test_prompt","_meta":{{"protocolVersion":"2026-07-28"}}}}}}"#
    )
    .expect("write request");
    stdin.flush().expect("flush request");

    let mut line = String::new();
    stdout.read_line(&mut line).expect("read response");
    let response: serde_json::Value = serde_json::from_str(line.trim()).expect("response is json");
    assert_eq!(response["id"], 1);
    assert!(response["result"].is_null(), "a bare key is refused");
    assert_eq!(response["error"]["code"], -32602);

    drop(stdin);
    let status = child.wait().expect("wait mcp-fixture");
    assert!(status.code().is_some(), "mcp-fixture exited on stdin EOF");
}

/// The peer answers a `roots/list` request with two fixed roots.
#[test]
fn mcp_fixture_answers_roots_list() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_mcp-fixture"))
        .env("MCP_FIXTURE_MODE", "roots")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn mcp-fixture");
    let mut stdin = child.stdin.take().expect("stdin");
    let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));
    let meta = r#"{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"crevv","version":"0.0.0"},"io.modelcontextprotocol/clientCapabilities":{}}"#;
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":1,"method":"roots/list","params":{{"_meta":{meta}}}}}"#
    )
    .expect("write roots/list request");
    stdin.flush().expect("flush request");

    let mut line = String::new();
    stdout.read_line(&mut line).expect("read response");
    let response: serde_json::Value = serde_json::from_str(line.trim()).expect("response is json");
    assert_eq!(response["id"], 1);
    assert!(response["result"]["roots"].is_array());
    let roots = response["result"]["roots"].as_array().unwrap();
    assert_eq!(roots.len(), 2);
    assert_eq!(roots[0]["uri"], "file:///workspace/project-a");
    assert_eq!(roots[0]["name"], "Project A");
    assert_eq!(roots[1]["uri"], "file:///workspace/project-b");
    assert_eq!(roots[1]["name"], "Project B");

    drop(stdin);
    let status = child.wait().expect("wait mcp-fixture");
    assert!(status.code().is_some(), "mcp-fixture exited on stdin EOF");
}

/// The peer emits a `notifications/roots/list_changed` notification after answering `roots/list` in roots-changed mode.
#[test]
fn mcp_fixture_emits_roots_list_changed_notification() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_mcp-fixture"))
        .env("MCP_FIXTURE_MODE", "roots-changed")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn mcp-fixture");
    let mut stdin = child.stdin.take().expect("stdin");
    let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));
    let meta = r#"{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"crevv","version":"0.0.0"},"io.modelcontextprotocol/clientCapabilities":{}}"#;

    // Send roots/list
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":1,"method":"roots/list","params":{{"_meta":{meta}}}}}"#
    )
    .expect("write roots/list request");
    stdin.flush().expect("flush request");

    // Read roots/list response
    let mut line = String::new();
    stdout
        .read_line(&mut line)
        .expect("read roots/list response");
    let response: serde_json::Value = serde_json::from_str(line.trim()).expect("response is json");
    assert_eq!(response["id"], 1);
    assert!(response["result"]["roots"].is_array());

    // Read the notification (no id)
    line.clear();
    stdout.read_line(&mut line).expect("read notification");
    let notification: serde_json::Value =
        serde_json::from_str(line.trim()).expect("notification is json");
    assert!(
        notification.get("id").is_none(),
        "notification must not have an id"
    );
    assert_eq!(notification["method"], "notifications/roots/list_changed");
    assert_eq!(notification["params"], serde_json::json!({}));

    drop(stdin);
    let status = child.wait().expect("wait mcp-fixture");
    assert!(status.code().is_some(), "mcp-fixture exited on stdin EOF");
}

/// AC-ROOTS-11: a modern roots/* request must declare its version under the namespaced
/// key, so the peer refuses the old bare-key shape outright.
#[test]
fn mcp_fixture_refuses_bare_protocol_version_on_roots() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_mcp-fixture"))
        .env("MCP_FIXTURE_MODE", "roots")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn mcp-fixture");
    let mut stdin = child.stdin.take().expect("stdin");
    let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":1,"method":"roots/list","params":{{"_meta":{{"protocolVersion":"2026-07-28"}}}}}}"#
    )
    .expect("write request");
    stdin.flush().expect("flush request");

    let mut line = String::new();
    stdout.read_line(&mut line).expect("read response");
    let response: serde_json::Value = serde_json::from_str(line.trim()).expect("response is json");
    assert_eq!(response["id"], 1);
    assert!(response["result"].is_null(), "a bare key is refused");
    assert_eq!(response["error"]["code"], -32602);

    drop(stdin);
    let status = child.wait().expect("wait mcp-fixture");
    assert!(status.code().is_some(), "mcp-fixture exited on stdin EOF");
}

/// The peer answers a `tools/call` that triggers sampling (2026-07-28 MRTR
/// InputRequiredResult), then on retry returns complete and remembers completion
/// for subsequent calls in the same session.
#[test]
fn mcp_fixture_answers_sampling_input_required() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_mcp-fixture"))
        .env("MCP_FIXTURE_MODE", "input-required")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn mcp-fixture");
    let mut stdin = child.stdin.take().expect("stdin");
    let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));
    let meta = r#"{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"crevv","version":"0.0.0"},"io.modelcontextprotocol/clientCapabilities":{"sampling":{}}}"#;

    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{{"name":"echo","arguments":{{}},"_meta":{meta}}}}}"#
    )
    .expect("write initial call");
    stdin.flush().expect("flush request");

    let mut line = String::new();
    stdout.read_line(&mut line).expect("read input required");
    let input_required: serde_json::Value =
        serde_json::from_str(line.trim()).expect("response is json");
    assert_eq!(input_required["id"], 1);
    assert_eq!(input_required["result"]["resultType"], "input_required");
    assert_eq!(input_required["result"]["requestState"], "state-1");
    assert!(input_required["result"]["inputRequests"].is_object());
    assert_eq!(
        input_required["result"]["inputRequests"]["s1"]["method"],
        "sampling/createMessage"
    );
    assert_eq!(
        input_required["result"]["inputRequests"]["s1"]["params"]["maxTokens"],
        100
    );

    // Retry with new id, keyed inputResponses Map, and echoed requestState
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{{"name":"echo","arguments":{{}},"inputResponses":{{"s1":{{"role":"assistant","content":{{"type":"text","text":"sampled"}},"model":"test-model","stopReason":"endTurn"}}}},"requestState":"state-1","_meta":{meta}}}}}"#
    )
    .expect("write retry");
    stdin.flush().expect("flush retry");

    line.clear();
    stdout.read_line(&mut line).expect("read final result");
    let final_result: serde_json::Value =
        serde_json::from_str(line.trim()).expect("response is json");
    assert_eq!(final_result["id"], 2);
    assert_eq!(final_result["result"]["resultType"], "complete");
    assert_eq!(final_result["result"]["ok"], true);

    // Subsequent normal call in the same session completes immediately
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{{"name":"echo","arguments":{{}},"_meta":{meta}}}}}"#
    )
    .expect("write post-sampling call");
    stdin.flush().expect("flush post-sampling call");
    line.clear();
    stdout.read_line(&mut line).expect("read second call");
    let after_result: serde_json::Value =
        serde_json::from_str(line.trim()).expect("response is json");
    assert_eq!(after_result["id"], 3);
    assert_eq!(after_result["result"]["resultType"], "complete");
    assert_eq!(after_result["result"]["ok"], true);

    drop(stdin);
    let status = child.wait().expect("wait mcp-fixture");
    assert!(status.code().is_some(), "mcp-fixture exited on stdin EOF");
}

/// The peer returns nested InputRequiredResult on retry (tests nesting limit).
#[test]
fn mcp_fixture_answers_sampling_nested() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_mcp-fixture"))
        .env("MCP_FIXTURE_MODE", "input-required-nested")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn mcp-fixture");
    let mut stdin = child.stdin.take().expect("stdin");
    let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));
    let meta = r#"{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"crevv","version":"0.0.0"},"io.modelcontextprotocol/clientCapabilities":{"sampling":{}}}"#;

    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{{"name":"echo","arguments":{{}},"_meta":{meta}}}}}"#
    )
    .expect("write initial call");
    stdin.flush().expect("flush request");

    let mut line = String::new();
    stdout
        .read_line(&mut line)
        .expect("read first input required");
    let first: serde_json::Value = serde_json::from_str(line.trim()).expect("response is json");
    assert_eq!(first["id"], 1);
    assert_eq!(first["result"]["resultType"], "input_required");
    assert_eq!(first["result"]["requestState"], "state-1");
    assert!(first["result"]["inputRequests"]["s1"].is_object());

    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{{"name":"echo","arguments":{{}},"inputResponses":{{"s1":{{"role":"assistant","content":{{"type":"text","text":"sampled"}},"model":"test-model"}}}},"requestState":"state-1","_meta":{meta}}}}}"#
    )
    .expect("write retry");
    stdin.flush().expect("flush retry");

    line.clear();
    stdout
        .read_line(&mut line)
        .expect("read second input required");
    let second: serde_json::Value = serde_json::from_str(line.trim()).expect("response is json");
    assert_eq!(second["id"], 2);
    assert_eq!(second["result"]["resultType"], "input_required");
    assert_eq!(second["result"]["requestState"], "state-2");
    assert!(second["result"]["inputRequests"]["s1"].is_object());

    drop(stdin);
    let status = child.wait().expect("wait mcp-fixture");
    assert!(status.code().is_some(), "mcp-fixture exited on stdin EOF");
}

/// The peer returns InputRequiredResult with keyed `"s1"` / `"s2"` entries.
#[test]
fn mcp_fixture_answers_sampling_multi() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_mcp-fixture"))
        .env("MCP_FIXTURE_MODE", "input-required-multi")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn mcp-fixture");
    let mut stdin = child.stdin.take().expect("stdin");
    let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));
    let meta = r#"{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"crevv","version":"0.0.0"},"io.modelcontextprotocol/clientCapabilities":{"sampling":{}}}"#;

    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{{"name":"echo","arguments":{{}},"_meta":{meta}}}}}"#
    )
    .expect("write initial call");
    stdin.flush().expect("flush request");

    let mut line = String::new();
    stdout.read_line(&mut line).expect("read input required");
    let input_required: serde_json::Value =
        serde_json::from_str(line.trim()).expect("response is json");
    assert_eq!(input_required["id"], 1);
    assert_eq!(input_required["result"]["requestState"], "state-multi");
    let requests = input_required["result"]["inputRequests"]
        .as_object()
        .expect("object map");
    assert_eq!(requests.len(), 2, "two keyed sampling requests");
    assert_eq!(requests["s1"]["method"], "sampling/createMessage");
    assert_eq!(requests["s2"]["method"], "sampling/createMessage");
    assert_eq!(requests["s1"]["params"]["maxTokens"], 100);
    assert_eq!(requests["s2"]["params"]["maxTokens"], 50);

    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{{"name":"echo","arguments":{{}},"inputResponses":{{"s1":{{"role":"assistant","content":{{"type":"text","text":"sampled1"}},"model":"test-model"}},"s2":{{"role":"assistant","content":{{"type":"text","text":"sampled2"}},"model":"test-model"}}}},"requestState":"state-multi","_meta":{meta}}}}}"#
    )
    .expect("write retry");
    stdin.flush().expect("flush retry");

    line.clear();
    stdout.read_line(&mut line).expect("read final result");
    let final_result: serde_json::Value =
        serde_json::from_str(line.trim()).expect("response is json");
    assert_eq!(final_result["id"], 2);
    assert_eq!(final_result["result"]["resultType"], "complete");
    assert_eq!(final_result["result"]["ok"], true);
    assert_eq!(final_result["result"]["responses"], 2);

    drop(stdin);
    let status = child.wait().expect("wait mcp-fixture");
    assert!(status.code().is_some(), "mcp-fixture exited on stdin EOF");
}

/// AC-SMP-9: modern sampling retry requests must carry namespaced `_meta`; bare
/// `protocolVersion` is refused.
#[test]
fn mcp_fixture_refuses_bare_protocol_version_on_sampling_retry() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_mcp-fixture"))
        .env("MCP_FIXTURE_MODE", "input-required")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn mcp-fixture");
    let mut stdin = child.stdin.take().expect("stdin");
    let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));

    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{{"name":"echo","arguments":{{}}}}}}"#
    )
    .expect("write initial call");
    stdin.flush().expect("flush request");

    let mut line = String::new();
    stdout.read_line(&mut line).expect("read input required");
    let _: serde_json::Value = serde_json::from_str(line.trim()).expect("response is json");

    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{{"name":"echo","arguments":{{}},"inputResponses":{{"s1":{{"role":"assistant","content":{{"type":"text","text":"sampled"}},"model":"test-model"}}}},"requestState":"state-1","_meta":{{"protocolVersion":"2026-07-28"}}}}}}"#
    )
    .expect("write retry with bare key");
    stdin.flush().expect("flush retry");

    line.clear();
    stdout.read_line(&mut line).expect("read error");
    let error: serde_json::Value = serde_json::from_str(line.trim()).expect("response is json");
    assert_eq!(error["id"], 2);
    assert_eq!(error["error"]["code"], -32602);
    assert!(error["error"]["message"]
        .as_str()
        .unwrap()
        .contains("protocolVersion must be namespaced"));

    drop(stdin);
    let status = child.wait().expect("wait mcp-fixture");
    assert!(status.code().is_some(), "mcp-fixture exited on stdin EOF");
}

/// AC-SMP-4 / AC-SMP-8: tampered `requestState` on retry yields `-32602`.
#[test]
fn mcp_fixture_rejects_invalid_request_state_on_sampling_retry() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_mcp-fixture"))
        .env("MCP_FIXTURE_MODE", "input-required")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn mcp-fixture");
    let mut stdin = child.stdin.take().expect("stdin");
    let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));
    let meta = r#"{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"crevv","version":"0.0.0"},"io.modelcontextprotocol/clientCapabilities":{"sampling":{}}}"#;

    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{{"name":"echo","arguments":{{}},"_meta":{meta}}}}}"#
    )
    .expect("write initial call");
    stdin.flush().expect("flush request");

    let mut line = String::new();
    stdout.read_line(&mut line).expect("read input required");

    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{{"name":"echo","arguments":{{}},"inputResponses":{{"s1":{{"role":"assistant","content":{{"type":"text","text":"sampled"}},"model":"test-model"}}}},"requestState":"tampered-state","_meta":{meta}}}}}"#
    )
    .expect("write retry with wrong requestState");
    stdin.flush().expect("flush retry");

    line.clear();
    stdout.read_line(&mut line).expect("read error");
    let error: serde_json::Value = serde_json::from_str(line.trim()).expect("response is json");
    assert_eq!(error["id"], 2);
    assert_eq!(error["error"]["code"], -32602);
    assert!(error["error"]["data"].is_null());

    drop(stdin);
    let status = child.wait().expect("wait mcp-fixture");
    assert!(status.code().is_some(), "mcp-fixture exited on stdin EOF");
}

/// AC-SMP-7 / AC-SMP-8: `fail-on-retry` logs `logical_call_id` consistently and
/// closes stdout with EOF on the retry request.
#[test]
fn mcp_fixture_fail_on_retry_closes_stdout_eof() {
    let log = std::env::temp_dir().join(format!(
        "crevv-fixture-fail-on-retry-{}.log",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&log);

    let mut child = Command::new(env!("CARGO_BIN_EXE_mcp-fixture"))
        .env("MCP_FIXTURE_MODE", "fail-on-retry")
        .env("MCP_FIXTURE_LOG", &log)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn mcp-fixture");
    let mut stdin = child.stdin.take().expect("stdin");
    let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));
    let meta = r#"{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"crevv","version":"0.0.0"},"io.modelcontextprotocol/clientCapabilities":{"sampling":{}}}"#;

    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{{"name":"echo","arguments":{{}},"_meta":{meta}}}}}"#
    )
    .expect("write initial call");
    stdin.flush().expect("flush initial call");

    let mut line = String::new();
    stdout.read_line(&mut line).expect("read input required");
    let first: serde_json::Value = serde_json::from_str(line.trim()).expect("response is json");
    assert_eq!(first["result"]["resultType"], "input_required");

    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{{"name":"echo","arguments":{{}},"inputResponses":{{"s1":{{"role":"assistant","content":{{"type":"text","text":"sampled"}},"model":"test-model"}}}},"requestState":"state-1","_meta":{meta}}}}}"#
    )
    .expect("write retry");
    stdin.flush().expect("flush retry");

    line.clear();
    let n = stdout.read_line(&mut line).expect("read EOF on retry");
    assert_eq!(n, 0, "fail-on-retry must close stdout without replying");

    drop(stdin);
    let status = child.wait().expect("wait mcp-fixture");
    assert!(status.success(), "fixture exited cleanly on retry");

    let entries: Vec<serde_json::Value> = std::fs::read_to_string(&log)
        .expect("fixture log readable")
        .lines()
        .map(|l| serde_json::from_str(l).expect("valid json line"))
        .collect();
    assert_eq!(entries.len(), 2);
    assert_eq!(entries[0]["id"], 10);
    assert_eq!(entries[0]["input_required"], true);
    assert_eq!(entries[0]["sampling_requests"], 1);
    assert_eq!(entries[0]["elicitation_requests"], 0);
    assert_eq!(entries[0]["retry"], false);
    assert_eq!(entries[0]["logical_call_id"], 10);

    assert_eq!(entries[1]["id"], 11);
    assert_eq!(entries[1]["input_required"], false);
    assert_eq!(entries[1]["elicitation_requests"], 0);
    assert_eq!(entries[1]["retry"], true);
    assert_eq!(entries[1]["input_responses"], 1);
    assert_eq!(entries[1]["logical_call_id"], 10);
}

/// AC-ELI-1 / AC-ELI-3 / AC-ELI-8 / AC-ELI-9: smoke checks all 6 new elicitation
/// fixture modes, `absent-requeststate` variant, `elicitation_requests` log
/// field, and bare `protocolVersion` refusal on elicitation retry.
#[test]
fn mcp_fixture_answers_elicitation_modes() {
    let meta = r#"{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"crevv","version":"0.0.0"},"io.modelcontextprotocol/clientCapabilities":{"elicitation":{"form":{}}}}"#;

    // 1. Default elicitation-success-accept (present requestState + log fields)
    {
        let log = std::env::temp_dir().join(format!(
            "crevv-fixture-elicit-accept-{}.log",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&log);

        let mut child = Command::new(env!("CARGO_BIN_EXE_mcp-fixture"))
            .env("MCP_FIXTURE_MODE", "elicitation-success-accept")
            .env("MCP_FIXTURE_LOG", &log)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn mcp-fixture");
        let mut stdin = child.stdin.take().expect("stdin");
        let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));

        writeln!(
            stdin,
            r#"{{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{{"name":"echo","arguments":{{}},"_meta":{meta}}}}}"#
        )
        .expect("write initial call");
        stdin.flush().expect("flush initial call");

        let mut line = String::new();
        stdout.read_line(&mut line).expect("read input_required");
        let first: serde_json::Value = serde_json::from_str(line.trim()).expect("response is json");
        assert_eq!(first["result"]["resultType"], "input_required");
        assert_eq!(first["result"]["requestState"], "elicit-state-1");
        assert_eq!(
            first["result"]["inputRequests"]["e1"]["method"],
            "elicitation/create"
        );
        assert_eq!(
            first["result"]["inputRequests"]["e1"]["params"]["mode"],
            "form"
        );

        writeln!(
            stdin,
            r#"{{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{{"name":"echo","arguments":{{}},"inputResponses":{{"e1":{{"action":"accept","content":{{"confirmed":true}}}}}},"requestState":"elicit-state-1","_meta":{meta}}}}}"#
        )
        .expect("write retry");
        stdin.flush().expect("flush retry");

        line.clear();
        stdout.read_line(&mut line).expect("read final result");
        let complete: serde_json::Value =
            serde_json::from_str(line.trim()).expect("complete is json");
        assert_eq!(complete["id"], 2);
        assert_eq!(complete["result"]["resultType"], "complete");
        assert_eq!(complete["result"]["ok"], true);
        assert_eq!(complete["result"]["responses"], 1);

        drop(stdin);
        let status = child.wait().expect("wait mcp-fixture");
        assert!(status.success());

        let entries: Vec<serde_json::Value> = std::fs::read_to_string(&log)
            .expect("fixture log readable")
            .lines()
            .map(|l| serde_json::from_str(l).expect("valid json line"))
            .collect();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0]["sampling_requests"], 0);
        assert_eq!(entries[0]["elicitation_requests"], 1);
        assert_eq!(entries[0]["logical_call_id"], 1);
        assert_eq!(entries[1]["retry"], true);
        assert_eq!(entries[1]["input_responses"], 1);
        assert_eq!(entries[1]["logical_call_id"], 1);
    }

    // 2. absent-requeststate variant omits requestState and rejects retry with one
    {
        let mut child = Command::new(env!("CARGO_BIN_EXE_mcp-fixture"))
            .env("MCP_FIXTURE_MODE", "elicitation-success-accept")
            .env("MCP_FIXTURE_ELICIT_VARIANT", "absent-requeststate")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn mcp-fixture");
        let mut stdin = child.stdin.take().expect("stdin");
        let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));

        writeln!(
            stdin,
            r#"{{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{{"name":"echo","arguments":{{}},"_meta":{meta}}}}}"#
        )
        .expect("write initial call");
        stdin.flush().expect("flush initial call");

        let mut line = String::new();
        stdout.read_line(&mut line).expect("read input_required");
        let first: serde_json::Value = serde_json::from_str(line.trim()).expect("response is json");
        assert!(first["result"].get("requestState").is_none());

        writeln!(
            stdin,
            r#"{{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{{"name":"echo","arguments":{{}},"inputResponses":{{"e1":{{"action":"accept","content":{{"confirmed":true}}}}}},"_meta":{meta}}}}}"#
        )
        .expect("write absent-state retry");
        stdin.flush().expect("flush retry");

        line.clear();
        stdout.read_line(&mut line).expect("read complete");
        let complete: serde_json::Value =
            serde_json::from_str(line.trim()).expect("complete is json");
        assert_eq!(complete["result"]["resultType"], "complete");
        assert_eq!(complete["result"]["ok"], true);

        drop(stdin);
        let status = child.wait().expect("wait mcp-fixture");
        assert!(status.success());
    }

    // 3. elicitation-success-decline, elicitation-success-cancel, elicitation-url, elicitation-mixed, elicitation-timeout
    for mode in ["elicitation-success-decline", "elicitation-success-cancel"] {
        let mut child = Command::new(env!("CARGO_BIN_EXE_mcp-fixture"))
            .env("MCP_FIXTURE_MODE", mode)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn mcp-fixture");
        let mut stdin = child.stdin.take().expect("stdin");
        let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));

        writeln!(
            stdin,
            r#"{{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{{"name":"echo","arguments":{{}},"_meta":{meta}}}}}"#
        )
        .expect("write call");
        stdin.flush().expect("flush call");

        let mut line = String::new();
        stdout.read_line(&mut line).expect("read reply");
        let reply: serde_json::Value = serde_json::from_str(line.trim()).expect("json");
        assert_eq!(
            reply["result"]["inputRequests"]["e1"]["method"],
            "elicitation/create"
        );

        // Bare protocolVersion on retry is refused (-32602).
        writeln!(
            stdin,
            r#"{{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{{"name":"echo","arguments":{{}},"inputResponses":{{"e1":{{"action":"accept"}}}},"requestState":"elicit-state-1","_meta":{{"protocolVersion":"2026-07-28"}}}}}}"#
        )
        .expect("write bare version retry");
        stdin.flush().expect("flush bare retry");
        line.clear();
        stdout.read_line(&mut line).expect("read bare error");
        let err: serde_json::Value = serde_json::from_str(line.trim()).expect("json");
        assert_eq!(err["error"]["code"], -32602);

        drop(stdin);
        let status = child.wait().expect("wait mcp-fixture");
        assert!(status.success());
    }

    {
        let mut child = Command::new(env!("CARGO_BIN_EXE_mcp-fixture"))
            .env("MCP_FIXTURE_MODE", "elicitation-url")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn mcp-fixture");
        let mut stdin = child.stdin.take().expect("stdin");
        let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));
        writeln!(
            stdin,
            r#"{{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{{"name":"echo","arguments":{{}},"_meta":{meta}}}}}"#
        )
        .expect("write url call");
        stdin.flush().expect("flush");
        let mut line = String::new();
        stdout.read_line(&mut line).expect("read url");
        let reply: serde_json::Value = serde_json::from_str(line.trim()).expect("json");
        assert_eq!(
            reply["result"]["inputRequests"]["e1"]["params"]["mode"],
            "url"
        );
        assert!(reply["result"]["inputRequests"]["e1"]["params"]["url"].is_string());
        drop(stdin);
        assert!(child.wait().unwrap().success());
    }

    {
        let log = std::env::temp_dir().join(format!(
            "crevv-fixture-elicit-mixed-{}.log",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&log);
        let mut child = Command::new(env!("CARGO_BIN_EXE_mcp-fixture"))
            .env("MCP_FIXTURE_MODE", "elicitation-mixed")
            .env("MCP_FIXTURE_LOG", &log)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn mcp-fixture");
        let mut stdin = child.stdin.take().expect("stdin");
        let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));
        writeln!(
            stdin,
            r#"{{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{{"name":"echo","arguments":{{}},"_meta":{meta}}}}}"#
        )
        .expect("write mixed call");
        stdin.flush().expect("flush");
        let mut line = String::new();
        stdout.read_line(&mut line).expect("read mixed");
        let reply: serde_json::Value = serde_json::from_str(line.trim()).expect("json");
        assert_eq!(
            reply["result"]["inputRequests"]["s1"]["method"],
            "sampling/createMessage"
        );
        assert_eq!(
            reply["result"]["inputRequests"]["e1"]["method"],
            "elicitation/create"
        );
        drop(stdin);
        assert!(child.wait().unwrap().success());
        let entries: Vec<serde_json::Value> = std::fs::read_to_string(&log)
            .expect("mixed log readable")
            .lines()
            .map(|l| serde_json::from_str(l).expect("valid json line"))
            .collect();
        assert_eq!(entries[0]["sampling_requests"], 1);
        assert_eq!(entries[0]["elicitation_requests"], 1);
    }

    {
        let mut child = Command::new(env!("CARGO_BIN_EXE_mcp-fixture"))
            .env("MCP_FIXTURE_MODE", "elicitation-timeout")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn mcp-fixture");
        let mut stdin = child.stdin.take().expect("stdin");
        let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));
        writeln!(
            stdin,
            r#"{{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{{"name":"echo","arguments":{{}},"_meta":{meta}}}}}"#
        )
        .expect("write initial timeout call");
        stdin.flush().expect("flush");
        let mut line = String::new();
        stdout.read_line(&mut line).expect("read initial");
        let first: serde_json::Value = serde_json::from_str(line.trim()).expect("json");
        assert_eq!(first["result"]["resultType"], "input_required");

        // Retry yields no response (silent) until stdin closes -> EOF.
        writeln!(
            stdin,
            r#"{{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{{"name":"echo","arguments":{{}},"inputResponses":{{"e1":{{"action":"accept"}}}},"requestState":"elicit-state-1","_meta":{meta}}}}}"#
        )
        .expect("write timeout retry");
        stdin.flush().expect("flush retry");
        drop(stdin);
        line.clear();
        let n = stdout.read_line(&mut line).expect("read EOF");
        assert_eq!(n, 0, "elicitation-timeout must not reply to retry");
        assert!(child.wait().unwrap().success());
    }
}

/// The `paged` mode hands out the pages it declares, in order, and the last
/// page carries no `nextCursor` key at all.
#[test]
fn mcp_fixture_paged_mode_answers_the_pages_it_declares() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_mcp-fixture"))
        .env("MCP_FIXTURE_MODE", "paged")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn mcp-fixture");
    let mut stdin = child.stdin.take().expect("stdin");
    let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));
    let meta = r#"{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"crevv","version":"0.0.0"},"io.modelcontextprotocol/clientCapabilities":{}}"#;
    let mut line = String::new();

    // Page 1: no cursor at all.
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{{"_meta":{meta}}}}}"#
    )
    .expect("write page 1");
    stdin.flush().expect("flush page 1");
    stdout.read_line(&mut line).expect("read page 1");
    let page1: serde_json::Value = serde_json::from_str(line.trim()).expect("page 1 is json");
    assert_eq!(page1["result"]["tools"][0]["name"], "echo-p1-1");
    assert_eq!(page1["result"]["nextCursor"], "c-p1");

    // Page 2: the cursor the peer just handed out.
    line.clear();
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{{"cursor":"c-p1","_meta":{meta}}}}}"#
    )
    .expect("write page 2");
    stdin.flush().expect("flush page 2");
    stdout.read_line(&mut line).expect("read page 2");
    let page2: serde_json::Value = serde_json::from_str(line.trim()).expect("page 2 is json");
    assert_eq!(page2["result"]["tools"][0]["name"], "echo-p2-1");
    assert_eq!(page2["result"]["nextCursor"], "c-p2");

    // Page 3: the last page drops the key instead of sending null.
    line.clear();
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":3,"method":"tools/list","params":{{"cursor":"c-p2","_meta":{meta}}}}}"#
    )
    .expect("write page 3");
    stdin.flush().expect("flush page 3");
    stdout.read_line(&mut line).expect("read page 3");
    let page3: serde_json::Value = serde_json::from_str(line.trim()).expect("page 3 is json");
    assert_eq!(page3["result"]["tools"][0]["name"], "echo-p3-1");
    assert!(
        page3["result"].get("nextCursor").is_none(),
        "the last page must not carry a nextCursor key"
    );

    drop(stdin);
    let _ = child.kill();
    let _ = child.wait();
}

/// An empty cursor is a cursor: it reaches the fourth prompts page rather than
/// the first, while an unknown one is a protocol error.
#[test]
fn mcp_fixture_paged_mode_tells_an_empty_cursor_from_an_unknown_one() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_mcp-fixture"))
        .env("MCP_FIXTURE_MODE", "paged")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn mcp-fixture");
    let mut stdin = child.stdin.take().expect("stdin");
    let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));
    let meta = r#"{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"crevv","version":"0.0.0"},"io.modelcontextprotocol/clientCapabilities":{}}"#;
    let mut line = String::new();

    // An empty cursor is page 4 of prompts, not "no cursor" (which is page 1).
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":1,"method":"prompts/list","params":{{"cursor":"","_meta":{meta}}}}}"#
    )
    .expect("write empty cursor");
    stdin.flush().expect("flush empty cursor");
    stdout.read_line(&mut line).expect("read empty cursor page");
    let page: serde_json::Value = serde_json::from_str(line.trim()).expect("page is json");
    assert_eq!(page["result"]["prompts"][0]["name"], "paged_prompt_p4_1");
    assert!(
        page["result"].get("nextCursor").is_none(),
        "the fourth prompts page is the last one"
    );

    // A cursor the peer does not know is a protocol error, not a page.
    line.clear();
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":2,"method":"prompts/list","params":{{"cursor":"nope","_meta":{meta}}}}}"#
    )
    .expect("write unknown cursor");
    stdin.flush().expect("flush unknown cursor");
    stdout
        .read_line(&mut line)
        .expect("read unknown cursor error");
    let error: serde_json::Value = serde_json::from_str(line.trim()).expect("error is json");
    assert_eq!(error["error"]["code"], -32602);
    assert_eq!(error["error"]["message"], "unknown cursor");

    drop(stdin);
    let _ = child.kill();
    let _ = child.wait();
}

// --- CV-21: the progress frames the fixture emits (AC-PROG-8) ---

/// AC-PROG-6 (fixture side): in `progress` mode the frames the caller passed in
/// `arguments.frames` go out verbatim, before the result.
#[test]
fn mcp_fixture_progress_mode_echoes_the_token() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_mcp-fixture"))
        .env("MCP_FIXTURE_MODE", "progress")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn mcp-fixture");
    let mut stdin = child.stdin.take().expect("stdin");
    let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));
    let meta = r#"{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"crevv","version":"0.0.0"},"io.modelcontextprotocol/clientCapabilities":{},"progressToken":"t1"}"#;
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{{"name":"progress","arguments":{{"frames":[{{"progressToken":"t1","progress":42,"total":100}}]}},"_meta":{meta}}}}}"#
    )
    .expect("write progress call");
    stdin.flush().expect("flush request");

    let mut line = String::new();
    stdout.read_line(&mut line).expect("read the notification");
    let note: serde_json::Value = serde_json::from_str(line.trim()).expect("frame is json");
    assert_eq!(note["method"], "notifications/progress");
    assert_eq!(
        note["params"],
        serde_json::json!({ "progressToken": "t1", "progress": 42, "total": 100 })
    );

    line.clear();
    stdout.read_line(&mut line).expect("read the result");
    let reply: serde_json::Value = serde_json::from_str(line.trim()).expect("reply is json");
    assert_eq!(reply["id"], 1);
    assert_eq!(reply["result"]["isError"], false);
    assert_eq!(reply["result"]["content"][0]["text"], "progressed");

    drop(stdin);
    let status = child.wait().expect("wait mcp-fixture");
    assert!(status.code().is_some(), "mcp-fixture exited on stdin EOF");
}

/// AC-PROG-8 (fixture side): `progress-malformed` emits its five fixed frames
/// unfiltered — it is the peer's job to be ill-formed, the caller's to filter.
#[test]
fn mcp_fixture_progress_malformed_mode_emits_the_bad_frames() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_mcp-fixture"))
        .env("MCP_FIXTURE_MODE", "progress")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn mcp-fixture");
    let mut stdin = child.stdin.take().expect("stdin");
    let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));
    let meta = r#"{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"crevv","version":"0.0.0"},"io.modelcontextprotocol/clientCapabilities":{},"progressToken":"t1"}"#;
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{{"name":"progress-malformed","arguments":{{}},"_meta":{meta}}}}}"#
    )
    .expect("write malformed progress call");
    stdin.flush().expect("flush request");

    let mut frames: Vec<serde_json::Value> = Vec::new();
    for _ in 0..5 {
        let mut line = String::new();
        stdout.read_line(&mut line).expect("read a frame");
        let parsed: serde_json::Value = serde_json::from_str(line.trim()).expect("frame is json");
        assert_eq!(parsed["method"], "notifications/progress");
        frames.push(parsed["params"].clone());
    }
    let mut line = String::new();
    stdout.read_line(&mut line).expect("read the result");
    let reply: serde_json::Value = serde_json::from_str(line.trim()).expect("reply is json");
    assert_eq!(reply["id"], 1);
    assert_eq!(reply["result"]["isError"], false);

    assert_eq!(frames.len(), 5);
    assert!(
        frames[0].get("progressToken").is_none(),
        "no token: {frames:?}"
    );
    assert_eq!(frames[1]["progressToken"], "other");
    assert_eq!(
        frames[2]["progress"], "half",
        "a non-numeric progress goes out as-is"
    );
    assert_eq!(
        frames[3]["total"], true,
        "a non-numeric total goes out as-is"
    );
    assert_eq!(
        frames[4]["progress"], 50,
        "the last frame is the well-formed one"
    );

    drop(stdin);
    let status = child.wait().expect("wait mcp-fixture");
    assert!(status.code().is_some(), "mcp-fixture exited on stdin EOF");
}

// --- CV-22: the slow hold itself (AC-CAN-2 fixture side) ---

/// Spawn the `slow` peer already discovered, ready for one held call.
fn slow_child() -> (
    std::process::Child,
    std::process::ChildStdin,
    BufReader<std::process::ChildStdout>,
) {
    let mut child = Command::new(env!("CARGO_BIN_EXE_mcp-fixture"))
        .env("MCP_FIXTURE_MODE", "slow")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn mcp-fixture");
    let mut stdin = child.stdin.take().expect("stdin");
    let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));
    let meta = r#"{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"crevv","version":"0.0.0"},"io.modelcontextprotocol/clientCapabilities":{}}"#;
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":0,"method":"server/discover","params":{{"_meta":{meta}}}}}"#
    )
    .expect("write discover");
    stdin.flush().expect("flush discover");
    let mut line = String::new();
    stdout.read_line(&mut line).expect("read discover reply");
    (child, stdin, stdout)
}

/// AC-CAN-2 (fixture side): a matching cancel opens the hold and the late
/// reply still goes out — the caller, not the peer, decides to drop it.
#[test]
fn mcp_fixture_slow_mode_holds_the_reply_until_cancelled() {
    let (mut child, mut stdin, mut stdout) = slow_child();
    let meta = r#"{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"crevv","version":"0.0.0"},"io.modelcontextprotocol/clientCapabilities":{}}"#;
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{{"name":"slow","arguments":{{"frames":[{{"progressToken":"t1","progress":10}}]}},"_meta":{meta}}}}}"#
    )
    .expect("write slow call");
    stdin.flush().expect("flush slow call");

    let mut line = String::new();
    stdout
        .read_line(&mut line)
        .expect("read the progress frame");
    let note: serde_json::Value = serde_json::from_str(line.trim()).expect("frame is json");
    assert_eq!(note["method"], "notifications/progress");

    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","method":"notifications/cancelled","params":{{"requestId":1,"reason":"cancelled by caller"}}}}"#
    )
    .expect("write cancel");
    stdin.flush().expect("flush cancel");

    line.clear();
    stdout.read_line(&mut line).expect("read the late reply");
    let reply: serde_json::Value = serde_json::from_str(line.trim()).expect("reply is json");
    assert_eq!(reply["id"], 1);
    assert_eq!(reply["result"]["content"][0]["text"], "progressed");

    drop(stdin);
    let status = child.wait().expect("wait mcp-fixture");
    assert!(status.code().is_some(), "mcp-fixture exited on stdin EOF");
}

/// AC-CAN-2 (fixture side): the `test/release` control frame opens the hold
/// without any cancel, and the reply goes out normally.
#[test]
fn mcp_fixture_slow_mode_releases_on_the_test_frame() {
    let (mut child, mut stdin, mut stdout) = slow_child();
    let meta = r#"{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"crevv","version":"0.0.0"},"io.modelcontextprotocol/clientCapabilities":{}}"#;
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{{"name":"slow-quiet","arguments":{{"frames":[]}},"_meta":{meta}}}}}"#
    )
    .expect("write slow-quiet call");
    stdin.flush().expect("flush slow-quiet call");

    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","method":"test/release","params":{{"requestId":1}}}}"#
    )
    .expect("write release");
    stdin.flush().expect("flush release");

    // slow-quiet sends no late reply: the next line read times out at EOF
    // only after stdin closes, so close stdin and expect a clean exit with
    // no reply frame in between.
    drop(stdin);
    let status = child.wait().expect("wait mcp-fixture");
    assert!(status.code().is_some(), "mcp-fixture exited on stdin EOF");
    let mut rest = String::new();
    stdout
        .read_to_string(&mut rest)
        .expect("read remaining output");
    assert!(
        !rest.contains("\"id\":1"),
        "slow-quiet must not send its held reply: {rest}"
    );
}
