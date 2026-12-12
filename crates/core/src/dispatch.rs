//! JSON-RPC methods for the resident core.
//!
//! Responsible for ping, shutdown, adapter ensure/call, and adapter status.
//! Callers establish a session with `adapter.cli.ensure` or
//! `adapter.mcp.ensure` before issuing `adapter.cli.call` or
//! `adapter.mcp.call`; cold calls are rejected rather than starting a session,
//! so timed calls only measure an already-warm session.
//!
//! Not responsible for socket framing, for how a session keeps its child
//! process, or for where the adapter programs come from.

use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::time::Instant;

use crevv_adapters::{
    AdapterError, AdapterKind, AdapterSupervisor, LaunchSpec, McpEra, SessionStats,
};
use crevv_ipc::{AfterResponse, JsonRpcErrorObject, JsonRpcRequest, JsonRpcResponse};

/// Where the CLI adapter's program is configured.
const CLI_PROGRAM_VAR: &str = "CREVV_ADAPTER_CLI_PROGRAM";
const CLI_ARGS_VAR: &str = "CREVV_ADAPTER_CLI_ARGS";
/// Where the MCP adapter's program is configured.
const MCP_PROGRAM_VAR: &str = "CREVV_ADAPTER_MCP_PROGRAM";
const MCP_ARGS_VAR: &str = "CREVV_ADAPTER_MCP_ARGS";

pub struct Core {
    adapters: AdapterSupervisor,
}

impl Core {
    /// Build a core with the adapters configured from the environment.
    ///
    /// The four `CREVV_ADAPTER_*` variables are read once, here. Anything
    /// missing, blank, not a file, or not executable counts as "not
    /// configured": nothing is spawned and no substitute program is picked.
    /// Later ensures never re-read the environment.
    pub fn new() -> Self {
        let cli = launch_spec_from_env(CLI_PROGRAM_VAR, CLI_ARGS_VAR);
        let mcp = launch_spec_from_env(MCP_PROGRAM_VAR, MCP_ARGS_VAR);
        Self {
            adapters: AdapterSupervisor::new_with_launchers(cli, mcp),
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
            "adapter.cli.ensure" => self.ensure_cli(request),
            "adapter.mcp.ensure" => self.ensure_mcp(request),
            "adapter.mcp.tools" => self.timed_mcp_tools(request),
            "adapter.cli.call" => self.timed_cli(request),
            "adapter.mcp.call" => self.timed_mcp(request),
            other => (
                error(request.id, -32601, format!("method not found: {other}")),
                AfterResponse::Continue,
            ),
        }
    }

    fn ensure_cli(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        if let Err(err) = self.adapters.ensure_cli() {
            return (adapter_error(request.id, err), AfterResponse::Continue);
        }
        (
            ok(request.id, snapshot_body(&self.adapters.cli_snapshot())),
            AfterResponse::Continue,
        )
    }

    fn ensure_mcp(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        self.adapters.ensure_mcp();
        (
            ok(request.id, snapshot_body(&self.adapters.mcp_snapshot())),
            AfterResponse::Continue,
        )
    }

    fn timed_cli(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        let input = input_text(request);
        // Startup happens in `adapter.cli.ensure`. This interval is only the warm call.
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

    /// `adapter.mcp.tools`: list the peer's tools.
    ///
    /// Listing needs no arguments, so a request that carries any is a local
    /// shape error and is refused before a session is touched.
    fn timed_mcp_tools(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        if !accepts_no_params(&request.params) {
            return (
                error(
                    request.id,
                    -32602,
                    format!(
                        "invalid params for adapter.mcp.tools: {}, expected {{}} or none",
                        request.params
                    ),
                ),
                AfterResponse::Continue,
            );
        }
        // Listing runs on an already-warm session, like every timed call.
        let started = Instant::now();
        match self.adapters.list_mcp("") {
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
        let input = input_text(request);
        // Handshake happens in `adapter.mcp.ensure`. This interval is only the warm call.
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

/// Turn one program/args variable pair into a launch spec, if usable.
fn launch_spec_from_env(program_var: &str, args_var: &str) -> Option<LaunchSpec> {
    let program = std::env::var_os(program_var)?;
    let program = program.to_string_lossy().trim().to_string();
    if program.is_empty() {
        return None;
    }
    let program = PathBuf::from(program);
    let metadata = std::fs::metadata(&program).ok()?;
    if !metadata.is_file() {
        return None;
    }
    if metadata.permissions().mode() & 0o111 == 0 {
        return None;
    }
    let args = std::env::var(args_var)
        .unwrap_or_default()
        .split_whitespace()
        .map(str::to_string)
        .collect();
    Some(LaunchSpec {
        program,
        args,
        env: Vec::new(),
    })
}

/// Swap in an already-built supervisor. Test-only: not a constructor, and it
/// returns nothing, so `Core::new()` stays the only way to make a `Core`.
#[cfg(test)]
pub(crate) fn install_adapters(core: &mut Core, adapters: AdapterSupervisor) {
    core.adapters = adapters;
}

fn input_text(request: &JsonRpcRequest) -> String {
    request
        .params
        .get("input")
        .and_then(|value| value.as_str())
        .unwrap_or("")
        .to_string()
}

/// A request that takes arguments accepts `{}` and nothing else.
///
/// `crates/ipc` turns a missing `params` and an explicit `"params": null` into
/// the same `Value::Null`, so one check covers both.
fn accepts_no_params(params: &serde_json::Value) -> bool {
    match params {
        serde_json::Value::Null => true,
        serde_json::Value::Object(fields) => fields.is_empty(),
        _ => false,
    }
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
        error: Some(JsonRpcErrorObject::new(code, message)),
    }
}

fn error_with_data(
    id: u64,
    code: i64,
    message: impl Into<String>,
    data: serde_json::Value,
) -> JsonRpcResponse {
    JsonRpcResponse {
        jsonrpc: "2.0".into(),
        id,
        result: None,
        error: Some(JsonRpcErrorObject::with_data(code, message, data)),
    }
}

fn adapter_error(id: u64, err: AdapterError) -> JsonRpcResponse {
    // Formatted before the match: the peer payload is moved out of the
    // variant, and every arm still needs the message.
    let message = err.to_string();
    match err {
        AdapterError::CliCold => error_with_data(
            id,
            -32001,
            message,
            serde_json::json!({ "reason": "cli_not_ready" }),
        ),
        AdapterError::McpCold => error_with_data(
            id,
            -32002,
            message,
            serde_json::json!({ "reason": "mcp_not_ready" }),
        ),
        AdapterError::CliStopped => error(id, -32000, message),
        // The peer said no in protocol terms: report it as this product's
        // "peer protocol error" and keep the peer's own words.
        AdapterError::McpToolError(peer_error) => error_with_data(
            id,
            -32003,
            message,
            serde_json::json!({ "peer_error": peer_error }),
        ),
    }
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
        "pid": stats.pid,
        "era": era_name(stats.era),
        "protocol_version": stats.protocol_version,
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
        "pid": stats.pid,
        "era": era_name(stats.era),
        "protocol_version": stats.protocol_version,
    })
}

fn era_name(era: Option<McpEra>) -> Option<&'static str> {
    match era {
        Some(McpEra::Modern) => Some("modern"),
        Some(McpEra::Legacy) => Some("legacy"),
        None => None,
    }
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

    /// A core whose adapters point at the test peers, injected directly.
    ///
    /// `Core::new()` is untouched: its behavior without configuration is what
    /// the cold-rejection cases below rely on.
    fn core_with_fixtures() -> Core {
        let mut core = Core::new();
        core.adapters = AdapterSupervisor::new_with_launchers(
            Some(crate::test_support::cli_spec()),
            Some(crate::test_support::mcp_spec("modern")),
        );
        core
    }

    #[test]
    fn warm_cli_and_mcp_sessions_survive_later_calls() {
        let mut core = core_with_fixtures();
        let (status, _) = core.dispatch(&JsonRpcRequest::new(
            1,
            "adapter.status",
            serde_json::json!({}),
        ));
        let status = status.result.unwrap();
        assert_eq!(status["cli"]["warm"], false);
        assert_eq!(status["mcp"]["warm"], false);

        let (cli_ensure, keep) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.cli.ensure",
            serde_json::json!({}),
        ));
        assert_eq!(keep, AfterResponse::Continue);
        let cli_ensure = cli_ensure.result.unwrap();
        assert_eq!(cli_ensure["establishments"], 1);
        assert_eq!(cli_ensure["warm"], true);
        assert!(cli_ensure["pid"].as_u64().is_some_and(|pid| pid > 0));
        assert_eq!(cli_ensure["era"], serde_json::Value::Null);
        assert_eq!(cli_ensure["protocol_version"], serde_json::Value::Null);

        let (first, keep) = core.dispatch(&JsonRpcRequest::new(
            3,
            "adapter.cli.call",
            serde_json::json!({ "input": "one" }),
        ));
        assert_eq!(keep, AfterResponse::Continue);
        let (second, _) = core.dispatch(&JsonRpcRequest::new(
            4,
            "adapter.cli.call",
            serde_json::json!({ "input": "two" }),
        ));
        let first = first.result.unwrap();
        let second = second.result.unwrap();
        assert_eq!(cli_ensure["session_id"], first["session_id"]);
        assert_eq!(first["session_id"], second["session_id"]);
        assert_eq!(second["establishments"], 1);
        assert_eq!(second["calls"], 2);
        assert_eq!(second["warm"], true);
        assert_eq!(second["output"], "cli:two");
        assert!(second["core_overhead_ns"].is_number());

        let (mcp_ensure, _) = core.dispatch(&JsonRpcRequest::new(
            5,
            "adapter.mcp.ensure",
            serde_json::json!({}),
        ));
        let mcp_ensure = mcp_ensure.result.unwrap();
        assert_eq!(mcp_ensure["establishments"], 1);
        assert_eq!(mcp_ensure["warm"], true);
        assert!(mcp_ensure["pid"].as_u64().is_some_and(|pid| pid > 0));
        assert_eq!(mcp_ensure["era"], "modern");
        assert_eq!(mcp_ensure["protocol_version"], "2026-07-28");

        let (mcp1, _) = core.dispatch(&JsonRpcRequest::new(
            6,
            "adapter.mcp.call",
            mcp_call_params("echo", serde_json::json!({})),
        ));
        let (mcp2, _) = core.dispatch(&JsonRpcRequest::new(
            7,
            "adapter.mcp.call",
            mcp_call_params("echo", serde_json::json!({"n": 2})),
        ));
        let mcp1 = mcp1.result.unwrap();
        let mcp2 = mcp2.result.unwrap();
        assert_eq!(mcp_ensure["session_id"], mcp1["session_id"]);
        assert_eq!(mcp1["session_id"], mcp2["session_id"]);
        assert_ne!(mcp2["session_id"], second["session_id"]);
        assert_eq!(mcp2["establishments"], 1);
        assert_eq!(mcp2["calls"], 2);
        assert_eq!(mcp2["warm"], true);
        // A real MCP peer decides the payload: this step calls a tool, so the
        // output is that tool's own result rather than a synthesized string.
        let output: serde_json::Value =
            serde_json::from_str(mcp2["output"].as_str().expect("output text"))
                .expect("output is json");
        assert_eq!(output["isError"], false);
        assert_eq!(output["content"][0]["text"], "echo");

        let (status, _) = core.dispatch(&JsonRpcRequest::new(
            8,
            "adapter.status",
            serde_json::json!({}),
        ));
        let status = status.result.unwrap();
        assert_eq!(status["cli"]["establishments"], 1);
        assert_eq!(status["cli"]["calls"], 2);
        assert_eq!(status["mcp"]["establishments"], 1);
        assert_eq!(status["mcp"]["calls"], 2);
        assert_eq!(status["cli"]["pid"], second["pid"]);
        assert_eq!(status["mcp"]["pid"], mcp2["pid"]);
        assert_eq!(status["mcp"]["era"], "modern");
        assert_eq!(status["mcp"]["protocol_version"], "2026-07-28");
        assert_eq!(status["cli"]["era"], serde_json::Value::Null);
    }

    #[test]
    fn cold_cli_call_is_rejected_without_changing_state() {
        let mut core = Core::new();
        let (resp, keep) = core.dispatch(&JsonRpcRequest::new(
            1,
            "adapter.cli.call",
            serde_json::json!({ "input": "cold" }),
        ));
        assert_eq!(keep, AfterResponse::Continue);
        assert!(resp.result.is_none());
        let err = resp.error.unwrap();
        assert_eq!(err.code, -32001);
        assert_eq!(
            err.data,
            Some(serde_json::json!({ "reason": "cli_not_ready" }))
        );

        let (status, _) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.status",
            serde_json::json!({}),
        ));
        let status = status.result.unwrap();
        assert_eq!(status["cli"]["establishments"], 0);
        assert_eq!(status["cli"]["calls"], 0);
        assert_eq!(status["cli"]["session_id"], 0);
        assert_eq!(status["cli"]["warm"], false);
    }

    #[test]
    fn cold_mcp_call_is_rejected_without_changing_state() {
        let mut core = Core::new();
        let (resp, keep) = core.dispatch(&JsonRpcRequest::new(
            1,
            "adapter.mcp.call",
            mcp_call_params("echo", serde_json::json!({})),
        ));
        assert_eq!(keep, AfterResponse::Continue);
        assert!(resp.result.is_none());
        let err = resp.error.unwrap();
        assert_eq!(err.code, -32002);
        assert_eq!(
            err.data,
            Some(serde_json::json!({ "reason": "mcp_not_ready" }))
        );

        let (status, _) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.status",
            serde_json::json!({}),
        ));
        let status = status.result.unwrap();
        assert_eq!(status["mcp"]["establishments"], 0);
        assert_eq!(status["mcp"]["calls"], 0);
        assert_eq!(status["mcp"]["session_id"], 0);
        assert_eq!(status["mcp"]["warm"], false);
    }

    #[test]
    fn ensuring_one_adapter_does_not_warm_the_other() {
        let mut cli_only = core_with_fixtures();
        let (cli_ensure, _) = cli_only.dispatch(&JsonRpcRequest::new(
            1,
            "adapter.cli.ensure",
            serde_json::json!({}),
        ));
        assert!(cli_ensure.result.is_some());
        let (cold_mcp, _) = cli_only.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.mcp.call",
            mcp_call_params("echo", serde_json::json!({})),
        ));
        let mcp_err = cold_mcp.error.unwrap();
        assert_eq!(mcp_err.code, -32002);
        assert_eq!(
            mcp_err.data,
            Some(serde_json::json!({ "reason": "mcp_not_ready" }))
        );
        let (status, _) = cli_only.dispatch(&JsonRpcRequest::new(
            3,
            "adapter.status",
            serde_json::json!({}),
        ));
        assert_eq!(status.result.unwrap()["mcp"]["establishments"], 0);

        let mut mcp_only = core_with_fixtures();
        let (mcp_ensure, _) = mcp_only.dispatch(&JsonRpcRequest::new(
            1,
            "adapter.mcp.ensure",
            serde_json::json!({}),
        ));
        assert!(mcp_ensure.result.is_some());
        let (cold_cli, _) = mcp_only.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.cli.call",
            serde_json::json!({ "input": "nope" }),
        ));
        let cli_err = cold_cli.error.unwrap();
        assert_eq!(cli_err.code, -32001);
        assert_eq!(
            cli_err.data,
            Some(serde_json::json!({ "reason": "cli_not_ready" }))
        );
        let (status, _) = mcp_only.dispatch(&JsonRpcRequest::new(
            3,
            "adapter.status",
            serde_json::json!({}),
        ));
        assert_eq!(status.result.unwrap()["cli"]["establishments"], 0);
    }

    #[test]
    fn ensure_is_idempotent_for_cli_and_mcp() {
        let mut core = core_with_fixtures();

        let (cli1, _) = core.dispatch(&JsonRpcRequest::new(
            1,
            "adapter.cli.ensure",
            serde_json::json!({}),
        ));
        let (cli2, _) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.cli.ensure",
            serde_json::json!({}),
        ));
        let cli1 = cli1.result.unwrap();
        let cli2 = cli2.result.unwrap();
        assert_eq!(cli1["session_id"], cli2["session_id"]);
        assert_eq!(cli1["establishments"], 1);
        assert_eq!(cli2["establishments"], 1);
        assert_eq!(cli2["calls"], 0);
        assert_eq!(cli2["warm"], true);

        let (mcp1, _) = core.dispatch(&JsonRpcRequest::new(
            3,
            "adapter.mcp.ensure",
            serde_json::json!({}),
        ));
        let (mcp2, _) = core.dispatch(&JsonRpcRequest::new(
            4,
            "adapter.mcp.ensure",
            serde_json::json!({}),
        ));
        let mcp1 = mcp1.result.unwrap();
        let mcp2 = mcp2.result.unwrap();
        assert_eq!(mcp1["session_id"], mcp2["session_id"]);
        assert_eq!(mcp1["establishments"], 1);
        assert_eq!(mcp2["establishments"], 1);
        assert_eq!(mcp2["calls"], 0);
        assert_eq!(mcp2["warm"], true);
    }

    #[test]
    fn calls_succeed_after_cold_rejection_and_ensure() {
        let mut core = core_with_fixtures();

        let (cold_cli, _) = core.dispatch(&JsonRpcRequest::new(
            1,
            "adapter.cli.call",
            serde_json::json!({ "input": "early" }),
        ));
        assert_eq!(cold_cli.error.unwrap().code, -32001);

        let (cold_mcp, _) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.mcp.call",
            mcp_call_params("echo", serde_json::json!({})),
        ));
        assert_eq!(cold_mcp.error.unwrap().code, -32002);

        let (cli_ensure, _) = core.dispatch(&JsonRpcRequest::new(
            3,
            "adapter.cli.ensure",
            serde_json::json!({}),
        ));
        let cli_ensure = cli_ensure.result.unwrap();
        let (cli_call, _) = core.dispatch(&JsonRpcRequest::new(
            4,
            "adapter.cli.call",
            serde_json::json!({ "input": "ready" }),
        ));
        let cli_call = cli_call.result.unwrap();
        assert_eq!(cli_call["session_id"], cli_ensure["session_id"]);
        assert_eq!(cli_call["establishments"], 1);
        assert_eq!(cli_call["calls"], 1);
        assert_eq!(cli_call["warm"], true);

        let (mcp_ensure, _) = core.dispatch(&JsonRpcRequest::new(
            5,
            "adapter.mcp.ensure",
            serde_json::json!({}),
        ));
        let mcp_ensure = mcp_ensure.result.unwrap();
        let (mcp_call, _) = core.dispatch(&JsonRpcRequest::new(
            6,
            "adapter.mcp.call",
            mcp_call_params("echo", serde_json::json!({})),
        ));
        let mcp_call = mcp_call.result.unwrap();
        assert_eq!(mcp_call["session_id"], mcp_ensure["session_id"]);
        assert_eq!(mcp_call["establishments"], 1);
        assert_eq!(mcp_call["calls"], 1);
        assert_eq!(mcp_call["warm"], true);
    }

    /// AC-CALL-6: the peer's own error object travels in `data.peer_error`,
    /// and the code is this product's `-32003`, never the peer's `-32602`.
    #[test]
    fn mcp_tool_error_maps_to_peer_protocol_error() {
        let peer_error = serde_json::json!({
            "code": -32602,
            "message": "unknown tool: nope",
            "data": null,
        });
        let resp = adapter_error(1, AdapterError::McpToolError(peer_error.clone()));
        let err = resp.error.expect("an error response");
        assert_eq!(err.code, -32003);
        assert_eq!(
            err.data,
            Some(serde_json::json!({ "peer_error": peer_error }))
        );
        assert!(resp.result.is_none(), "an error response carries no output");
    }

    /// The `tools/list` answer the fixture sends, which is the listing golden.
    fn tools_list_golden() -> serde_json::Value {
        serde_json::json!({
            "tools": [ { "name": "echo", "description": "echo input" } ]
        })
    }

    /// `adapter.mcp.call` params: the call itself, as one JSON object of text.
    fn mcp_call_params(tool: &str, arguments: serde_json::Value) -> serde_json::Value {
        let input = serde_json::json!({ "name": tool, "arguments": arguments }).to_string();
        serde_json::json!({ "input": input })
    }

    fn ensure_mcp(core: &mut Core, id: u64) -> serde_json::Value {
        let (resp, keep) = core.dispatch(&JsonRpcRequest::new(
            id,
            "adapter.mcp.ensure",
            serde_json::json!({}),
        ));
        assert_eq!(keep, AfterResponse::Continue);
        resp.result.expect("adapter.mcp.ensure result")
    }

    /// AC-CALL-1: listing returns the peer's result and does not move `calls`.
    #[test]
    fn mcp_tools_lists_the_peers_tools_without_counting_calls() {
        let mut core = core_with_fixtures();
        let ensured = ensure_mcp(&mut core, 1);

        let (resp, keep) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.mcp.tools",
            serde_json::json!({}),
        ));
        assert_eq!(keep, AfterResponse::Continue);
        let body = resp.result.expect("a listing result");
        assert_eq!(body["adapter"], "mcp");
        assert_eq!(body["session_id"], ensured["session_id"]);
        assert_eq!(body["establishments"], 1);
        assert_eq!(body["calls"], 0, "listing is not a business call");
        assert_eq!(body["warm"], true);
        assert_eq!(body["era"], "modern");
        assert_eq!(body["protocol_version"], "2026-07-28");
        assert!(body["core_overhead_ns"].is_number());
        let output: serde_json::Value =
            serde_json::from_str(body["output"].as_str().expect("output text"))
                .expect("output is json");
        assert_eq!(output, tools_list_golden());

        let (status, _) = core.dispatch(&JsonRpcRequest::new(
            3,
            "adapter.status",
            serde_json::json!({}),
        ));
        assert_eq!(status.result.unwrap()["mcp"]["calls"], 0);
    }

    /// AC-CALL-1: `adapter.mcp.tools` takes no arguments, so `{}` and "no
    /// params at all" are the only shapes it accepts.
    #[test]
    fn mcp_tools_accepts_no_params_but_nothing_else() {
        let mut core = core_with_fixtures();
        ensure_mcp(&mut core, 1);

        for accepted in [serde_json::Value::Null, serde_json::json!({})] {
            let (resp, _) = core.dispatch(&JsonRpcRequest::new(
                2,
                "adapter.mcp.tools",
                accepted.clone(),
            ));
            assert!(
                resp.result.is_some(),
                "params {accepted} must be accepted, got {:?}",
                resp.error
            );
        }

        for refused in [
            serde_json::json!({ "input": "" }),
            serde_json::json!({ "name": "echo" }),
            serde_json::json!([]),
            serde_json::json!([{}]),
            serde_json::json!("text"),
            serde_json::json!(5),
            serde_json::json!(true),
        ] {
            let (resp, keep) = core.dispatch(&JsonRpcRequest::new(
                3,
                "adapter.mcp.tools",
                refused.clone(),
            ));
            assert_eq!(keep, AfterResponse::Continue);
            assert!(resp.result.is_none(), "params {refused} must be refused");
            assert_eq!(resp.error.expect("an error").code, -32602);
        }

        let (status, _) = core.dispatch(&JsonRpcRequest::new(
            4,
            "adapter.status",
            serde_json::json!({}),
        ));
        let status = status.result.unwrap();
        assert_eq!(status["mcp"]["calls"], 0, "a refused request ran nothing");
        assert_eq!(status["mcp"]["establishments"], 1);
    }

    /// AC-CALL-1: listing on an unready session is the same cold rejection as
    /// any other MCP request.
    #[test]
    fn mcp_tools_on_a_cold_session_is_rejected() {
        let mut core = Core::new();
        let (resp, _) = core.dispatch(&JsonRpcRequest::new(
            1,
            "adapter.mcp.tools",
            serde_json::json!({}),
        ));
        assert!(resp.result.is_none());
        let err = resp.error.expect("a cold error");
        assert_eq!(err.code, -32002);
        assert_eq!(
            err.data,
            Some(serde_json::json!({ "reason": "mcp_not_ready" }))
        );
    }

    #[test]
    fn cli_stopped_maps_to_server_error_without_cold_reason() {
        let resp = adapter_error(1, AdapterError::CliStopped);
        let err = resp.error.unwrap();
        assert_eq!(err.code, -32000);
        assert!(err.data.is_none());
    }

    #[test]
    fn shutdown_is_the_only_stop_signal() {
        let mut core = Core::new();
        let (pong, keep) = core.dispatch(&JsonRpcRequest::ping(1));
        assert_eq!(keep, AfterResponse::Continue);
        assert_eq!(pong.result, Some(serde_json::json!({ "ok": true })));
        let (missing, keep) = core.dispatch(&JsonRpcRequest::new(2, "nope", serde_json::json!({})));
        assert_eq!(keep, AfterResponse::Continue);
        let missing_err = missing.error.unwrap();
        assert_eq!(missing_err.code, -32601);
        assert!(missing_err.data.is_none());
        let (_, stop) = core.dispatch(&JsonRpcRequest::new(3, "shutdown", serde_json::json!({})));
        assert_eq!(stop, AfterResponse::Shutdown);
    }
}
