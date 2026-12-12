//! Test-only peer for the MCP stdio transport.
//!
//! Not a product entry point: this binary exists so the adapter tests can
//! speak the MCP stdio wire format against a real child process. It is never
//! installed or documented.
//!
//! `MCP_FIXTURE_MODE` selects the behaviour:
//!
//! - `modern` answers `server/discover` with a `DiscoverResult`.
//! - `unsupported` answers `server/discover` with `-32022` plus
//!   `data.supported`, unless the requested version is on that list.
//! - `legacy` answers `server/discover` with `-32601` and answers
//!   `initialize` like a `2025-11-25` server.
//! - `silent` never answers anything, which lets a test exercise the probe
//!   timeout.
//! - `ignore-eof` behaves like `modern` but keeps running after stdin closes.
//! - `die-on-call` behaves like `modern` but exits as soon as it reads a
//!   `tools/call`, `resources/read`, or `prompts/get`, which lets a test
//!   exercise "the peer went away mid-call".
//! - `silent-after-init` behaves like `modern` but never answers a
//!   `tools/call`, `resources/read`, or `prompts/get`, which lets a test
//!   narrow the call deadline and watch the read time out.
//! - `broken-reply` behaves like `modern` but answers `tools/call`,
//!   `resources/read`, or `prompts/get` with a frame that has neither
//!   `result` nor `error`, which is a protocol break.
//!
//! `tools/call` is dispatched on `params.name`: `echo` (a success result with
//! `isError: false`), `fail` (`isError: true`), `structured` (a result with
//! `structuredContent`), `input_required` (`resultType: "input_required"`),
//! and anything else with `-32602`. `echo` answers a fixed result rather than
//! repeating its arguments: the arguments it received are in the log, and a
//! fixed payload is what lets a test compare the result field by field.
//!
//! `resources/read` is dispatched on `params.uri`:
//! - `file:///test/resource` → fixed content (`text`, `mimeType`)
//! - `error://resource` → `isError: true` payload (for AC-RES-6)
//! - anything else → `-32601`
//!
//! `prompts/list` returns a fixed list of prompts with `nextCursor`.
//! `prompts/get` is dispatched on `params.name`:
//! - `test_prompt` → fixed prompt with `messages`
//! - `error://prompt` → `isError: true` payload (for AC-PRO-6)
//! - anything else → `-32601`
//!
//! `MCP_FIXTURE_LOG`, if set, receives one JSON line per received request:
//! `{"seq":N,"method":"…","params":…,"probe_round":N|null}`. `seq` starts at 1
//! and counts up. `probe_round` is the probe round the request belongs to, or
//! `null` for anything that is not a probe: a new `server/discover` opens a
//! round, the `-32022` retry that follows it stays in the same round, and the
//! legacy `initialize` after a rejected `server/discover` stays in that round
//! too. A request without `params` (a notification) is logged with
//! `"params": null`.
//!
//! `MCP_FIXTURE_PID_FILE`, if set, receives this process id at startup.

use std::io::{BufRead, Write};

const MODERN_VERSIONS: [&str; 2] = ["2026-07-28", "2025-11-25"];
/// The single version this peer accepts in `unsupported` mode.
const ONLY_VERSION: [&str; 1] = ["2025-11-25"];
/// Where a modern request declares its version: a namespaced key, never bare.
const META_VERSION: &str = "io.modelcontextprotocol/protocolVersion";

/// What to do with one request line.
enum Action {
    Reply(serde_json::Value),
    /// Nothing goes out: the peer stays up but says nothing.
    Nothing,
    /// The peer exits right away.
    Exit,
}

/// Which probe round the session is in.
///
/// A round is one attempt to settle the era. The `-32022` retry is part of the
/// attempt it follows, and so is the legacy `initialize` that replaces a
/// `server/discover` the peer refused.
struct ProbeRounds {
    round: u64,
    retry_pending: bool,
}

impl ProbeRounds {
    fn new() -> Self {
        Self {
            round: 0,
            retry_pending: false,
        }
    }

    /// The round this request belongs to, or `None` when it is not a probe.
    fn enter(&mut self, method: &str) -> Option<u64> {
        match method {
            "server/discover" => {
                if self.retry_pending {
                    self.retry_pending = false;
                } else {
                    self.round += 1;
                }
                Some(self.round)
            }
            "initialize" => {
                // A legacy peer answers `server/discover` with `-32601` first,
                // which already opened the round; a peer that never saw one
                // still counts as round one.
                if self.round == 0 {
                    self.round = 1;
                }
                Some(self.round)
            }
            _ => None,
        }
    }

    /// The last reply was `-32022`, so the next `server/discover` is a retry
    /// inside the same round.
    fn await_retry(&mut self) {
        self.retry_pending = true;
    }
}

fn main() {
    if let Some(path) = std::env::var_os("MCP_FIXTURE_PID_FILE") {
        if !path.is_empty() {
            let _ = std::fs::write(path, std::process::id().to_string());
        }
    }
    let mode = std::env::var("MCP_FIXTURE_MODE").unwrap_or_else(|_| "modern".to_string());
    let log = std::env::var_os("MCP_FIXTURE_LOG");
    let mut rounds = ProbeRounds::new();
    let mut seq: u64 = 0;

    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(request) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        let method = request
            .get("method")
            .and_then(|value| value.as_str())
            .unwrap_or("<missing>")
            .to_string();
        let params = request
            .get("params")
            .cloned()
            .unwrap_or(serde_json::Value::Null);
        let probe_round = rounds.enter(&method);

        seq += 1;
        if let Some(path) = &log {
            if let Ok(mut file) = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(path)
            {
                let entry = serde_json::json!({
                    "seq": seq,
                    "method": method,
                    "params": params,
                    "probe_round": probe_round,
                });
                let _ = writeln!(file, "{entry}");
            }
        }

        let id = request.get("id").cloned();
        let action = if mode == "silent" {
            Action::Nothing
        } else {
            respond(&mode, &method, id, &params, &mut rounds)
        };

        match action {
            Action::Nothing => {}
            Action::Exit => {
                let _ = stdout.flush();
                return;
            }
            Action::Reply(reply) => {
                if writeln!(stdout, "{reply}")
                    .and_then(|()| stdout.flush())
                    .is_err()
                {
                    break;
                }
            }
        }
    }

    if mode == "ignore-eof" {
        loop {
            std::thread::sleep(std::time::Duration::from_secs(1));
        }
    }
}

/// Answer one request, or say why not.
fn respond(
    mode: &str,
    method: &str,
    id: Option<serde_json::Value>,
    params: &serde_json::Value,
    rounds: &mut ProbeRounds,
) -> Action {
    // AC-CALL-11 / AC-RES-11 / AC-PRO-11: a modern request declares its version
    // under a namespaced key. The bare key was the old, non-conforming shape,
    // so refusing it makes a regression here impossible to miss.
    if let Some(meta) = params.get("_meta") {
        if meta.get("protocolVersion").is_some() {
            return Action::Reply(error_reply(
                id,
                -32602,
                "protocolVersion must be namespaced under _meta",
                None,
            ));
        }
    }
    let version = params
        .get("_meta")
        .and_then(|meta| meta.get(META_VERSION))
        .and_then(|value| value.as_str())
        .unwrap_or("");

    // Check if this is a prompts/* method for meta validation
    let is_prompts_method = method == "prompts/list" || method == "prompts/get";

    match method {
        "server/discover" if mode == "legacy" => {
            Action::Reply(error_reply(id, -32601, "method not found", None))
        }
        "server/discover" if mode == "unsupported" && !ONLY_VERSION.contains(&version) => {
            rounds.await_retry();
            Action::Reply(error_reply(
                id,
                -32022,
                "unsupported protocol version",
                Some(serde_json::json!({ "supported": ONLY_VERSION })),
            ))
        }
        "server/discover" => {
            let chosen = if mode == "unsupported" {
                version.to_string()
            } else {
                MODERN_VERSIONS[0].to_string()
            };
            Action::Reply(result_reply(
                id,
                serde_json::json!({
                    "protocolVersion": chosen,
                    "supportedVersions": MODERN_VERSIONS,
                    "serverInfo": { "name": "mcp-fixture", "version": "0.0.0" },
                }),
            ))
        }
        "initialize" => Action::Reply(result_reply(
            id,
            serde_json::json!({
                "protocolVersion": "2025-11-25",
                "capabilities": { "tools": {}, "resources": {}, "prompts": {} },
                "serverInfo": { "name": "mcp-fixture", "version": "0.0.0" },
            }),
        )),
        "notifications/initialized" => Action::Nothing,
        "tools/list" => Action::Reply(result_reply(
            id,
            serde_json::json!({
                "tools": [ { "name": "echo", "description": "echo input" } ]
            }),
        )),
        "resources/list" => Action::Reply(result_reply(
            id,
            serde_json::json!({
                "resources": [
                    {
                        "uri": "file:///test/resource",
                        "name": "Test Resource",
                        "mimeType": "text/plain",
                        "description": "A test resource"
                    }
                ],
                "nextCursor": null
            }),
        )),
        "prompts/list" => {
            // die-on-call answers prompts/list normally, only dies on prompts/get
            // All modes answer prompts/list normally
            Action::Reply(result_reply(
                id,
                serde_json::json!({
                    "prompts": [
                        {
                            "name": "test_prompt",
                            "description": "A test prompt",
                            "arguments": []
                        }
                    ],
                    "nextCursor": null
                }),
            ))
        }
        "tools/call" => match mode {
            "die-on-call" => Action::Exit,
            "silent-after-init" => Action::Nothing,
            "broken-reply" => Action::Reply(serde_json::json!({
                "jsonrpc": "2.0",
                "id": id,
            })),
            _ => tool_call(id, params),
        },
        "resources/read" => match mode {
            "die-on-call" => Action::Exit,
            "silent-after-init" => Action::Nothing,
            "broken-reply" => Action::Reply(serde_json::json!({
                "jsonrpc": "2.0",
                "id": id,
            })),
            _ => resource_read(id, params),
        },
        "prompts/get" => {
            // Modern meta validation for prompts/get
            if is_prompts_method {
                if let Some(meta) = params.get("_meta") {
                    if meta.get("protocolVersion").is_some() {
                        return Action::Reply(error_reply(
                            id,
                            -32602,
                            "protocolVersion must be namespaced under _meta",
                            None,
                        ));
                    }
                }
            }
            match mode {
                "die-on-call" => Action::Exit,
                "silent-after-init" => Action::Nothing,
                "broken-reply" => Action::Reply(serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": id,
                })),
                _ => prompt_get(id, params),
            }
        }
        _ => Action::Reply(error_reply(id, -32601, "method not found", None)),
    }
}

/// Dispatch one `tools/call` on its tool name.
fn tool_call(id: Option<serde_json::Value>, params: &serde_json::Value) -> Action {
    let name = params
        .get("name")
        .and_then(|value| value.as_str())
        .unwrap_or("");
    let reply = match name {
        "echo" => result_reply(
            id,
            serde_json::json!({
                "content": [ { "type": "text", "text": "echo" } ],
                "isError": false,
            }),
        ),
        "fail" => result_reply(
            id,
            serde_json::json!({
                "content": [ { "type": "text", "text": "boom" } ],
                "isError": true,
            }),
        ),
        "structured" => result_reply(
            id,
            serde_json::json!({
                "content": [ { "type": "text", "text": "structured" } ],
                "structuredContent": { "answer": 42, "items": [1, 2, 3] },
                "isError": false,
            }),
        ),
        "input_required" => result_reply(
            id,
            serde_json::json!({
                "resultType": "input_required",
                "content": [ { "type": "text", "text": "need more input" } ],
            }),
        ),
        other => error_reply(id, -32602, &format!("unknown tool: {other}"), None),
    };
    Action::Reply(reply)
}

/// Dispatch one `resources/read` on its URI.
fn resource_read(id: Option<serde_json::Value>, params: &serde_json::Value) -> Action {
    let uri = params
        .get("uri")
        .and_then(|value| value.as_str())
        .unwrap_or("");
    let reply = match uri {
        "file:///test/resource" => result_reply(
            id,
            serde_json::json!({
                "contents": [
                    {
                        "uri": "file:///test/resource",
                        "mimeType": "text/plain",
                        "text": "test resource content"
                    }
                ]
            }),
        ),
        "error://resource" => result_reply(
            id,
            serde_json::json!({
                "contents": [
                    {
                        "type": "text",
                        "text": "resource read error"
                    }
                ],
                "isError": true
            }),
        ),
        other => error_reply(id, -32601, &format!("unknown resource: {other}"), None),
    };
    Action::Reply(reply)
}

/// Dispatch one `prompts/get` on its name and arguments.
fn prompt_get(id: Option<serde_json::Value>, params: &serde_json::Value) -> Action {
    let name = params
        .get("name")
        .and_then(|value| value.as_str())
        .unwrap_or("");
    let reply = match name {
        "test_prompt" => result_reply(
            id,
            serde_json::json!({
                "description": "A test prompt",
                "messages": [
                    {
                        "role": "user",
                        "content": {
                            "type": "text",
                            "text": "Test prompt content"
                        }
                    }
                ]
            }),
        ),
        "error://prompt" => result_reply(
            id,
            serde_json::json!({
                "messages": [
                    {
                        "role": "user",
                        "content": {
                            "type": "text",
                            "text": "prompt get error"
                        }
                    }
                ],
                "isError": true
            }),
        ),
        other => error_reply(id, -32601, &format!("unknown prompt: {other}"), None),
    };
    Action::Reply(reply)
}

fn result_reply(id: Option<serde_json::Value>, result: serde_json::Value) -> serde_json::Value {
    serde_json::json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn error_reply(
    id: Option<serde_json::Value>,
    code: i64,
    message: &str,
    data: Option<serde_json::Value>,
) -> serde_json::Value {
    let mut error = serde_json::json!({ "code": code, "message": message });
    if let Some(data) = data {
        error["data"] = data;
    }
    serde_json::json!({ "jsonrpc": "2.0", "id": id, "error": error })
}
