//! Test-only peer for the MCP stdio transport.
//!
//! Not a product entry point: this binary exists so the adapter tests can
//! speak the MCP stdio wire format against a real child process. It is never
//! installed or documented.
//!
//! `MCP_FIXTURE_MODE` selects the behaviour:
//!
//! - `modern`      answer `server/discover` with a `DiscoverResult`.
//! - `unsupported` answer `server/discover` with `-32022` and `data.supported`
//!                 unless the requested version is one this peer supports.
//! - `legacy`      answer `server/discover` with `-32601` and answer
//!                 `initialize` like a `2025-11-25` server.
//! - `silent`      never answer anything (lets a test exercise the probe timeout).
//! - `ignore-eof`  behave like `modern` but keep running after stdin closes.
//!
//! `MCP_FIXTURE_LOG`, if set, receives one line per received method name.
//! `MCP_FIXTURE_PID_FILE`, if set, receives this process id at startup.

use std::io::{BufRead, Write};

const MODERN_VERSIONS: [&str; 2] = ["2026-07-28", "2025-11-25"];
/// The single version this peer accepts in `unsupported` mode.
const ONLY_VERSION: [&str; 1] = ["2025-11-25"];

fn main() {
    if let Some(path) = std::env::var_os("MCP_FIXTURE_PID_FILE") {
        if !path.is_empty() {
            let _ = std::fs::write(path, std::process::id().to_string());
        }
    }
    let mode = std::env::var("MCP_FIXTURE_MODE").unwrap_or_else(|_| "modern".to_string());
    let log = std::env::var_os("MCP_FIXTURE_LOG");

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
        if let Some(path) = &log {
            if let Ok(mut file) = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(path)
            {
                let _ = writeln!(file, "{method}");
            }
        }
        let id = request.get("id").cloned();
        let version = request
            .get("params")
            .and_then(|params| params.get("_meta"))
            .and_then(|meta| meta.get("protocolVersion"))
            .and_then(|value| value.as_str())
            .unwrap_or("");

        let reply = if mode == "silent" {
            None
        } else {
            match method.as_str() {
                "server/discover" if mode == "legacy" => {
                    Some(error_reply(id, -32601, "method not found", None))
                }
                "server/discover" if mode == "unsupported" && !ONLY_VERSION.contains(&version) => {
                    Some(error_reply(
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
                    Some(result_reply(
                        id,
                        serde_json::json!({
                            "protocolVersion": chosen,
                            "supportedVersions": MODERN_VERSIONS,
                            "serverInfo": { "name": "mcp-fixture", "version": "0.0.0" },
                        }),
                    ))
                }
                "initialize" => Some(result_reply(
                    id,
                    serde_json::json!({
                        "protocolVersion": "2025-11-25",
                        "capabilities": { "tools": {} },
                        "serverInfo": { "name": "mcp-fixture", "version": "0.0.0" },
                    }),
                )),
                "notifications/initialized" => None,
                "tools/list" => Some(result_reply(
                    id,
                    serde_json::json!({
                        "tools": [ { "name": "echo", "description": "echo input" } ]
                    }),
                )),
                _ => Some(error_reply(id, -32601, "method not found", None)),
            }
        };

        if let Some(reply) = reply {
            if writeln!(stdout, "{reply}")
                .and_then(|()| stdout.flush())
                .is_err()
            {
                break;
            }
        }
    }

    if mode == "ignore-eof" {
        loop {
            std::thread::sleep(std::time::Duration::from_secs(1));
        }
    }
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
