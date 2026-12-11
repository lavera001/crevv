//! JSON-RPC methods for the resident core.
//!
//! Responsible for ping, shutdown, adapter calls, and adapter status.
//! Session startup is outside the timed section: the core starts or
//! handshakes a stub first, then records only the warm call.
//!
//! Not responsible for socket framing or for the stub implementations.

use std::time::Instant;

use crevv_adapters::{AdapterError, AdapterKind, AdapterSupervisor, SessionStats};
use crevv_ipc::{AfterResponse, JsonRpcErrorObject, JsonRpcRequest, JsonRpcResponse};

pub struct Core {
    adapters: AdapterSupervisor,
}

impl Core {
    pub fn new() -> Self {
        Self {
            adapters: AdapterSupervisor::new(),
        }
    }

    pub fn dispatch(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        match request.method.as_str() {
            "ping" => (
                ok(request.id, serde_json::json!({ "ok": true })),
                AfterResponse::Continue,
            ),
            "shutdown" => (
                ok(request.id, serde_json::json!({ "ok": true })),
                AfterResponse::Shutdown,
            ),
            "adapter.status" => (
                ok(request.id, status_body(&self.adapters)),
                AfterResponse::Continue,
            ),
            "adapter.cli.call" => self.timed_cli(request),
            "adapter.mcp.call" => self.timed_mcp(request),
            other => (
                error(request.id, -32601, format!("method not found: {other}")),
                AfterResponse::Continue,
            ),
        }
    }

    fn timed_cli(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        if let Err(err) = self.adapters.ensure_cli() {
            return (adapter_error(request.id, err), AfterResponse::Continue);
        }
        let input = input_text(request);
        // Startup already happened. This interval is only the warm call.
        let started = Instant::now();
        match self.adapters.invoke_cli(&input) {
            Ok(stats) => {
                let overhead_ns = started.elapsed().as_nanos();
                (
                    ok(request.id, stats_body(&stats, overhead_ns)),
                    AfterResponse::Continue,
                )
            }
            Err(err) => (adapter_error(request.id, err), AfterResponse::Continue),
        }
    }

    fn timed_mcp(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        self.adapters.ensure_mcp();
        let input = input_text(request);
        let started = Instant::now();
        match self.adapters.invoke_mcp(&input) {
            Ok(stats) => {
                let overhead_ns = started.elapsed().as_nanos();
                (
                    ok(request.id, stats_body(&stats, overhead_ns)),
                    AfterResponse::Continue,
                )
            }
            Err(err) => (adapter_error(request.id, err), AfterResponse::Continue),
        }
    }
}

impl Default for Core {
    fn default() -> Self {
        Self::new()
    }
}

fn input_text(request: &JsonRpcRequest) -> String {
    request
        .params
        .get("input")
        .and_then(|value| value.as_str())
        .unwrap_or("")
        .to_string()
}

fn ok(id: u64, result: serde_json::Value) -> JsonRpcResponse {
    JsonRpcResponse {
        jsonrpc: "2.0".into(),
        id,
        result: Some(result),
        error: None,
    }
}

fn error(id: u64, code: i64, message: impl Into<String>) -> JsonRpcResponse {
    JsonRpcResponse {
        jsonrpc: "2.0".into(),
        id,
        result: None,
        error: Some(JsonRpcErrorObject {
            code,
            message: message.into(),
        }),
    }
}

fn adapter_error(id: u64, err: AdapterError) -> JsonRpcResponse {
    error(id, -32000, err.to_string())
}

fn stats_body(stats: &SessionStats, overhead_ns: u128) -> serde_json::Value {
    serde_json::json!({
        "adapter": adapter_name(stats.kind),
        "session_id": stats.session_id,
        "establishments": stats.establishments,
        "calls": stats.calls,
        "warm": stats.warm,
        "output": stats.output,
        "core_overhead_ns": ns_u64(overhead_ns),
    })
}

fn status_body(adapters: &AdapterSupervisor) -> serde_json::Value {
    let cli = adapters.cli_snapshot();
    let mcp = adapters.mcp_snapshot();
    serde_json::json!({
        "cli": snapshot_body(&cli),
        "mcp": snapshot_body(&mcp),
    })
}

fn snapshot_body(stats: &SessionStats) -> serde_json::Value {
    serde_json::json!({
        "adapter": adapter_name(stats.kind),
        "session_id": stats.session_id,
        "establishments": stats.establishments,
        "calls": stats.calls,
        "warm": stats.warm,
    })
}

fn adapter_name(kind: AdapterKind) -> &'static str {
    match kind {
        AdapterKind::Cli => "cli",
        AdapterKind::Mcp => "mcp",
    }
}

fn ns_u64(ns: u128) -> u64 {
    u64::try_from(ns).unwrap_or(u64::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn warm_cli_and_mcp_sessions_survive_later_calls() {
        let mut core = Core::new();
        let (status, _) = core.dispatch(&JsonRpcRequest::new(
            1,
            "adapter.status",
            serde_json::json!({}),
        ));
        let status = status.result.unwrap();
        assert_eq!(status["cli"]["warm"], false);
        assert_eq!(status["mcp"]["warm"], false);

        let (first, keep) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.cli.call",
            serde_json::json!({ "input": "one" }),
        ));
        assert_eq!(keep, AfterResponse::Continue);
        let (second, _) = core.dispatch(&JsonRpcRequest::new(
            3,
            "adapter.cli.call",
            serde_json::json!({ "input": "two" }),
        ));
        let first = first.result.unwrap();
        let second = second.result.unwrap();
        assert_eq!(first["session_id"], second["session_id"]);
        assert_eq!(second["establishments"], 1);
        assert_eq!(second["calls"], 2);
        assert_eq!(second["output"], "cli:two");
        assert!(second["core_overhead_ns"].is_number());

        let (mcp1, _) = core.dispatch(&JsonRpcRequest::new(
            4,
            "adapter.mcp.call",
            serde_json::json!({ "input": "one" }),
        ));
        let (mcp2, _) = core.dispatch(&JsonRpcRequest::new(
            5,
            "adapter.mcp.call",
            serde_json::json!({ "input": "two" }),
        ));
        let mcp1 = mcp1.result.unwrap();
        let mcp2 = mcp2.result.unwrap();
        assert_eq!(mcp1["session_id"], mcp2["session_id"]);
        assert_ne!(mcp2["session_id"], second["session_id"]);
        assert_eq!(mcp2["establishments"], 1);
        assert_eq!(mcp2["calls"], 2);
        assert_eq!(mcp2["output"], "mcp:two");

        let (status, _) = core.dispatch(&JsonRpcRequest::new(
            6,
            "adapter.status",
            serde_json::json!({}),
        ));
        let status = status.result.unwrap();
        assert_eq!(status["cli"]["establishments"], 1);
        assert_eq!(status["cli"]["calls"], 2);
        assert_eq!(status["mcp"]["establishments"], 1);
        assert_eq!(status["mcp"]["calls"], 2);
    }

    #[test]
    fn shutdown_is_the_only_stop_signal() {
        let mut core = Core::new();
        let (pong, keep) = core.dispatch(&JsonRpcRequest::ping(1));
        assert_eq!(keep, AfterResponse::Continue);
        assert_eq!(pong.result, Some(serde_json::json!({ "ok": true })));
        let (missing, keep) = core.dispatch(&JsonRpcRequest::new(2, "nope", serde_json::json!({})));
        assert_eq!(keep, AfterResponse::Continue);
        assert_eq!(missing.error.unwrap().code, -32601);
        let (_, stop) = core.dispatch(&JsonRpcRequest::new(3, "shutdown", serde_json::json!({})));
        assert_eq!(stop, AfterResponse::Shutdown);
    }
}
