//! Smoke checks that both test peers start and answer one legal line.
//!
//! These peers are test targets only. Nothing here is a product entry point.

use std::io::{BufRead, BufReader, Write};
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

/// The peer answers a `tools/call` that triggers sampling (InputRequiredResult),
/// then on retry with inputResponses returns the final tool result.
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
    let meta = r#"{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"crevv","version":"0.0.0"},"io.modelcontextprotocol/clientCapabilities":{}}"#;

    // Initial tools/call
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
    assert!(input_required["result"]["inputRequests"].is_array());
    assert_eq!(
        input_required["result"]["inputRequests"][0]["method"],
        "sampling/createMessage"
    );
    assert_eq!(
        input_required["result"]["inputRequests"][0]["params"]["maxTokens"],
        100
    );

    // Retry with inputResponses
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{{"name":"echo","arguments":{{}},"inputResponses":[{{"role":"assistant","content":{{"type":"text","text":"sampled"}}}}],"_meta":{meta}}}}}"#
    )
    .expect("write retry");
    stdin.flush().expect("flush retry");

    line.clear();
    stdout.read_line(&mut line).expect("read final result");
    let final_result: serde_json::Value =
        serde_json::from_str(line.trim()).expect("response is json");
    assert_eq!(final_result["id"], 1);
    assert_eq!(
        final_result["result"]["content"][0]["text"],
        "tool result after sampling"
    );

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
    let meta = r#"{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"crevv","version":"0.0.0"},"io.modelcontextprotocol/clientCapabilities":{}}"#;

    // Initial tools/call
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
    assert!(first["result"]["inputRequests"].is_array());

    // Retry with inputResponses
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{{"name":"echo","arguments":{{}},"inputResponses":[{{"role":"assistant","content":{{"type":"text","text":"sampled"}}}}],"_meta":{meta}}}}}"#
    )
    .expect("write retry");
    stdin.flush().expect("flush retry");

    line.clear();
    stdout
        .read_line(&mut line)
        .expect("read second input required");
    let second: serde_json::Value = serde_json::from_str(line.trim()).expect("response is json");
    assert_eq!(second["id"], 1);
    assert!(second["result"]["inputRequests"].is_array());

    drop(stdin);
    let status = child.wait().expect("wait mcp-fixture");
    assert!(status.code().is_some(), "mcp-fixture exited on stdin EOF");
}

/// The peer returns InputRequiredResult with multiple sampling requests.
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
    let meta = r#"{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"crevv","version":"0.0.0"},"io.modelcontextprotocol/clientCapabilities":{}}"#;

    // Initial tools/call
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
    let requests = input_required["result"]["inputRequests"]
        .as_array()
        .expect("array");
    assert_eq!(requests.len(), 2, "two sampling requests");
    assert_eq!(requests[0]["method"], "sampling/createMessage");
    assert_eq!(requests[1]["method"], "sampling/createMessage");
    assert_eq!(requests[0]["params"]["maxTokens"], 100);
    assert_eq!(requests[1]["params"]["maxTokens"], 50);

    // Retry with two inputResponses
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{{"name":"echo","arguments":{{}},"inputResponses":[{{"role":"assistant","content":{{"type":"text","text":"sampled1"}}}},{{"role":"assistant","content":{{"type":"text","text":"sampled2"}}}}],"_meta":{meta}}}}}"#
    )
    .expect("write retry");
    stdin.flush().expect("flush retry");

    line.clear();
    stdout.read_line(&mut line).expect("read final result");
    let final_result: serde_json::Value =
        serde_json::from_str(line.trim()).expect("response is json");
    assert_eq!(final_result["id"], 1);
    assert_eq!(
        final_result["result"]["content"][0]["text"],
        "tool result after sampling"
    );

    drop(stdin);
    let status = child.wait().expect("wait mcp-fixture");
    assert!(status.code().is_some(), "mcp-fixture exited on stdin EOF");
}

/// AC-SMP-10: modern sampling requests (tools/call with inputResponses) must
/// carry the namespaced _meta, bare protocolVersion is refused.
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

    // Initial tools/call (no _meta check on first call for this test)
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{{"name":"echo","arguments":{{}}}}}}"#
    )
    .expect("write initial call");
    stdin.flush().expect("flush request");

    let mut line = String::new();
    stdout.read_line(&mut line).expect("read input required");
    let _: serde_json::Value = serde_json::from_str(line.trim()).expect("response is json");

    // Retry with bare protocolVersion in _meta (should be refused)
    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{{"name":"echo","arguments":{{}},"inputResponses":[{{"role":"assistant","content":{{"type":"text","text":"sampled"}}}}],"_meta":{{"protocolVersion":"2026-07-28"}}}}}}"#
    )
    .expect("write retry with bare key");
    stdin.flush().expect("flush retry");

    line.clear();
    stdout.read_line(&mut line).expect("read error");
    let error: serde_json::Value = serde_json::from_str(line.trim()).expect("response is json");
    assert_eq!(error["id"], 1);
    assert_eq!(error["error"]["code"], -32602);
    assert!(error["error"]["message"]
        .as_str()
        .unwrap()
        .contains("protocolVersion must be namespaced"));

    drop(stdin);
    let status = child.wait().expect("wait mcp-fixture");
    assert!(status.code().is_some(), "mcp-fixture exited on stdin EOF");
}
