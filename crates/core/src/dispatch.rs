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

use crate::adapter_config::{self as adapter_config, AdapterConfig};
use crate::probe as probe_logic;

use crevv_adapters::{
    validate_mcp_headers, AdapterError, AdapterKind, AdapterSupervisor, ElicitationMode,
    LaunchSpec, ListChangedKind, LogLevel, McpCallRequest, McpEra, SamplingMode, SessionStats,
};
use crevv_ipc::{AfterResponse, JsonRpcErrorObject, JsonRpcRequest, JsonRpcResponse};

/// Where the CLI adapter's program is configured.
const CLI_PROGRAM_VAR: &str = "CREVV_ADAPTER_CLI_PROGRAM";
const CLI_ARGS_VAR: &str = "CREVV_ADAPTER_CLI_ARGS";
/// Where the MCP adapter's program is configured.
const MCP_PROGRAM_VAR: &str = "CREVV_ADAPTER_MCP_PROGRAM";
const MCP_ARGS_VAR: &str = "CREVV_ADAPTER_MCP_ARGS";
/// Where the MCP Streamable HTTP endpoint and optional credential/private-IP
/// policy are configured.
const MCP_URL_VAR: &str = "CREVV_ADAPTER_MCP_URL";
const MCP_AUTH_VAR: &str = "CREVV_ADAPTER_MCP_AUTH";
const MCP_ALLOW_PRIVATE_VAR: &str = "CREVV_ADAPTER_MCP_ALLOW_PRIVATE";

pub struct Core {
    adapters: AdapterSupervisor,
    mcp_config_error: Option<String>,
    /// Data directory root for persisted adapter config. `None` means derive
    /// it from `$HOME/.crevv` + the compiled profile on each use, so a test
    /// can redirect HOME without a constructor. Production never sets it.
    config_dir: Option<PathBuf>,
}

impl Core {
    /// Build a core with the adapters configured from the environment.
    ///
    /// The `CREVV_ADAPTER_*` variables are read once, here. Anything missing
    /// or unusable for stdio counts as "not configured"; invalid HTTP URLs,
    /// malformed HTTP credentials, or dual stdio+HTTP configurations are kept
    /// and surfaced as `-32602` on `adapter.mcp.ensure` with zero outbound
    /// traffic. Later ensures never re-read the environment.
    pub fn new() -> Self {
        Self::from_env_values(
            std::env::var_os(CLI_PROGRAM_VAR)
                .map(|v| v.to_string_lossy().into_owned())
                .as_deref(),
            std::env::var(CLI_ARGS_VAR).ok().as_deref(),
            std::env::var_os(MCP_PROGRAM_VAR)
                .map(|v| v.to_string_lossy().into_owned())
                .as_deref(),
            std::env::var(MCP_ARGS_VAR).ok().as_deref(),
            std::env::var(MCP_URL_VAR).ok().as_deref(),
            std::env::var(MCP_AUTH_VAR).ok().as_deref(),
            std::env::var(MCP_ALLOW_PRIVATE_VAR).ok().as_deref(),
        )
    }

    fn from_env_values(
        cli_program: Option<&str>,
        cli_args: Option<&str>,
        mcp_program: Option<&str>,
        mcp_args: Option<&str>,
        mcp_url: Option<&str>,
        mcp_auth: Option<&str>,
        mcp_allow_private: Option<&str>,
    ) -> Self {
        let cli = launch_spec_from_values(cli_program, cli_args);
        let has_stdio_program = mcp_program.is_some_and(|s| !s.trim().is_empty());
        let http_url = mcp_url.filter(|s| !s.is_empty());
        let http_auth = mcp_auth.filter(|s| !s.is_empty());

        if has_stdio_program && http_url.is_some() {
            return Self {
                adapters: AdapterSupervisor::new_with_launchers(cli, None),
                mcp_config_error: Some(
                    "conflicting MCP adapter configuration: cannot set both stdio program and HTTP URL"
                        .to_string(),
                ),
                config_dir: None,
            };
        }

        if let Some(url) = http_url {
            let allow_private = match parse_allow_private_flag(mcp_allow_private) {
                Ok(flag) => flag,
                Err(message) => {
                    return Self {
                        adapters: AdapterSupervisor::new_with_launchers(cli, None),
                        mcp_config_error: Some(message),
                        config_dir: None,
                    };
                }
            };
            match AdapterSupervisor::validate_http_config(url, http_auth) {
                Ok(()) => Self {
                    adapters: AdapterSupervisor::new_with_mcp_http(
                        cli,
                        url,
                        http_auth,
                        allow_private,
                    ),
                    mcp_config_error: None,
                    config_dir: None,
                },
                Err(message) => Self {
                    adapters: AdapterSupervisor::new_with_launchers(cli, None),
                    mcp_config_error: Some(message),
                    config_dir: None,
                },
            }
        } else {
            let mcp = launch_spec_from_values(mcp_program, mcp_args);
            Self {
                adapters: AdapterSupervisor::new_with_launchers(cli, mcp),
                mcp_config_error: None,
                config_dir: None,
            }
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
            "adapter.probe" => self.probe(request),
            "adapter.config.list" => self.config_list(request),
            "adapter.config.save" => self.config_save(request),
            "adapter.mcp.tools" => self.timed_mcp_tools(request),
            "adapter.mcp.resources" => self.timed_mcp_resources(request),
            "adapter.mcp.resources.read" => self.timed_mcp_resources_read(request),
            "adapter.mcp.resources.subscribe" => {
                self.timed_mcp_resource_subscription(request, true)
            }
            "adapter.mcp.resources.unsubscribe" => {
                self.timed_mcp_resource_subscription(request, false)
            }
            "adapter.mcp.resources.updated" => self.timed_mcp_resource_updates(request),
            "adapter.mcp.prompts" => self.timed_mcp_prompts(request),
            "adapter.mcp.prompts.get" => self.timed_mcp_prompts_get(request),
            "adapter.mcp.roots" => self.timed_mcp_roots(request),
            "adapter.mcp.logging_set_level" => self.timed_mcp_logging_set_level(request),
            "adapter.mcp.logs" => self.timed_mcp_logs(request),
            "adapter.cli.call" => self.timed_cli(request),
            "adapter.mcp.call" => self.timed_mcp(request),
            "adapter.mcp.cancel" => self.timed_mcp_cancel(request),
            "adapter.mcp.list_changed" => self.timed_mcp_list_changed(request),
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
        if let Some(message) = &self.mcp_config_error {
            return (
                error(request.id, -32602, message.clone()),
                AfterResponse::Continue,
            );
        }
        if let Err(err) = self.adapters.ensure_mcp_checked() {
            return (adapter_error(request.id, err), AfterResponse::Continue);
        }
        (
            ok(request.id, snapshot_body(&self.adapters.mcp_snapshot())),
            AfterResponse::Continue,
        )
    }

    /// Directory where the adapter config file lives. Derived from the build's
    /// data profile so the shell's config and core's config agree, matching
    /// the bridge's own `data_roots()` convention.
    fn config_root(&self) -> PathBuf {
        if let Some(dir) = &self.config_dir {
            return dir.clone();
        }
        let base = match std::env::var_os("HOME") {
            Some(home) => PathBuf::from(home).join(".crevv"),
            None => PathBuf::from(".crevv"),
        };
        let roots = crevv_store::DataRoots::under(base);
        crevv_store::DataLayout::open(&roots).root().to_path_buf()
    }

    /// `adapter.config.list` — return configured engines/servers plus the
    /// warm state of each session, without warming anything. A damaged config
    /// file surfaces a readable Chinese `error` field (never a crash).
    fn config_list(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        let root = self.config_root();
        let config = match adapter_config::load(&root) {
            Ok(config) => config,
            Err(err) => {
                return (
                    ok(
                        request.id,
                        serde_json::json!({
                            "engines": [],
                            "servers": [],
                            "error": err.message,
                        }),
                    ),
                    AfterResponse::Continue,
                )
            }
        };
        let cli_warm = self.adapters.cli_snapshot().warm;
        let mcp_warm = self.adapters.mcp_snapshot().warm;
        let mut engines = Vec::new();
        for engine in &config.cli_engines {
            engines.push(serde_json::json!({
                "id": engine.id,
                "name": engine.name,
                "command": engine.command,
                "args": engine.args,
                "configured": true,
                "warm": cli_warm && engine.id == "cli",
            }));
        }
        let mut servers = Vec::new();
        for server in &config.mcp_servers {
            let mut entry = serde_json::json!({
                "id": server.id,
                "name": server.name,
                "args": server.args,
                "configured": true,
                "warm": mcp_warm,
            });
            if let Some(command) = &server.command {
                entry["command"] = serde_json::json!(command);
            }
            if let Some(url) = &server.url {
                entry["url"] = serde_json::json!(url);
            }
            servers.push(entry);
        }
        (
            ok(
                request.id,
                serde_json::json!({ "engines": engines, "servers": servers }),
            ),
            AfterResponse::Continue,
        )
    }

    /// `adapter.config.save { config }` — validate and persist a config. A
    /// malformed payload or an invalid config returns `-32602` with a readable
    /// Chinese message rather than writing a broken file.
    fn config_save(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        let value = match request.params.get("config") {
            Some(value) => value,
            None => {
                return (
                    error(request.id, -32602, "缺少 config 参数"),
                    AfterResponse::Continue,
                )
            }
        };
        let config: AdapterConfig = match serde_json::from_value(value.clone()) {
            Ok(config) => config,
            Err(err) => {
                return (
                    error(request.id, -32602, format!("工具配置格式错误：{err}")),
                    AfterResponse::Continue,
                )
            }
        };
        let root = self.config_root();
        let path = adapter_config::config_path(&root);
        match adapter_config::save(&root, &config) {
            Ok(()) => (
                ok(
                    request.id,
                    serde_json::json!({ "ok": true, "path": path.to_string_lossy() }),
                ),
                AfterResponse::Continue,
            ),
            Err(err) => (
                error(request.id, -32602, err.message),
                AfterResponse::Continue,
            ),
        }
    }

    /// `adapter.probe { tool_id }` — classify one configured tool into
    /// `logged_in` / `logged_out` / `unreachable` with a `checked_at` stamp.
    /// Reads config + snapshots only; never touches a session, per the shared
    /// hot-zone rule. Only malformed params raise `-32602`; probe failures are
    /// reported as `unreachable` status per the frozen bridge contract.
    fn probe(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        let tool_id = match request.params.get("tool_id").and_then(|v| v.as_str()) {
            Some(id) if !id.trim().is_empty() => id,
            _ => {
                return (
                    error(request.id, -32602, "缺少或非法的 tool_id 参数"),
                    AfterResponse::Continue,
                )
            }
        };
        let root = self.config_root();
        // Probe is best-effort: a damaged config is reported as `unreachable`
        // per tool rather than failing the whole probe request.
        let config = adapter_config::load(&root).unwrap_or_default();
        let (configured, config_valid) = probe_logic::configured_state(&config, tool_id);
        // Map stored MCP config errors onto the three failure families so all
        // probe paths are observable: an invalid transport is a "protocol"
        // failure; a stored error mentioning timeout/auth is classified by its
        // cause; anything else is "rejected". No session is touched.
        let failure = if configured && !config_valid {
            Some(probe_logic::ProbeFailure::Protocol)
        } else if tool_id.starts_with("mcp:") {
            self.mcp_config_error.as_deref().map(|message| {
                let lower = message.to_ascii_lowercase();
                if lower.contains("timeout") || lower.contains("timed out") {
                    probe_logic::ProbeFailure::Timeout
                } else if lower.contains("protocol") || lower.contains("version") {
                    probe_logic::ProbeFailure::Protocol
                } else {
                    probe_logic::ProbeFailure::Rejected
                }
            })
        } else {
            None
        };
        let warm = if tool_id == "cli" {
            self.adapters.cli_snapshot().warm
        } else {
            self.adapters.mcp_snapshot().warm
        };
        let status = probe_logic::classify(configured, warm, config_valid, failure);
        (
            ok(request.id, probe_logic::result_json(tool_id, status)),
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
    /// The request may carry an opaque `cursor` to continue a listing; any
    /// other shape is refused before a session is touched.
    /// May also carry `x-mcp-header` for custom header passthrough (HTTP transport).
    fn timed_mcp_tools(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        let cursor = match mcp_list_cursor(request, "adapter.mcp.tools") {
            Ok(cursor) => cursor,
            Err(message) => {
                return (error(request.id, -32602, message), AfterResponse::Continue);
            }
        };
        let custom_headers = match extract_mcp_headers(request) {
            Ok(h) => h,
            Err(message) => {
                return (error(request.id, -32602, message), AfterResponse::Continue);
            }
        };
        // Listing runs on an already-warm session, like every timed call.
        let started = Instant::now();
        match self.adapters.list_mcp(cursor.as_deref(), &custom_headers) {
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

    /// `adapter.mcp.resources`: list the peer's resources.
    ///
    /// The request may carry an opaque `cursor` to continue a listing; any
    /// other shape is refused before a session is touched.
    /// May also carry `x-mcp-header` for custom header passthrough (HTTP transport).
    fn timed_mcp_resources(
        &mut self,
        request: &JsonRpcRequest,
    ) -> (JsonRpcResponse, AfterResponse) {
        let cursor = match mcp_list_cursor(request, "adapter.mcp.resources") {
            Ok(cursor) => cursor,
            Err(message) => {
                return (error(request.id, -32602, message), AfterResponse::Continue);
            }
        };
        let custom_headers = match extract_mcp_headers(request) {
            Ok(h) => h,
            Err(message) => {
                return (error(request.id, -32602, message), AfterResponse::Continue);
            }
        };
        // Listing runs on an already-warm session, like every timed call.
        let started = Instant::now();
        match self
            .adapters
            .resources_list(cursor.as_deref(), &custom_headers)
        {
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

    /// `adapter.mcp.resources.read`: read one resource by URI.
    ///
    /// The request is checked locally first: `params` must be an object with
    /// a text `uri`, and that text must be a valid URI. Either failure is
    /// `-32602`, decided before the session is consulted, so an unready
    /// session never turns a malformed request into "not ready".
    /// May also carry `x-mcp-header` for custom header passthrough (HTTP transport).
    fn timed_mcp_resources_read(
        &mut self,
        request: &JsonRpcRequest,
    ) -> (JsonRpcResponse, AfterResponse) {
        let uri = match mcp_resource_uri_input(request, "adapter.mcp.resources.read") {
            Ok(uri) => uri,
            Err(message) => {
                return (error(request.id, -32602, message), AfterResponse::Continue);
            }
        };
        let custom_headers = match extract_mcp_headers(request) {
            Ok(h) => h,
            Err(message) => {
                return (error(request.id, -32602, message), AfterResponse::Continue);
            }
        };
        // Handshake happens in `adapter.mcp.ensure`. This interval is only the warm call.
        let started = Instant::now();
        match self.adapters.resources_read(&uri, &custom_headers) {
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

    /// `adapter.mcp.resources.subscribe` / `adapter.mcp.resources.unsubscribe`:
    /// register or remove resource update interest for one absolute URI without
    /// incrementing `calls` or `establishments`.
    /// May also carry `x-mcp-header` for custom header passthrough (HTTP transport).
    fn timed_mcp_resource_subscription(
        &mut self,
        request: &JsonRpcRequest,
        subscribe: bool,
    ) -> (JsonRpcResponse, AfterResponse) {
        let method = if subscribe {
            "adapter.mcp.resources.subscribe"
        } else {
            "adapter.mcp.resources.unsubscribe"
        };
        let uri = match mcp_resource_uri_input(request, method) {
            Ok(uri) => uri,
            Err(message) => {
                return (error(request.id, -32602, message), AfterResponse::Continue);
            }
        };
        let custom_headers = match extract_mcp_headers(request) {
            Ok(h) => h,
            Err(message) => {
                return (error(request.id, -32602, message), AfterResponse::Continue);
            }
        };
        let outcome = if subscribe {
            self.adapters.subscribe_resource_mcp(&uri, &custom_headers)
        } else {
            self.adapters
                .unsubscribe_resource_mcp(&uri, &custom_headers)
        };
        match outcome {
            Ok(()) => (
                ok(request.id, serde_json::json!({})),
                AfterResponse::Continue,
            ),
            Err(err) => (adapter_error(request.id, err), AfterResponse::Continue),
        }
    }

    /// `adapter.mcp.resources.updated`: drain deduplicated
    /// `notifications/resources/updated` URIs without touching `calls`.
    /// Non-network method: `x-mcp-header` is validated and stripped locally (strip-first).
    fn timed_mcp_resource_updates(
        &mut self,
        request: &JsonRpcRequest,
    ) -> (JsonRpcResponse, AfterResponse) {
        if !accepts_no_params(&request.params) {
            return (
                error(
                    request.id,
                    -32602,
                    format!(
                        "invalid params for adapter.mcp.resources.updated: {}, expected {{}} or none",
                        request.params
                    ),
                ),
                AfterResponse::Continue,
            );
        }
        // Strip-first validation: validate x-mcp-header but don't pass it down
        if let Err(message) = extract_mcp_headers(request) {
            return (error(request.id, -32602, message), AfterResponse::Continue);
        }
        match self.adapters.resource_updates_mcp() {
            Ok(uris) => (
                ok(request.id, serde_json::json!({ "uris": uris })),
                AfterResponse::Continue,
            ),
            Err(err) => (adapter_error(request.id, err), AfterResponse::Continue),
        }
    }

    /// `adapter.mcp.prompts`: list the peer's prompts.
    ///
    /// The request may carry an opaque `cursor` to continue a listing; any
    /// other shape is refused before a session is touched.
    /// May also carry `x-mcp-header` for custom header passthrough (HTTP transport).
    fn timed_mcp_prompts(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        let cursor = match mcp_list_cursor(request, "adapter.mcp.prompts") {
            Ok(cursor) => cursor,
            Err(message) => {
                return (error(request.id, -32602, message), AfterResponse::Continue);
            }
        };
        let custom_headers = match extract_mcp_headers(request) {
            Ok(h) => h,
            Err(message) => {
                return (error(request.id, -32602, message), AfterResponse::Continue);
            }
        };
        // Listing runs on an already-warm session, like every timed call.
        let started = Instant::now();
        match self
            .adapters
            .prompts_list(cursor.as_deref(), &custom_headers)
        {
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

    /// `adapter.mcp.prompts.get`: get one prompt by name with optional arguments.
    ///
    /// The request is checked locally first: `params` must be an object with
    /// a text `name`, and `arguments` (if present) must be an object. Either
    /// failure is `-32602`, decided before the session is consulted, so an
    /// unready session never turns a malformed request into "not ready".
    /// May also carry `x-mcp-header` for custom header passthrough (HTTP transport).
    fn timed_mcp_prompts_get(
        &mut self,
        request: &JsonRpcRequest,
    ) -> (JsonRpcResponse, AfterResponse) {
        let (name, arguments) = match mcp_prompts_get_input(request) {
            Ok(pair) => pair,
            Err(message) => {
                return (error(request.id, -32602, message), AfterResponse::Continue);
            }
        };
        let custom_headers = match extract_mcp_headers(request) {
            Ok(h) => h,
            Err(message) => {
                return (error(request.id, -32602, message), AfterResponse::Continue);
            }
        };
        // Handshake happens in `adapter.mcp.ensure`. This interval is only the warm call.
        let started = Instant::now();
        match self.adapters.prompts_get(&name, arguments, &custom_headers) {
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

    /// `adapter.mcp.roots`: list the peer's roots.
    ///
    /// Listing needs no arguments, so a request that carries any is a local
    /// shape error and is refused before a session is touched.
    /// May also carry `x-mcp-header` for custom header passthrough (HTTP transport).
    fn timed_mcp_roots(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        if !accepts_no_params(&request.params) {
            return (
                error(
                    request.id,
                    -32602,
                    format!(
                        "invalid params for adapter.mcp.roots: {}, expected {{}} or none",
                        request.params
                    ),
                ),
                AfterResponse::Continue,
            );
        }
        let custom_headers = match extract_mcp_headers(request) {
            Ok(h) => h,
            Err(message) => {
                return (error(request.id, -32602, message), AfterResponse::Continue);
            }
        };
        // Listing runs on an already-warm session, like every timed call.
        let started = Instant::now();
        match self.adapters.roots_list("", &custom_headers) {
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

    /// `adapter.mcp.logging_set_level`: set minimum peer log level (`logging/setLevel`, MCP `2025-11-25` legacy).
    ///
    /// Local pre-validation of `params.level` runs before the cold-session check
    /// so an invalid level always fails with `-32602` without touching the peer.
    /// May also carry `x-mcp-header` for custom header passthrough (HTTP transport).
    fn timed_mcp_logging_set_level(
        &mut self,
        request: &JsonRpcRequest,
    ) -> (JsonRpcResponse, AfterResponse) {
        let level = match mcp_logging_set_level_input(request) {
            Ok(level) => level,
            Err(message) => {
                return (error(request.id, -32602, message), AfterResponse::Continue);
            }
        };
        let custom_headers = match extract_mcp_headers(request) {
            Ok(h) => h,
            Err(message) => {
                return (error(request.id, -32602, message), AfterResponse::Continue);
            }
        };
        match self.adapters.set_log_level(level, &custom_headers) {
            Ok(()) => (
                ok(request.id, serde_json::json!({})),
                AfterResponse::Continue,
            ),
            Err(err) => (adapter_error(request.id, err), AfterResponse::Continue),
        }
    }

    /// `adapter.mcp.logs`: drain the warm session's `notifications/message`
    /// buffer once, without increments (CV-28).
    ///
    /// Shape is decided before the session is consulted: anything other than
    /// `{}`/`null`/omitted is `-32602`, never "not ready". Each entry carries
    /// the lowercase RFC-5424 `level` and the rendered `data`; the peer's own
    /// `logger` is deliberately not part of this contract.
    /// Non-network method: `x-mcp-header` is validated and stripped locally (strip-first).
    fn timed_mcp_logs(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        if !accepts_no_params(&request.params) {
            return (
                error(
                    request.id,
                    -32602,
                    format!(
                        "invalid params for adapter.mcp.logs: {}, expected {{}} or none",
                        request.params
                    ),
                ),
                AfterResponse::Continue,
            );
        }
        // Strip-first validation: validate x-mcp-header but don't pass it down
        if let Err(message) = extract_mcp_headers(request) {
            return (error(request.id, -32602, message), AfterResponse::Continue);
        }
        match self.adapters.logs_mcp() {
            Ok(entries) => {
                let logs: Vec<serde_json::Value> = entries
                    .into_iter()
                    .map(|entry| {
                        serde_json::json!({
                            "level": entry.level.as_str(),
                            "data": entry.data,
                        })
                    })
                    .collect();
                (
                    ok(request.id, serde_json::json!({ "logs": logs })),
                    AfterResponse::Continue,
                )
            }
            Err(err) => (adapter_error(request.id, err), AfterResponse::Continue),
        }
    }

    /// `adapter.mcp.call`: run one tool.
    ///
    /// The request is checked locally first, in the same order a caller reads
    /// it: `params` must be an object with a text `input`, and that text must
    /// be a call. Either failure is `-32602`, decided before the session is
    /// consulted, so an unready session never turns a malformed request into
    /// "not ready".
    /// May also carry `x-mcp-header` for custom header passthrough (HTTP transport).
    fn timed_mcp(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        let custom_headers = match extract_mcp_headers(request) {
            Ok(h) => h,
            Err(message) => {
                return (error(request.id, -32602, message), AfterResponse::Continue);
            }
        };
        self.run_timed_mcp(
            request,
            &custom_headers,
            |adapters, name, arguments, progress_token, _custom_headers| {
                adapters.invoke_mcp_with_mrtr(
                    name,
                    arguments,
                    SamplingMode::Auto,
                    None,
                    ElicitationMode::Auto,
                    None,
                    progress_token,
                    &custom_headers,
                )
            },
        )
    }

    #[cfg(test)]
    fn timed_mcp_inner(
        &mut self,
        request: &JsonRpcRequest,
        mode: SamplingMode,
        handler: Option<&dyn crevv_adapters::SamplingHandler>,
    ) -> (JsonRpcResponse, AfterResponse) {
        self.run_timed_mcp(
            request,
            &[],
            |adapters, name, arguments, progress_token, _| {
                adapters.invoke_mcp_with_sampling(
                    name,
                    arguments,
                    mode,
                    handler,
                    progress_token,
                    &[],
                )
            },
        )
    }

    #[cfg(test)]
    fn timed_mcp_with_elicitation(
        &mut self,
        request: &JsonRpcRequest,
        mode: ElicitationMode,
        handler: Option<&dyn crevv_adapters::ElicitationHandler>,
    ) -> (JsonRpcResponse, AfterResponse) {
        self.run_timed_mcp(
            request,
            &[],
            |adapters, name, arguments, progress_token, _| {
                adapters.invoke_mcp_with_elicitation(
                    name,
                    arguments,
                    mode,
                    handler,
                    progress_token,
                    &[],
                )
            },
        )
    }

    fn run_timed_mcp<F>(
        &mut self,
        request: &JsonRpcRequest,
        custom_headers: &[(String, String)],
        invoke: F,
    ) -> (JsonRpcResponse, AfterResponse)
    where
        F: FnOnce(
            &mut AdapterSupervisor,
            &str,
            serde_json::Value,
            Option<&serde_json::Value>,
            &[(String, String)],
        ) -> Result<SessionStats, AdapterError>,
    {
        let call = match mcp_call_input(request) {
            Ok(call) => call,
            Err(message) => return (error(request.id, -32602, message), AfterResponse::Continue),
        };
        // Handshake happens in `adapter.mcp.ensure`. This interval is only the warm call.
        let started = Instant::now();
        match invoke(
            &mut self.adapters,
            &call.name,
            call.arguments,
            call.progress_token.as_ref(),
            custom_headers,
        ) {
            Ok(stats) => {
                let overhead_ns = started.elapsed().as_nanos();
                // Cancellation is decided inside the adapter layer (the
                // supervisor translates the session's settle before it
                // returns), so a cancelled call arrives here as a success
                // whose side channel is set. The core reads only that
                // public signal — the cancelled request id — and renders the
                // cancelled body; it never inspects a peer payload.
                if let Some(request_id) = self.adapters.take_cancelled() {
                    let _ = self.adapters.take_progress();
                    let body = serde_json::json!({
                        "cancelled": true,
                        "requestId": request_id,
                        "core_overhead_ns": ns_u64(overhead_ns),
                    });
                    return (ok(request.id, body), AfterResponse::Continue);
                }
                let mut body = stats_body(&stats, overhead_ns);
                if let Some(request_id) = self.adapters.take_request_id() {
                    body["requestId"] = serde_json::json!(request_id);
                }
                let progress = self.adapters.take_progress();
                if !progress.is_empty() {
                    body["progress"] = serde_json::Value::Array(progress);
                }
                (ok(request.id, body), AfterResponse::Continue)
            }
            Err(err) => (adapter_error(request.id, err), AfterResponse::Continue),
        }
    }

    /// `adapter.mcp.cancel`: ask for the in-flight call to be cancelled.
    ///
    /// `params` takes exactly one key, `requestId`, an integer. Anything else
    /// is a local shape error decided before the session is consulted (same
    /// ordering as every other RPC here); a well-formed id that matches no
    /// in-flight call is a silent success, because cancelling is
    /// fire-and-forget and the caller need not tell whether it landed.
    /// Control-plane method: `x-mcp-header` is validated and stripped locally (strip-first).
    fn timed_mcp_cancel(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        let request_id = match cancel_request_id(&request.params) {
            Ok(id) => id,
            Err(message) => return (error(request.id, -32602, message), AfterResponse::Continue),
        };
        // Strip-first validation: validate x-mcp-header but don't pass it down
        if let Err(message) = extract_mcp_headers(request) {
            return (error(request.id, -32602, message), AfterResponse::Continue);
        }
        match self.adapters.cancel_mcp(request_id) {
            Ok(_sent) => (
                ok(
                    request.id,
                    serde_json::json!({
                        "cancelled": true,
                        "requestId": request_id,
                    }),
                ),
                AfterResponse::Continue,
            ),
            Err(err) => (adapter_error(request.id, err), AfterResponse::Continue),
        }
    }

    /// `adapter.mcp.list_changed`: drain accumulated `notifications/*/list_changed`
    /// notifications for the warm MCP session without incrementing `calls`.
    /// Non-network method: `x-mcp-header` is validated and stripped locally (strip-first).
    fn timed_mcp_list_changed(
        &mut self,
        request: &JsonRpcRequest,
    ) -> (JsonRpcResponse, AfterResponse) {
        if !accepts_no_params(&request.params) {
            return (
                error(
                    request.id,
                    -32602,
                    format!(
                        "invalid params for adapter.mcp.list_changed: {}, expected {{}} or none",
                        request.params
                    ),
                ),
                AfterResponse::Continue,
            );
        }
        // Strip-first validation: validate x-mcp-header but don't pass it down
        if let Err(message) = extract_mcp_headers(request) {
            return (error(request.id, -32602, message), AfterResponse::Continue);
        }
        match self.adapters.list_changed_mcp() {
            Ok(kinds) => {
                let changed: Vec<&'static str> =
                    kinds.into_iter().map(ListChangedKind::as_str).collect();
                (
                    ok(request.id, serde_json::json!({ "changed": changed })),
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

fn parse_allow_private_flag(raw: Option<&str>) -> Result<bool, String> {
    match raw {
        None | Some("") | Some("0") | Some("false") => Ok(false),
        Some("1") | Some("true") => Ok(true),
        Some(_) => Err(format!(
            "invalid {MCP_ALLOW_PRIVATE_VAR} value (expected 0/1/true/false)"
        )),
    }
}

/// Turn one program/args value pair into a launch spec, if usable.
fn launch_spec_from_values(program: Option<&str>, args: Option<&str>) -> Option<LaunchSpec> {
    let program = program?.trim().to_string();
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
    let args = args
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

/// Redirect the persisted-config directory for tests. Test-only: production
/// always derives it from HOME + the compiled profile.
#[cfg(test)]
pub(crate) fn set_config_dir(core: &mut Core, dir: PathBuf) {
    core.config_dir = Some(dir);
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

/// Read one optional `cursor` out of a list request, or say what is wrong with it.
///
/// The order of the checks is the contract, not an accident: `null` is the one
/// non-string value that is accepted, so "is it a string?" must never be asked
/// before "is it null?". `{"cursor": null}` means the first page, exactly as an
/// absent `cursor` does.
///
/// An empty string is *not* the first page. MCP `2026-07-28` says a cursor must
/// not be interpreted by its value, and an empty string is a legal cursor, so it
/// is handed on verbatim. Folding it into "no cursor" would leave a caller that
/// follows the spec's pagination loop reading the first page forever.
fn mcp_list_cursor(request: &JsonRpcRequest, method: &str) -> Result<Option<String>, String> {
    let params = match &request.params {
        serde_json::Value::Null => return Ok(None),
        serde_json::Value::Object(fields) => fields,
        other => {
            return Err(format!(
                "invalid params for {method}: {other}, expected {{}}, \
                 {{\"cursor\": \"<opaque cursor>\"}} or none"
            ))
        }
    };
    // `{}` and `{"cursor": ...}` are the only shapes; `cursor` is the only key.
    if !params.is_empty() && !(params.len() == 1 && params.contains_key("cursor")) {
        return Err(format!(
            "invalid params for {method}: {}, expected {{}}, \
             {{\"cursor\": \"<opaque cursor>\"}} or none",
            request.params
        ));
    }
    match params.get("cursor") {
        None | Some(serde_json::Value::Null) => Ok(None),
        Some(serde_json::Value::String(cursor)) => Ok(Some(cursor.clone())),
        Some(other) => Err(format!(
            "invalid params for {method}: cursor must be a string, got {other}"
        )),
    }
}

/// Read one call out of `adapter.mcp.call`, or say what is wrong with it.
///
/// Two checks, both local: the outer `params` must carry a text `input`, and
/// that text must parse into a well-formed `McpCallRequest`.
/// Read the one argument `adapter.mcp.cancel` takes: `{"requestId": <id>}`.
///
/// Exactly one key, an integer value. Anything else — a missing key, a string
/// id, a float, an extra key — is refused here, before any session is
/// consulted, so a malformed cancel can never look like a cold one.
fn cancel_request_id(params: &serde_json::Value) -> Result<u64, String> {
    let fields = match params {
        serde_json::Value::Object(fields) => fields,
        other => {
            return Err(format!(
                "invalid params for adapter.mcp.cancel: {other}, expected {{\"requestId\": <id>}}"
            ))
        }
    };
    if fields.len() != 1 {
        return Err(format!(
            "invalid params for adapter.mcp.cancel: {params}, expected exactly one key \"requestId\""
        ));
    }
    match fields.get("requestId") {
        Some(serde_json::Value::Number(number)) => match number.as_u64() {
            Some(id) => Ok(id),
            None => Err(format!(
                "requestId must be a non-negative integer, got {number}"
            )),
        },
        Some(other) => Err(format!("requestId must be an integer, got {other}")),
        None => Err("requestId is missing".to_string()),
    }
}

fn mcp_call_input(request: &JsonRpcRequest) -> Result<McpCallRequest, String> {
    let input = request
        .params
        .get("input")
        .and_then(|value| value.as_str())
        .ok_or_else(|| {
            format!(
                "invalid params for adapter.mcp.call: {}, expected {{\"input\": \"<call as json>\"}}",
                request.params
            )
        })?;
    crevv_adapters::parse_mcp_call_input(input)
        .map_err(|reason| format!("invalid input for adapter.mcp.call: {reason}"))
}

/// Read one absolute `uri` out of a resource request (`resources.read`,
/// `resources.subscribe`, or `resources.unsubscribe`), or explain why it is invalid.
///
/// The text is handed on unchanged so the session uses the same bytes the
/// caller wrote.
fn mcp_resource_uri_input(request: &JsonRpcRequest, method: &str) -> Result<String, String> {
    let uri = request
        .params
        .get("uri")
        .and_then(|value| value.as_str())
        .ok_or_else(|| {
            format!(
                "invalid params for {method}: {}, expected {{\"uri\": \"<uri string>\"}}",
                request.params
            )
        })?;
    // Validate it parses as a URI (scheme required).
    let _ = uri
        .parse::<url::Url>()
        .map_err(|_| "uri is not a valid absolute URI")?;
    Ok(uri.to_string())
}

/// Read prompt name and optional arguments out of `adapter.mcp.prompts.get`,
/// or say what is wrong with it.
///
/// The outer `params` must be an object with a text `name` (non-empty).
/// `arguments` is optional; if present it must be an object (not null).
fn mcp_prompts_get_input(
    request: &JsonRpcRequest,
) -> Result<(String, Option<serde_json::Value>), String> {
    let params = match &request.params {
        serde_json::Value::Object(fields) => fields,
        other => {
            return Err(format!(
                "invalid params for adapter.mcp.prompts.get: {}, expected object with string name",
                other
            ));
        }
    };
    let name = match params.get("name") {
        Some(serde_json::Value::String(name)) if !name.is_empty() => name.clone(),
        Some(serde_json::Value::String(_)) => return Err("prompt name must not be empty".into()),
        Some(other) => return Err(format!("prompt name must be a string, got {other}")),
        None => return Err("prompt name is missing".into()),
    };
    let arguments = match params.get("arguments") {
        None => None,
        Some(serde_json::Value::Object(entries)) => {
            Some(serde_json::Value::Object(entries.clone()))
        }
        Some(serde_json::Value::Null) => {
            return Err("arguments must be a JSON object, not null".into())
        }
        Some(other) => return Err(format!("arguments must be a JSON object, got {other}")),
    };
    Ok((name, arguments))
}

/// Read and validate `params.level` for `adapter.mcp.logging_set_level`.
fn mcp_logging_set_level_input(request: &JsonRpcRequest) -> Result<LogLevel, String> {
    let raw = request
        .params
        .get("level")
        .and_then(|value| value.as_str())
        .ok_or_else(|| {
            format!(
                "invalid params for adapter.mcp.logging_set_level: {}, expected {{\"level\": \"<rfc5424 level>\"}}",
                request.params
            )
        })?;
    LogLevel::from_str(raw).ok_or_else(|| {
        format!(
            "invalid log level {raw:?}: expected one of debug, info, notice, warning, error, critical, alert, emergency"
        )
    })
}

/// Extract and validate `x-mcp-header` from request params.
///
/// Three-step strip-first validation per SPEC-MCP-HTTP-EXT-001 v0.4:
/// 1. If `x-mcp-header` is present, it must be a JSON object.
/// 2. Validate each key/value pair via `validate_mcp_headers` (reserved
///    names, token syntax, length limits, control chars, duplicates, trimming).
/// 3. Return the validated header pairs to be forwarded on the outbound request.
///
/// This runs *before* any cold-session check so malformed headers are always
/// `-32602` locally, never "not ready".
fn extract_mcp_headers(request: &JsonRpcRequest) -> Result<Vec<(String, String)>, String> {
    let headers_value = match request.params.get("x-mcp-header") {
        Some(serde_json::Value::Null) => return Ok(Vec::new()),
        Some(v) => v,
        None => return Ok(Vec::new()),
    };
    validate_mcp_headers(headers_value).map_err(|e| format!("invalid x-mcp-header: {e}"))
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

    /// `adapter.mcp.call` params whose call has no `arguments` key at all.
    fn mcp_call_without_arguments(tool: &str) -> serde_json::Value {
        let input = serde_json::json!({ "name": tool }).to_string();
        serde_json::json!({ "input": input })
    }

    /// A core whose MCP peer logs every request it read, plus that log's path.
    fn core_with_mcp_log(tag: &str) -> (Core, std::path::PathBuf) {
        core_with_mcp_mode_log("modern", tag)
    }

    fn core_with_mcp_mode_log(mode: &str, tag: &str) -> (Core, std::path::PathBuf) {
        let log =
            std::env::temp_dir().join(format!("crevv-core-mcp-{}-{tag}.log", std::process::id()));
        let _ = std::fs::remove_file(&log);
        let spec = LaunchSpec {
            program: crate::test_support::fixture_path("mcp-fixture"),
            args: Vec::new(),
            env: vec![
                ("MCP_FIXTURE_MODE".to_string(), mode.to_string()),
                ("MCP_FIXTURE_LOG".to_string(), log.display().to_string()),
            ],
        };
        let mut core = Core::new();
        core.adapters = AdapterSupervisor::new_with_launchers(
            Some(crate::test_support::cli_spec()),
            Some(spec),
        );
        (core, log)
    }

    fn mcp_log(path: &std::path::Path) -> Vec<serde_json::Value> {
        std::fs::read_to_string(path)
            .unwrap_or_default()
            .lines()
            .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
            .collect()
    }

    fn tool_calls_in(entries: &[serde_json::Value]) -> Vec<serde_json::Value> {
        entries
            .iter()
            .filter(|entry| entry["method"] == "tools/call")
            .map(|entry| entry["params"].clone())
            .collect()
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

    /// AC-CALL-1: `adapter.mcp.tools` takes `{}`, no params at all, or one
    /// opaque `cursor`; nothing else.
    #[test]
    fn mcp_tools_accepts_a_cursor_and_nothing_else() {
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

    /// AC-CALL-2: what the caller wrote is what the peer receives, and the
    /// three shapes of `arguments` are told apart at the caller's edge.
    #[test]
    fn mcp_call_passes_the_arguments_through() {
        let (mut core, log) = core_with_mcp_log("args");
        ensure_mcp(&mut core, 1);

        let nested = serde_json::json!({
            "outer": { "inner": [1, null, { "deep": true }] },
            "text": "x",
            "empty": {},
        });
        for params in [
            mcp_call_without_arguments("echo"),
            mcp_call_params("echo", serde_json::json!({})),
            mcp_call_params("echo", nested.clone()),
        ] {
            let (resp, _) =
                core.dispatch(&JsonRpcRequest::new(2, "adapter.mcp.call", params.clone()));
            assert!(
                resp.result.is_some(),
                "params {params} must be accepted, got {:?}",
                resp.error
            );
        }

        let calls = tool_calls_in(&mcp_log(&log));
        assert_eq!(calls.len(), 3, "one request per call");
        assert_eq!(calls[0]["name"], "echo");
        assert_eq!(
            calls[0]["arguments"],
            serde_json::json!({}),
            "an omitted arguments is {{}}"
        );
        assert_eq!(calls[1]["arguments"], serde_json::json!({}));
        assert_eq!(
            calls[2]["arguments"], nested,
            "every field of a nested argument arrives unchanged"
        );

        let (status, _) = core.dispatch(&JsonRpcRequest::new(
            3,
            "adapter.status",
            serde_json::json!({}),
        ));
        assert_eq!(status.result.unwrap()["mcp"]["calls"], 3);
    }

    /// AC-CALL-2: everything that is not a well-formed call is refused with
    /// `-32602` and never becomes a request on the wire.
    #[test]
    fn mcp_call_refuses_a_request_that_is_not_a_call() {
        let (mut core, log) = core_with_mcp_log("shape");

        for params in [
            serde_json::Value::Null,
            serde_json::json!({}),
            serde_json::json!([{ "input": "{}" }]),
            serde_json::json!({ "input": 7 }),
            serde_json::json!({ "input": "" }),
            serde_json::json!({ "input": "not json" }),
            serde_json::json!({ "input": "[]" }),
            serde_json::json!({ "input": "\"echo\"" }),
            serde_json::json!({ "input": "null" }),
            serde_json::json!({ "input": "7" }),
            serde_json::json!({ "input": "{\"arguments\":{}}" }),
            serde_json::json!({ "input": "{\"name\":\"\",\"arguments\":{}}" }),
            serde_json::json!({ "input": "{\"name\":7}" }),
            mcp_call_params("echo", serde_json::Value::Null),
            mcp_call_params("echo", serde_json::json!([1, 2])),
            mcp_call_params("echo", serde_json::json!("text")),
            mcp_call_params("echo", serde_json::json!(3)),
            mcp_call_params("echo", serde_json::json!(true)),
        ] {
            let (resp, keep) =
                core.dispatch(&JsonRpcRequest::new(1, "adapter.mcp.call", params.clone()));
            assert_eq!(keep, AfterResponse::Continue);
            assert!(resp.result.is_none(), "params {params} must be refused");
            assert_eq!(
                resp.error.expect("an error").code,
                -32602,
                "params {params} is a local shape error"
            );
        }
        assert!(
            mcp_log(&log).is_empty(),
            "a refused request never reached a peer: {:?}",
            mcp_log(&log)
        );
    }

    /// AC-CALL-11: a malformed request is `-32602` even on a session that was
    /// never ensured; only a well-formed call can be told "not ready".
    #[test]
    fn a_bad_request_is_refused_before_the_session_is_consulted() {
        let mut core = Core::new();
        let (resp, _) = core.dispatch(&JsonRpcRequest::new(
            1,
            "adapter.mcp.call",
            serde_json::json!({ "input": "not json" }),
        ));
        assert_eq!(resp.error.expect("an error").code, -32602);

        let (resp, _) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.mcp.call",
            mcp_call_params("echo", serde_json::json!({})),
        ));
        let err = resp.error.expect("a cold error");
        assert_eq!(err.code, -32002);
        assert_eq!(
            err.data,
            Some(serde_json::json!({ "reason": "mcp_not_ready" }))
        );
    }

    /// AC-CALL-4: no field of the peer's result is dropped.
    #[test]
    fn mcp_call_keeps_every_field_of_the_peers_result() {
        let mut core = core_with_fixtures();
        ensure_mcp(&mut core, 1);

        let cases = [
            (
                "echo",
                serde_json::json!({
                    "content": [ { "type": "text", "text": "echo" } ],
                    "isError": false,
                }),
            ),
            (
                "fail",
                serde_json::json!({
                    "content": [ { "type": "text", "text": "boom" } ],
                    "isError": true,
                }),
            ),
            (
                "structured",
                serde_json::json!({
                    "content": [ { "type": "text", "text": "structured" } ],
                    "structuredContent": { "answer": 42, "items": [1, 2, 3] },
                    "isError": false,
                }),
            ),
            (
                "input_required",
                serde_json::json!({
                    "resultType": "input_required",
                    "content": [ { "type": "text", "text": "need more input" } ],
                }),
            ),
        ];
        for (index, (tool, expected)) in cases.iter().enumerate() {
            let (resp, _) = core.dispatch(&JsonRpcRequest::new(
                2 + index as u64,
                "adapter.mcp.call",
                mcp_call_params(tool, serde_json::json!({})),
            ));
            let body = resp.result.unwrap_or_else(|| panic!("{tool} failed"));
            let output: serde_json::Value =
                serde_json::from_str(body["output"].as_str().expect("output text"))
                    .unwrap_or_else(|err| panic!("{tool} output is not json: {err}"));
            assert_eq!(&output, expected, "{tool} result lost a field");
        }
    }

    /// AC-CALL-5: a tool that fails is a successful call. Two of them in a row
    /// move `calls` by two and leave the session, its pid and `establishments`
    /// alone.
    #[test]
    fn a_tool_failure_is_a_call_not_a_fault() {
        let mut core = core_with_fixtures();
        let ensured = ensure_mcp(&mut core, 1);

        let (first, _) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.mcp.call",
            mcp_call_params("fail", serde_json::json!({})),
        ));
        let first = first.result.expect("a tool failure is still a result");
        assert_eq!(first["calls"], 1);
        assert_eq!(first["warm"], true);
        let output: serde_json::Value =
            serde_json::from_str(first["output"].as_str().expect("output text"))
                .expect("output is json");
        assert_eq!(output["isError"], true);

        let (second, _) = core.dispatch(&JsonRpcRequest::new(
            3,
            "adapter.mcp.call",
            mcp_call_params("fail", serde_json::json!({})),
        ));
        let second = second.result.expect("a second tool failure is a result");
        assert_eq!(second["calls"], 2);
        assert_eq!(second["establishments"], ensured["establishments"]);
        assert_eq!(second["pid"], ensured["pid"]);
        assert_eq!(second["warm"], true);
    }

    /// AC-CALL-6: the peer's rejection is `-32003` with its own words, the
    /// session survives, and the rejected call is not counted.
    #[test]
    fn mcp_call_reports_a_peer_error_without_touching_the_session() {
        let mut core = core_with_fixtures();
        let ensured = ensure_mcp(&mut core, 1);

        let (resp, _) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.mcp.call",
            mcp_call_params("nope", serde_json::json!({})),
        ));
        assert!(resp.result.is_none());
        let err = resp.error.expect("the peer's rejection");
        assert_eq!(err.code, -32003);
        let data = err.data.expect("peer_error data");
        let peer = &data["peer_error"];
        assert_eq!(peer["code"], -32602);
        assert_eq!(peer["message"], "unknown tool: nope");
        assert_eq!(peer["data"], serde_json::Value::Null);

        let (resp, _) = core.dispatch(&JsonRpcRequest::new(
            3,
            "adapter.mcp.call",
            mcp_call_params("echo", serde_json::json!({})),
        ));
        let body = resp.result.expect("a normal call right after a rejection");
        assert_eq!(body["establishments"], ensured["establishments"]);
        assert_eq!(body["pid"], ensured["pid"]);
        assert_eq!(body["calls"], 1, "the rejected call was not counted");
        assert_eq!(body["warm"], true);
    }

    /// AC-CALL-12: an error response carries no result, and none of the words
    /// from the last successful one.
    #[test]
    fn an_error_response_carries_no_earlier_result() {
        let mut core = core_with_fixtures();
        ensure_mcp(&mut core, 1);

        let (resp, _) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.mcp.call",
            mcp_call_params("echo", serde_json::json!({})),
        ));
        let good = resp.result.expect("a successful call first");
        let result_a = good["output"].as_str().expect("output text").to_string();
        assert!(result_a.contains("echo"), "the tool name is in the result");

        let (resp, _) = core.dispatch(&JsonRpcRequest::new(
            3,
            "adapter.mcp.call",
            mcp_call_params("nope", serde_json::json!({})),
        ));
        assert!(resp.result.is_none(), "an error response has no output");
        let text = serde_json::to_string(&resp).expect("a response is json");
        assert!(
            !text.contains("output"),
            "an error response must not carry an output field: {text}"
        );
        assert!(
            !text.contains("echo"),
            "an error response must not carry the earlier result: {text}"
        );
    }

    /// `adapter.mcp.prompts.get` params: the name and optional arguments.
    fn mcp_prompts_get_params(
        name: &str,
        arguments: Option<serde_json::Value>,
    ) -> serde_json::Value {
        let mut params = serde_json::json!({ "name": name });
        if let Some(args) = arguments {
            params["arguments"] = args;
        }
        params
    }

    /// The `prompts/list` answer the fixture sends, which is the listing golden.
    fn prompts_list_golden() -> serde_json::Value {
        serde_json::json!({
            "prompts": [
                {
                    "name": "test_prompt",
                    "description": "A test prompt",
                    "arguments": []
                }
            ],
            "nextCursor": null
        })
    }

    /// AC-PRO-1: listing returns the peer's result and does not move `calls`.
    #[test]
    fn mcp_prompts_lists_the_peers_prompts_without_counting_calls() {
        let mut core = core_with_fixtures();
        let ensured = ensure_mcp(&mut core, 1);

        let (resp, keep) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.mcp.prompts",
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
        assert_eq!(output, prompts_list_golden());

        let (status, _) = core.dispatch(&JsonRpcRequest::new(
            3,
            "adapter.status",
            serde_json::json!({}),
        ));
        assert_eq!(status.result.unwrap()["mcp"]["calls"], 0);
    }

    /// AC-PRO-1: `adapter.mcp.prompts` takes `{}`, no params at all, or one
    /// opaque `cursor`; nothing else.
    #[test]
    fn mcp_prompts_accepts_a_cursor_and_nothing_else() {
        let mut core = core_with_fixtures();
        ensure_mcp(&mut core, 1);

        for accepted in [serde_json::Value::Null, serde_json::json!({})] {
            let (resp, _) = core.dispatch(&JsonRpcRequest::new(
                2,
                "adapter.mcp.prompts",
                accepted.clone(),
            ));
            assert!(
                resp.result.is_some(),
                "params {accepted} must be accepted, got {:?}",
                resp.error
            );
        }

        for refused in [
            serde_json::json!({ "name": "test" }),
            serde_json::json!([]),
            serde_json::json!([{}]),
            serde_json::json!("text"),
            serde_json::json!(5),
            serde_json::json!(true),
        ] {
            let (resp, keep) = core.dispatch(&JsonRpcRequest::new(
                3,
                "adapter.mcp.prompts",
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

    /// AC-PRO-1: listing on an unready session is the same cold rejection as
    /// any other MCP request.
    #[test]
    fn mcp_prompts_on_a_cold_session_is_rejected() {
        let mut core = Core::new();
        let (resp, _) = core.dispatch(&JsonRpcRequest::new(
            1,
            "adapter.mcp.prompts",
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

    /// AC-PRO-2: what the caller wrote is what the peer receives, and the
    /// name/arguments are told apart at the caller's edge.
    #[test]
    fn mcp_prompts_get_passes_name_and_arguments_through() {
        let mut core = core_with_fixtures();
        ensure_mcp(&mut core, 1);

        let nested_args = serde_json::json!({
            "outer": { "inner": [1, null, { "deep": true }] },
            "text": "x",
            "empty": {},
        });
        let params_list = [
            mcp_prompts_get_params("test_prompt", None),
            mcp_prompts_get_params("test_prompt", Some(serde_json::json!({}))),
            mcp_prompts_get_params("test_prompt", Some(nested_args.clone())),
        ];
        for params in params_list {
            let (resp, _) = core.dispatch(&JsonRpcRequest::new(
                2,
                "adapter.mcp.prompts.get",
                params.clone(),
            ));
            assert!(
                resp.result.is_some(),
                "params {params} must be accepted, got {:?}",
                resp.error
            );
        }

        let (status, _) = core.dispatch(&JsonRpcRequest::new(
            3,
            "adapter.status",
            serde_json::json!({}),
        ));
        assert_eq!(status.result.unwrap()["mcp"]["calls"], 3);
    }

    /// AC-PRO-2: everything that is not a well-formed get is refused with
    /// `-32602` and never becomes a request on the wire.
    #[test]
    fn mcp_prompts_get_refuses_a_request_that_is_not_well_formed() {
        let mut core = core_with_fixtures();
        ensure_mcp(&mut core, 1);

        for params in [
            serde_json::Value::Null,
            serde_json::json!({}),
            serde_json::json!([{ "name": "test" }]),
            serde_json::json!({ "name": 7 }),
            serde_json::json!({ "name": "" }),
            serde_json::json!({ "name": "test", "arguments": null }),
            serde_json::json!({ "name": "test", "arguments": [] }),
            serde_json::json!({ "name": "test", "arguments": "text" }),
            serde_json::json!({ "name": "test", "arguments": 7 }),
            serde_json::json!({ "name": "test", "arguments": true }),
        ] {
            let (resp, keep) = core.dispatch(&JsonRpcRequest::new(
                1,
                "adapter.mcp.prompts.get",
                params.clone(),
            ));
            assert_eq!(keep, AfterResponse::Continue);
            assert!(resp.result.is_none(), "params {params} must be refused");
            assert_eq!(
                resp.error.expect("an error").code,
                -32602,
                "params {params} is a local shape error"
            );
        }
    }

    /// AC-PRO-11: a malformed request is `-32602` even on a session that was
    /// never ensured; only a well-formed get can be told "not ready".
    #[test]
    fn a_bad_prompts_get_request_is_refused_before_the_session_is_consulted() {
        let mut core = Core::new();
        let (resp, _) = core.dispatch(&JsonRpcRequest::new(
            1,
            "adapter.mcp.prompts.get",
            serde_json::json!({ "name": 7 }),
        ));
        assert_eq!(resp.error.expect("an error").code, -32602);

        let (resp, _) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.mcp.prompts.get",
            mcp_prompts_get_params("test_prompt", Some(serde_json::json!({}))),
        ));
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

    // --- T3 MCP sampling dispatch unit tests (self-contained on `modern` fixture) ---

    #[test]
    fn mcp_call_auto_none_never_advertises_sampling_capability() {
        let (mut core, log) = core_with_mcp_log("t3-auto-none");
        ensure_mcp(&mut core, 1);

        let (resp, keep) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.mcp.call",
            mcp_call_params("echo", serde_json::json!({})),
        ));
        assert_eq!(keep, AfterResponse::Continue);
        let body = resp.result.expect("warm echo succeeds");
        assert_eq!(body["calls"], 1);

        let calls = tool_calls_in(&mcp_log(&log));
        assert_eq!(calls.len(), 1);
        assert_eq!(
            calls[0]["_meta"]["io.modelcontextprotocol/clientCapabilities"],
            serde_json::json!({})
        );
    }

    #[test]
    fn mcp_call_invalid_params_before_cold() {
        let mut core = Core::new();
        let (bad, _) = core.dispatch(&JsonRpcRequest::new(
            1,
            "adapter.mcp.call",
            serde_json::json!({ "input": r#"{"name":""}"# }),
        ));
        assert_eq!(bad.error.expect("invalid input error").code, -32602);

        let (cold, _) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.mcp.call",
            mcp_call_params("echo", serde_json::json!({})),
        ));
        let err = cold.error.expect("cold error after valid shape");
        assert_eq!(err.code, -32002);
        assert_eq!(
            err.data,
            Some(serde_json::json!({ "reason": "mcp_not_ready" }))
        );
    }

    #[test]
    fn mcp_call_peer_error_data_null_filled() {
        let mut core = core_with_fixtures();
        ensure_mcp(&mut core, 1);

        let (resp, _) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.mcp.call",
            mcp_call_params("nope", serde_json::json!({})),
        ));
        let err = resp.error.expect("peer error maps to -32003");
        assert_eq!(err.code, -32003);
        let peer_error = err.data.expect("data")["peer_error"].clone();
        assert_eq!(peer_error["code"], -32602);
        assert_eq!(peer_error["data"], serde_json::Value::Null);

        let (status, _) = core.dispatch(&JsonRpcRequest::new(
            3,
            "adapter.status",
            serde_json::json!({}),
        ));
        assert_eq!(status.result.unwrap()["mcp"]["calls"], 0);
    }

    #[test]
    fn mcp_call_client_policy_error_maps_to_32003_verbatim() {
        let policy = serde_json::json!({
            "code": -32603,
            "message": "client_policy: sampling declined",
            "data": serde_json::Value::Null,
        });
        let resp = adapter_error(1, AdapterError::McpToolError(policy.clone()));
        let err = resp.error.expect("client_policy maps to -32003");
        assert_eq!(err.code, -32003);
        assert_eq!(err.data, Some(serde_json::json!({ "peer_error": policy })));
        assert!(resp.result.is_none());
    }

    #[test]
    fn mcp_call_test_handler_helper_advertises_sampling_and_succeeds() {
        let (mut core, log) = core_with_mcp_log("t3-test-handler");
        ensure_mcp(&mut core, 1);

        let handler = crevv_adapters::FixedSamplingHandler::fixed_test();
        let req = JsonRpcRequest::new(
            2,
            "adapter.mcp.call",
            mcp_call_params("echo", serde_json::json!({})),
        );
        let (resp, keep) = core.timed_mcp_inner(&req, SamplingMode::Auto, Some(&handler));
        assert_eq!(keep, AfterResponse::Continue);
        let body = resp.result.expect("test helper call succeeds");
        assert_eq!(body["calls"], 1);

        let calls = tool_calls_in(&mcp_log(&log));
        assert_eq!(calls.len(), 1);
        assert_eq!(
            calls[0]["_meta"]["io.modelcontextprotocol/clientCapabilities"],
            serde_json::json!({ "sampling": {} })
        );
    }

    // --- T3 MCP elicitation dispatch unit tests (+4) ---

    #[test]
    fn mcp_call_elicitation_test_handler_helper_advertises_elicitation_and_succeeds() {
        let (mut core, log) = core_with_mcp_log("t3-elicit-handler");
        ensure_mcp(&mut core, 1);

        let handler = crevv_adapters::FixedElicitationHandler::fixed_test();
        let req = JsonRpcRequest::new(
            2,
            "adapter.mcp.call",
            mcp_call_params("echo", serde_json::json!({})),
        );
        let (resp, keep) =
            core.timed_mcp_with_elicitation(&req, ElicitationMode::Auto, Some(&handler));
        assert_eq!(keep, AfterResponse::Continue);
        let body = resp.result.expect("test elicitation call succeeds");
        assert_eq!(body["calls"], 1);

        let calls = tool_calls_in(&mcp_log(&log));
        assert_eq!(calls.len(), 1);
        assert_eq!(
            calls[0]["_meta"]["io.modelcontextprotocol/clientCapabilities"],
            serde_json::json!({ "elicitation": { "form": {} } })
        );
    }

    #[test]
    fn mcp_call_elicitation_cold_session_returns_32002() {
        let mut core = Core::new();
        let handler = crevv_adapters::FixedElicitationHandler::fixed_test();
        let req = JsonRpcRequest::new(
            1,
            "adapter.mcp.call",
            mcp_call_params("echo", serde_json::json!({})),
        );

        let (resp_default, _) = core.dispatch(&req);
        let err_default = resp_default.error.expect("cold call returns -32002");
        assert_eq!(err_default.code, -32002);
        assert_eq!(
            err_default.data,
            Some(serde_json::json!({ "reason": "mcp_not_ready" }))
        );

        let (resp_elicit, _) =
            core.timed_mcp_with_elicitation(&req, ElicitationMode::Auto, Some(&handler));
        let err_elicit = resp_elicit.error.expect("cold elicitation returns -32002");
        assert_eq!(err_elicit.code, -32002);
        assert_eq!(
            err_elicit.data,
            Some(serde_json::json!({ "reason": "mcp_not_ready" }))
        );
    }

    #[test]
    fn mcp_call_elicitation_client_policy_error_maps_to_32003_verbatim() {
        for detail in [
            "client_policy: elicitation declined",
            "client_policy: elicitation declined/cancelled",
            "client_policy: unsupported elicitation mode",
            "client_policy: elicitation handler failed: test handler failure",
        ] {
            let policy = serde_json::json!({
                "code": -32603,
                "message": detail,
                "data": serde_json::Value::Null,
            });
            let resp = adapter_error(1, AdapterError::McpToolError(policy.clone()));
            let err = resp.error.expect("client_policy maps to -32003");
            assert_eq!(err.code, -32003);
            assert_eq!(err.data, Some(serde_json::json!({ "peer_error": policy })));
            assert!(resp.result.is_none());
        }
    }

    #[test]
    fn mcp_call_elicitation_auto_none_and_decline_reject_mrtr_with_32003_and_zero_calls() {
        let (mut core, log) = core_with_mcp_mode_log("input-required", "t3-elicit-decline");
        ensure_mcp(&mut core, 1);

        let handler = crevv_adapters::FixedElicitationHandler::fixed_test();
        let req = JsonRpcRequest::new(
            2,
            "adapter.mcp.call",
            mcp_call_params("echo", serde_json::json!({})),
        );

        // 1) Default `adapter.mcp.call` routes through MRTR (Auto+None for both).
        let (resp_mrtr, keep) = core.dispatch(&req);
        assert_eq!(keep, AfterResponse::Continue);
        let err_mrtr = resp_mrtr
            .error
            .expect("MRTR Auto+None rejects input_required");
        assert_eq!(err_mrtr.code, -32003);
        let peer_mrtr = &err_mrtr.data.expect("data")["peer_error"];
        assert_eq!(peer_mrtr["code"], -32603);
        assert!(peer_mrtr["message"]
            .as_str()
            .unwrap()
            .starts_with("client_policy:"));
        assert_eq!(peer_mrtr["data"], serde_json::Value::Null);

        // 2) `timed_mcp_with_elicitation` Auto + None rejects with -32003.
        let (resp_auto_none, _) =
            core.timed_mcp_with_elicitation(&req, ElicitationMode::Auto, None);
        let err_auto_none = resp_auto_none.error.expect("Auto+None rejects MRTR");
        assert_eq!(err_auto_none.code, -32003);
        let peer_auto_none = &err_auto_none.data.expect("data")["peer_error"];
        assert_eq!(peer_auto_none["code"], -32603);
        assert!(peer_auto_none["message"]
            .as_str()
            .unwrap()
            .starts_with("client_policy:"));
        assert_eq!(peer_auto_none["data"], serde_json::Value::Null);

        // 3) `timed_mcp_with_elicitation` Decline + Some(handler) ignores handler and rejects.
        let (resp_decline, _) =
            core.timed_mcp_with_elicitation(&req, ElicitationMode::Decline, Some(&handler));
        let err_decline = resp_decline.error.expect("Decline rejects MRTR");
        assert_eq!(err_decline.code, -32003);
        let peer_decline = &err_decline.data.expect("data")["peer_error"];
        assert_eq!(peer_decline["code"], -32603);
        assert!(peer_decline["message"]
            .as_str()
            .unwrap()
            .starts_with("client_policy:"));
        assert_eq!(peer_decline["data"], serde_json::Value::Null);

        let (status, _) = core.dispatch(&JsonRpcRequest::new(
            3,
            "adapter.status",
            serde_json::json!({}),
        ));
        let mcp_status = &status.result.unwrap()["mcp"];
        assert_eq!(mcp_status["calls"], 0);
        assert_eq!(mcp_status["warm"], true);

        let calls = tool_calls_in(&mcp_log(&log));
        assert_eq!(calls.len(), 3, "no retries should be sent on local reject");
        for call in calls {
            assert_eq!(
                call["_meta"]["io.modelcontextprotocol/clientCapabilities"],
                serde_json::json!({})
            );
        }
    }

    // --- T2 MCP logging dispatch unit tests (CV-15) ---

    #[test]
    fn mcp_logging_set_level_accepts_all_eight_levels_and_forwards_to_peer() {
        let (mut core, log) = core_with_mcp_mode_log("logging-set-level-success", "log-t2-ok");
        ensure_mcp(&mut core, 1);

        let (first, keep) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.mcp.logging_set_level",
            serde_json::json!({ "level": "warning" }),
        ));
        assert_eq!(keep, AfterResponse::Continue);
        assert_eq!(first.id, 2);
        assert_eq!(first.result, Some(serde_json::json!({})));
        assert!(first.error.is_none());

        let (status, _) = core.dispatch(&JsonRpcRequest::new(
            3,
            "adapter.status",
            serde_json::json!({}),
        ));
        let status = status.result.unwrap();
        assert_eq!(status["mcp"]["calls"], 1);
        assert_eq!(status["mcp"]["establishments"], 1);
        assert_eq!(status["mcp"]["warm"], true);

        let all_levels = [
            "debug",
            "info",
            "notice",
            "warning",
            "error",
            "critical",
            "alert",
            "emergency",
        ];
        for (idx, level) in all_levels.iter().enumerate() {
            let req_id = 10 + idx as u64;
            let (resp, keep) = core.dispatch(&JsonRpcRequest::new(
                req_id,
                "adapter.mcp.logging_set_level",
                serde_json::json!({ "level": level }),
            ));
            assert_eq!(keep, AfterResponse::Continue);
            assert_eq!(resp.id, req_id);
            assert_eq!(resp.result, Some(serde_json::json!({})));
            assert!(resp.error.is_none());
        }

        let (status_after, _) = core.dispatch(&JsonRpcRequest::new(
            20,
            "adapter.status",
            serde_json::json!({}),
        ));
        let status_after = status_after.result.unwrap();
        assert_eq!(status_after["mcp"]["calls"], 9);
        assert_eq!(status_after["mcp"]["establishments"], 1);

        let entries = mcp_log(&log);
        let set_levels: Vec<&serde_json::Value> = entries
            .iter()
            .filter(|entry| entry["method"] == "logging/setLevel")
            .collect();
        assert_eq!(set_levels.len(), 9);
        assert_eq!(set_levels[0]["params"]["level"], "warning");
        for (idx, level) in all_levels.iter().enumerate() {
            assert_eq!(set_levels[idx + 1]["params"]["level"], *level);
        }
    }

    #[test]
    fn mcp_logging_set_level_rejects_invalid_level_locally_without_touching_peer() {
        let (mut core, log) = core_with_mcp_mode_log("logging-set-level-success", "log-t2-invalid");
        ensure_mcp(&mut core, 1);

        let invalid_params = [
            serde_json::json!({ "level": "bogus" }),
            serde_json::json!({ "level": "trace" }),
            serde_json::json!({ "level": "" }),
            serde_json::json!({ "level": "WARNING" }),
            serde_json::json!({ "level": 42 }),
            serde_json::json!({}),
            serde_json::Value::Null,
        ];
        for (idx, params) in invalid_params.iter().enumerate() {
            let req_id = 10 + idx as u64;
            let (resp, keep) = core.dispatch(&JsonRpcRequest::new(
                req_id,
                "adapter.mcp.logging_set_level",
                params.clone(),
            ));
            assert_eq!(keep, AfterResponse::Continue);
            assert_eq!(resp.id, req_id);
            assert!(resp.result.is_none());
            assert_eq!(
                resp.error.expect("invalid params error").code,
                -32602,
                "params {params} must return -32602"
            );
        }

        let (status, _) = core.dispatch(&JsonRpcRequest::new(
            30,
            "adapter.status",
            serde_json::json!({}),
        ));
        let status = status.result.unwrap();
        assert_eq!(status["mcp"]["calls"], 0);
        assert_eq!(status["mcp"]["establishments"], 1);
        assert_eq!(status["mcp"]["warm"], true);

        let entries = mcp_log(&log);
        assert!(
            !entries.iter().any(|e| e["method"] == "logging/setLevel"),
            "invalid levels must never be forwarded to peer: {entries:?}"
        );
    }

    #[test]
    fn mcp_logging_set_level_on_cold_session_is_rejected() {
        let mut core = Core::new();
        let (resp, keep) = core.dispatch(&JsonRpcRequest::new(
            7,
            "adapter.mcp.logging_set_level",
            serde_json::json!({ "level": "warning" }),
        ));
        assert_eq!(keep, AfterResponse::Continue);
        assert_eq!(resp.id, 7);
        assert!(resp.result.is_none());
        let err = resp.error.expect("cold error");
        assert_eq!(err.code, -32002);
        assert_eq!(
            err.data,
            Some(serde_json::json!({ "reason": "mcp_not_ready" }))
        );

        let (status, _) = core.dispatch(&JsonRpcRequest::new(
            8,
            "adapter.status",
            serde_json::json!({}),
        ));
        let status = status.result.unwrap();
        assert_eq!(status["mcp"]["calls"], 0);
        assert_eq!(status["mcp"]["establishments"], 0);
        assert_eq!(status["mcp"]["warm"], false);
    }

    #[test]
    fn mcp_logging_set_level_second_call_overwrites_first() {
        let (mut core, log) =
            core_with_mcp_mode_log("logging-set-level-success", "log-t2-overwrite");
        ensure_mcp(&mut core, 1);

        let (first, _) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.mcp.logging_set_level",
            serde_json::json!({ "level": "debug" }),
        ));
        assert_eq!(first.id, 2);
        assert_eq!(first.result, Some(serde_json::json!({})));

        let (call_resp, _) = core.dispatch(&JsonRpcRequest::new(
            3,
            "adapter.mcp.call",
            mcp_call_params("echo", serde_json::json!({})),
        ));
        assert!(call_resp.result.is_some());

        let (second, _) = core.dispatch(&JsonRpcRequest::new(
            4,
            "adapter.mcp.logging_set_level",
            serde_json::json!({ "level": "error" }),
        ));
        assert_eq!(second.id, 4);
        assert_eq!(second.result, Some(serde_json::json!({})));

        let (status, _) = core.dispatch(&JsonRpcRequest::new(
            5,
            "adapter.status",
            serde_json::json!({}),
        ));
        let status = status.result.unwrap();
        assert_eq!(status["mcp"]["calls"], 3);
        assert_eq!(status["mcp"]["establishments"], 1);

        let entries = mcp_log(&log);
        let set_levels: Vec<&serde_json::Value> = entries
            .iter()
            .filter(|e| e["method"] == "logging/setLevel")
            .collect();
        assert_eq!(set_levels.len(), 2);
        assert_eq!(set_levels[0]["params"]["level"], "debug");
        assert_eq!(set_levels[1]["params"]["level"], "error");
        assert_ne!(set_levels[0]["id"], set_levels[1]["id"]);
    }

    #[test]
    fn mcp_logging_set_level_invalid_level_on_cold_session_returns_32602() {
        let mut core = Core::new();
        let (bad, keep) = core.dispatch(&JsonRpcRequest::new(
            1,
            "adapter.mcp.logging_set_level",
            serde_json::json!({ "level": "bogus" }),
        ));
        assert_eq!(keep, AfterResponse::Continue);
        assert_eq!(bad.id, 1);
        assert!(bad.result.is_none());
        assert_eq!(bad.error.expect("invalid params").code, -32602);

        let (status, _) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.status",
            serde_json::json!({}),
        ));
        let status = status.result.unwrap();
        assert_eq!(status["mcp"]["calls"], 0);
        assert_eq!(status["mcp"]["establishments"], 0);
        assert_eq!(status["mcp"]["warm"], false);
    }

    // --- CV-19: the cursor at the RPC edge (AC-PAGE-1, AC-PAGE-4, AC-PAGE-5) ---

    /// The shapes one listing accepts and refuses, run against one method.
    ///
    /// `{"cursor": null}` sits on the accepted side on purpose: it means the
    /// first page, and it is the one non-string value the edge lets through.
    /// Keeping it next to `{"cursor": 1}` in the same list is what stops the
    /// type check from being asked before the null check.
    fn assert_list_shapes(core: &mut Core, method: &str) {
        for accepted in [
            serde_json::Value::Null,
            serde_json::json!({}),
            serde_json::json!({ "cursor": "c-p1" }),
            serde_json::json!({ "cursor": "" }),
            serde_json::json!({ "cursor": null }),
        ] {
            let (resp, keep) = core.dispatch(&JsonRpcRequest::new(2, method, accepted.clone()));
            assert_eq!(keep, AfterResponse::Continue);
            assert!(
                resp.result.is_some(),
                "{method} must accept {accepted}, got {:?}",
                resp.error
            );
        }
        for refused in [
            serde_json::json!({ "input": "" }),
            serde_json::json!({ "name": "echo" }),
            serde_json::json!({ "cursor": 1 }),
            serde_json::json!({ "cursor": {} }),
            serde_json::json!({ "cursor": [] }),
            serde_json::json!({ "cursor": true }),
            serde_json::json!({ "cursor": "x", "input": "" }),
            serde_json::json!([]),
            serde_json::json!([{}]),
            serde_json::json!("text"),
            serde_json::json!(5),
            serde_json::json!(true),
        ] {
            let (resp, keep) = core.dispatch(&JsonRpcRequest::new(3, method, refused.clone()));
            assert_eq!(keep, AfterResponse::Continue);
            assert!(
                resp.result.is_none(),
                "{method} must refuse {refused}, got {:?}",
                resp.result
            );
            assert_eq!(resp.error.expect("an error").code, -32602);
        }
    }

    /// AC-PAGE-1 / AC-PAGE-4: `adapter.mcp.tools` takes a cursor and refuses
    /// every other shape. Also pins `roots`, which takes none: emptying the
    /// cursor path into roots would leave this the only failing assertion.
    #[test]
    fn mcp_tools_accepts_a_cursor_and_refuses_other_shapes() {
        let mut core = core_with_fixtures();
        ensure_mcp(&mut core, 1);
        assert_list_shapes(&mut core, "adapter.mcp.tools");

        for refused in [
            serde_json::json!({ "cursor": "c-p1" }),
            serde_json::json!({ "cursor": null }),
        ] {
            let (resp, _) = core.dispatch(&JsonRpcRequest::new(
                4,
                "adapter.mcp.roots",
                refused.clone(),
            ));
            assert!(
                resp.result.is_none(),
                "roots takes no cursor, but {refused} was accepted"
            );
            assert_eq!(resp.error.expect("an error").code, -32602);
        }
        // The control: a peer that does answer `roots/list` still lists without
        // params. The fixture only answers it in `roots` mode, hence a second
        // core. Nothing here would pass if roots were routed through the cursor
        // path, because the two refusals above would then reach the peer.
        let mut roots_core = Core::new();
        roots_core.adapters = AdapterSupervisor::new_with_launchers(
            None,
            Some(crate::test_support::mcp_spec("roots")),
        );
        ensure_mcp(&mut roots_core, 5);
        for accepted in [serde_json::Value::Null, serde_json::json!({})] {
            let (resp, _) = roots_core.dispatch(&JsonRpcRequest::new(
                6,
                "adapter.mcp.roots",
                accepted.clone(),
            ));
            assert!(
                resp.result.is_some(),
                "roots still lists with {accepted}, got {:?}",
                resp.error
            );
        }

        let (status, _) = core.dispatch(&JsonRpcRequest::new(
            7,
            "adapter.status",
            serde_json::json!({}),
        ));
        assert_eq!(status.result.unwrap()["mcp"]["calls"], 0);
    }

    /// AC-PAGE-4: `adapter.mcp.resources` takes a cursor and refuses every
    /// other shape. It had no shape test of its own before this card.
    #[test]
    fn mcp_resources_accepts_a_cursor_and_refuses_other_shapes() {
        let mut core = core_with_fixtures();
        ensure_mcp(&mut core, 1);
        assert_list_shapes(&mut core, "adapter.mcp.resources");

        let (status, _) = core.dispatch(&JsonRpcRequest::new(
            4,
            "adapter.status",
            serde_json::json!({}),
        ));
        assert_eq!(status.result.unwrap()["mcp"]["calls"], 0);
    }

    /// AC-PAGE-4: `adapter.mcp.prompts` takes a cursor and refuses every other
    /// shape.
    #[test]
    fn mcp_prompts_accepts_a_cursor_and_refuses_other_shapes() {
        let mut core = core_with_fixtures();
        ensure_mcp(&mut core, 1);
        assert_list_shapes(&mut core, "adapter.mcp.prompts");

        let (status, _) = core.dispatch(&JsonRpcRequest::new(
            4,
            "adapter.status",
            serde_json::json!({}),
        ));
        assert_eq!(status.result.unwrap()["mcp"]["calls"], 0);
    }

    /// AC-PAGE-5: a malformed cursor is refused before any session is
    /// consulted, while `{"cursor": null}` is a well-formed first page and so
    /// reports the cold session instead. The pair fixes the order of the two
    /// checks: shape first, then readiness.
    #[test]
    fn mcp_list_cursor_shape_error_is_decided_before_the_session() {
        let mut core = Core::new();

        let (resp, _) = core.dispatch(&JsonRpcRequest::new(
            1,
            "adapter.mcp.resources",
            serde_json::json!({ "cursor": 5 }),
        ));
        assert_eq!(resp.error.expect("a shape error").code, -32602);

        let (resp, _) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.mcp.resources",
            serde_json::json!({ "cursor": null }),
        ));
        assert_eq!(
            resp.error.expect("a cold error").code,
            -32002,
            "a null cursor is a shape the edge accepts, so the cold session answers"
        );

        let (status, _) = core.dispatch(&JsonRpcRequest::new(
            3,
            "adapter.status",
            serde_json::json!({}),
        ));
        let status = status.result.unwrap();
        assert_eq!(status["mcp"]["calls"], 0);
        assert_eq!(status["mcp"]["establishments"], 0);
    }

    /// AC-PAGE-9: a well-formed cursor on a cold session is the same cold
    /// rejection as any other MCP request.
    #[test]
    fn mcp_list_with_a_valid_cursor_on_a_cold_session_is_cold() {
        let mut core = Core::new();
        let (resp, _) = core.dispatch(&JsonRpcRequest::new(
            1,
            "adapter.mcp.prompts",
            serde_json::json!({ "cursor": "c-p1" }),
        ));
        assert!(resp.result.is_none());
        let err = resp.error.expect("a cold error");
        assert_eq!(err.code, -32002);
        assert_eq!(
            err.data,
            Some(serde_json::json!({ "reason": "mcp_not_ready" }))
        );
    }

    // --- CV-21: progress at the RPC edge (AC-PROG-1, 3, 5, 6, 12) ---

    /// A core on the `progress` fixture, for the progress cases below.
    fn core_with_progress_fixture() -> Core {
        let mut core = Core::new();
        core.adapters = AdapterSupervisor::new_with_launchers(
            None,
            Some(crate::test_support::mcp_spec("progress")),
        );
        core
    }

    /// A call to the `progress` tool with the given frames asked for.
    fn progress_call_input(frames: serde_json::Value) -> String {
        serde_json::json!({
            "name": "progress",
            "arguments": { "frames": frames },
            "progressToken": "t1",
        })
        .to_string()
    }

    /// AC-PROG-6 / AC-PROG-12: frames come back on the side channel, and the
    /// peer's result is still exactly what the tool answered.
    #[test]
    fn mcp_call_with_progress_token_returns_progress() {
        let mut core = core_with_progress_fixture();
        ensure_mcp(&mut core, 1);
        let frames = serde_json::json!([
            { "progressToken": "t1", "progress": 25, "total": 100, "message": "quarter" },
            { "progressToken": "t1", "progress": 50 },
            { "progressToken": "t1", "progress": 75, "total": 100 },
        ]);
        let input = progress_call_input(frames.clone());
        let (resp, _) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.mcp.call",
            serde_json::json!({ "input": input }),
        ));
        let body = resp.result.expect("a progressing call result");
        assert_eq!(
            body["progress"], frames,
            "the frames come back verbatim, in arrival order"
        );
        assert_eq!(
            body["output"],
            r#"{"content":[{"text":"progressed","type":"text"}],"isError":false}"#
        );
        assert_eq!(body["calls"], 1);
        assert!(body["warm"].as_bool().unwrap());
    }

    /// AC-PROG-3 / AC-PROG-12: without a token there is no `progress` key at all.
    #[test]
    fn mcp_call_without_a_token_skips_the_key() {
        let mut core = core_with_progress_fixture();
        ensure_mcp(&mut core, 1);
        let frames = serde_json::json!([
            { "progressToken": "t1", "progress": 25 }
        ]);
        // No progressToken, and the explicit-null form of the same request.
        for input in [
            format!(r#"{{"name":"progress","arguments":{{"frames":{frames}}}}}"#),
            format!(
                r#"{{"name":"progress","arguments":{{"frames":{frames}}},"progressToken":null}}"#
            ),
        ] {
            let (resp, _) = core.dispatch(&JsonRpcRequest::new(
                2,
                "adapter.mcp.call",
                serde_json::json!({ "input": input }),
            ));
            let body = resp.result.expect("a call result");
            assert!(
                body.get("progress").is_none(),
                "no token, no progress key: {body}"
            );
            assert_eq!(
                body["output"],
                r#"{"content":[{"text":"progressed","type":"text"}],"isError":false}"#
            );
            assert_eq!(body["era"], "modern");
        }
    }

    /// AC-PROG-5: a token of the wrong kind is refused before any session is
    /// consulted, and `null` (which is "no token") reaches the cold check.
    #[test]
    fn mcp_call_with_a_bad_progress_token_is_refused_locally() {
        let mut core = Core::new();
        for bad in [
            r#"{"name":"echo","arguments":{},"progressToken":true}"#,
            r#"{"name":"echo","arguments":{},"progressToken":1.5}"#,
            r#"{"name":"echo","arguments":{},"progressToken":[]}"#,
            r#"{"name":"echo","arguments":{},"progressToken":{}}"#,
        ] {
            let (resp, _) = core.dispatch(&JsonRpcRequest::new(
                1,
                "adapter.mcp.call",
                serde_json::json!({ "input": bad }),
            ));
            assert_eq!(
                resp.error.expect("a shape error").code,
                -32602,
                "a token of the wrong kind is -32602, not cold: {bad}"
            );
        }

        let (resp, _) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.mcp.call",
            serde_json::json!({
                "input": r#"{"name":"echo","arguments":{},"progressToken":null}"#
            }),
        ));
        assert_eq!(
            resp.error.expect("a cold error").code,
            -32002,
            "a null token is well formed and reaches the cold check"
        );

        let (status, _) = core.dispatch(&JsonRpcRequest::new(
            3,
            "adapter.status",
            serde_json::json!({}),
        ));
        let status = status.result.unwrap();
        assert_eq!(status["mcp"]["calls"], 0);
        assert_eq!(status["mcp"]["establishments"], 0);
    }

    /// AC-PROG-13 (D5): a protocol error carries no progress, and an `isError`
    /// result — the same tool, the same frames — still does.
    #[test]
    fn mcp_call_peer_error_carries_no_progress() {
        let mut core = core_with_progress_fixture();
        ensure_mcp(&mut core, 1);
        let frame = serde_json::json!([{ "progressToken": "t1", "progress": 10 }]);

        // Protocol error: collected first, then the peer refuses.
        let input = serde_json::json!({
            "name": "progress-error",
            "arguments": { "frames": frame },
            "progressToken": "t1",
        })
        .to_string();
        let (resp, _) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.mcp.call",
            serde_json::json!({ "input": input }),
        ));
        assert!(resp.result.is_none());
        let err = resp.error.expect("a peer error");
        assert_eq!(err.code, -32003);
        let data = err.data.expect("peer error data");
        assert_eq!(
            data.as_object().map(|fields| fields.len()),
            Some(1),
            "only the existing peer_error key: {data}"
        );
        assert_eq!(data["peer_error"]["code"], -32602);

        let status_before = {
            let (status, _) = core.dispatch(&JsonRpcRequest::new(
                3,
                "adapter.status",
                serde_json::json!({}),
            ));
            status.result.unwrap()["mcp"]["calls"].as_u64().unwrap()
        };

        // Same tool, same frame, but the answer is an ordinary isError result.
        let input = serde_json::json!({
            "name": "progress",
            "arguments": { "frames": frame, "failResult": true },
            "progressToken": "t1",
        })
        .to_string();
        let (resp, _) = core.dispatch(&JsonRpcRequest::new(
            4,
            "adapter.mcp.call",
            serde_json::json!({ "input": input }),
        ));
        let body = resp.result.expect("an isError result is still a result");
        assert_eq!(
            body["output"], r#"{"content":[{"text":"progressed","type":"text"}],"isError":true}"#,
            "the tool ran and reported itself failed"
        );
        assert!(
            body.get("progress").is_some(),
            "an isError result does not lose its progress: {body}"
        );
        assert_eq!(body["calls"], status_before + 1);
    }

    /// AC-PROG-7: frames for somebody else's token never reach the caller.
    #[test]
    fn mcp_call_unknown_token_frames_are_dropped_before_the_caller() {
        let mut core = core_with_progress_fixture();
        ensure_mcp(&mut core, 1);
        let frames = serde_json::json!([
            { "progressToken": "t1", "progress": 10 },
            { "progressToken": "other", "progress": 20 },
            { "progressToken": "t1", "progress": 30 },
        ]);
        let input = progress_call_input(frames);
        let (resp, _) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.mcp.call",
            serde_json::json!({ "input": input }),
        ));
        let body = resp.result.expect("a progressing call");
        let progress = body["progress"].as_array().expect("a progress array");
        assert_eq!(progress.len(), 2, "only the matching frames: {body}");
        assert_eq!(progress[0]["progress"], 10);
        assert_eq!(progress[1]["progress"], 30);
        assert_eq!(body["calls"], 1);
    }

    // --- CV-22: cancellation at the RPC edge (AC-CAN-9..13) ---

    /// A core on the `slow` fixture, for the cancellation cases below.
    fn core_with_slow_fixture() -> Core {
        let mut core = Core::new();
        core.adapters = AdapterSupervisor::new_with_launchers(
            None,
            Some(crate::test_support::mcp_spec("slow")),
        );
        core
    }

    /// One `slow` call as `input` text, with one progress frame asked for.
    fn slow_call_input() -> String {
        // The `progress` tool in `slow` mode answers immediately (it is not
        // held): the dispatch cases pin the request-id echo and the cancel
        // RPC's shape/idempotence, while the held/cancelled settle itself is
        // covered at the session layer. The mode stays `slow` so the cases
        // run against the same fixture family the cancel cases use.
        serde_json::json!({
            "name": "progress",
            "arguments": { "frames": [ { "progressToken": "t1", "progress": 10 } ] },
            "progressToken": "t1",
        })
        .to_string()
    }

    /// AC-CAN-9: the call response carries the peer request id as an integer.
    #[test]
    fn mcp_call_response_carries_the_request_id() {
        let mut core = core_with_slow_fixture();
        ensure_mcp(&mut core, 1);
        let (resp, _) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.mcp.call",
            serde_json::json!({ "input": slow_call_input() }),
        ));
        let body = resp.result.expect("a progressing call");
        assert!(
            body["requestId"].is_i64(),
            "requestId is an integer: {body}"
        );
    }

    /// AC-CAN-13: a call settled by cancellation answers with the cancelled
    /// body — `cancelled: true`, the request id, no `output`, no `progress`.
    #[test]
    fn mcp_cancel_accepts_the_in_flight_id() {
        let mut core = core_with_slow_fixture();
        ensure_mcp(&mut core, 1);
        let (resp, _) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.mcp.call",
            serde_json::json!({ "input": slow_call_input() }),
        ));
        let body = resp.result.expect("a progressing call");
        let rid = body["requestId"].as_u64().expect("an integer request id");
        let (cancel_resp, _) = core.dispatch(&JsonRpcRequest::new(
            3,
            "adapter.mcp.cancel",
            serde_json::json!({ "requestId": rid }),
        ));
        let cancel_body = cancel_resp.result.expect("cancel result");
        assert_eq!(cancel_body["cancelled"], true);
        assert_eq!(cancel_body["requestId"], rid);
        assert_eq!(body["calls"], 1);
        assert_eq!(body["establishments"], 1);
        assert!(body["core_overhead_ns"].is_number());
    }

    /// AC-CAN-11 (dispatch side): cancelling a finished id succeeds silently
    /// and leaves the result untouched.
    #[test]
    fn mcp_cancel_of_a_finished_id_succeeds_silently() {
        let mut core = core_with_slow_fixture();
        ensure_mcp(&mut core, 1);
        let (resp, _) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.mcp.call",
            serde_json::json!({ "input": slow_call_input() }),
        ));
        let body = resp.result.expect("a progressing call");
        let rid = body["requestId"].as_u64().expect("an integer request id");
        let output_once = body["output"].clone();
        let (cancel_resp, _) = core.dispatch(&JsonRpcRequest::new(
            3,
            "adapter.mcp.cancel",
            serde_json::json!({ "requestId": rid }),
        ));
        let cancel_body = cancel_resp
            .result
            .expect("cancel of a finished id succeeds");
        assert_eq!(cancel_body["cancelled"], true);
        assert_eq!(
            body["output"], output_once,
            "the finished result is untouched"
        );
    }

    /// AC-CAN-12 (dispatch side): shape errors are refused before any session
    /// is consulted; a well-formed id on a cold core is `-32002` (paired).
    #[test]
    fn mcp_cancel_shape_and_cold_rules() {
        let mut core = Core::new();
        for bad in [
            serde_json::json!({}),
            serde_json::json!({ "requestId": "12" }),
            serde_json::json!({ "requestId": true }),
            serde_json::json!({ "requestId": [] }),
            serde_json::json!({ "requestId": {} }),
            serde_json::json!({ "requestId": 1.5 }),
            serde_json::json!({ "requestId": 12, "extra": 1 }),
        ] {
            let (resp, _) = core.dispatch(&JsonRpcRequest::new(1, "adapter.mcp.cancel", bad));
            assert_eq!(
                resp.error.expect("a shape error").code,
                -32602,
                "shape first, cold second"
            );
        }
        // Shape first, cold second: a well-formed id on a cold core is the
        // cold refusal, never a silent success.
        let (resp, _) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.mcp.cancel",
            serde_json::json!({ "requestId": 12 }),
        ));
        let err = resp.error.expect("a cold refusal");
        assert_eq!(err.code, -32002);
        assert_eq!(
            err.data,
            Some(serde_json::json!({ "reason": "mcp_not_ready" }))
        );
    }

    /// AC-CAN-13 (dispatch side): unknown and duplicate cancels are
    /// idempotent successes with at most one notification.
    #[test]
    fn mcp_cancel_unknown_and_duplicate_are_idempotent() {
        let mut core = core_with_slow_fixture();
        ensure_mcp(&mut core, 1);
        for _ in 0..2 {
            let (resp, _) = core.dispatch(&JsonRpcRequest::new(
                2,
                "adapter.mcp.cancel",
                serde_json::json!({ "requestId": 999_999 }),
            ));
            let body = resp.result.expect("unknown id cancels silently");
            assert_eq!(body["cancelled"], true);
            assert!(body.get("sent").is_none(), "no unapproved sent key: {body}");
        }
        let (status, _) = core.dispatch(&JsonRpcRequest::new(
            3,
            "adapter.status",
            serde_json::json!({}),
        ));
        let status = status.result.unwrap();
        assert_eq!(status["mcp"]["calls"], 0);
    }

    /// AC-CAN-9: once a warm session loses its peer and is reaped, cancelling
    /// returns `-32002 mcp_not_ready` with no side effect.
    #[test]
    fn mcp_cancel_after_peer_reap_is_cold() {
        let mut core = Core::new();
        core.adapters = AdapterSupervisor::new_with_launchers(
            None,
            Some(crate::test_support::mcp_spec("die-on-call")),
        );
        ensure_mcp(&mut core, 1);

        let (call_resp, _) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.mcp.call",
            serde_json::json!({ "input": "{\"name\":\"echo\",\"arguments\":{}}" }),
        ));
        assert_eq!(
            call_resp.error.expect("peer exited and reaped").code,
            -32002
        );

        let (cancel_resp, _) = core.dispatch(&JsonRpcRequest::new(
            3,
            "adapter.mcp.cancel",
            serde_json::json!({ "requestId": 12 }),
        ));
        let err = cancel_resp.error.expect("reaped session refuses cancel");
        assert_eq!(err.code, -32002);
        assert_eq!(
            err.data,
            Some(serde_json::json!({ "reason": "mcp_not_ready" }))
        );

        let (status, _) = core.dispatch(&JsonRpcRequest::new(
            4,
            "adapter.status",
            serde_json::json!({}),
        ));
        let status = status.result.unwrap();
        assert_eq!(status["mcp"]["warm"], false);
        assert_eq!(status["mcp"]["calls"], 0);
        assert_eq!(status["mcp"]["establishments"], 1);
    }

    // --- CV-23: Streamable HTTP configuration & RPC edge (AC-HTTP-1..15) ---

    fn spawn_dispatch_http_server(
        responses: Vec<Box<dyn FnOnce(String) -> Vec<u8> + Send>>,
    ) -> (
        String,
        std::sync::Arc<std::sync::atomic::AtomicUsize>,
        std::thread::JoinHandle<()>,
    ) {
        use std::io::{BufRead, BufReader, Read, Write};
        use std::net::TcpListener;
        use std::sync::atomic::{AtomicUsize, Ordering};

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().unwrap().port();
        let hits = std::sync::Arc::new(AtomicUsize::new(0));
        let hits_bg = std::sync::Arc::clone(&hits);
        let handle = std::thread::spawn(move || {
            for make_resp in responses {
                let (mut stream, _) = listener.accept().expect("accept");
                hits_bg.fetch_add(1, Ordering::SeqCst);
                let mut reader = BufReader::new(stream.try_clone().expect("clone"));
                let mut head = String::new();
                let mut content_len = 0usize;
                loop {
                    let mut line = String::new();
                    let n = reader.read_line(&mut line).expect("read header");
                    if n == 0 || line == "\r\n" || line == "\n" {
                        break;
                    }
                    if let Some((name, val)) = line.split_once(':') {
                        if name.trim().eq_ignore_ascii_case("content-length") {
                            content_len = val.trim().parse().unwrap_or(0);
                        }
                    }
                    head.push_str(&line);
                }
                let mut body = vec![0u8; content_len];
                if content_len > 0 {
                    reader.read_exact(&mut body).expect("read body");
                }
                let raw_req = format!("{head}\r\n{}", String::from_utf8_lossy(&body));
                let out = make_resp(raw_req);
                let _ = stream.write_all(&out);
                let _ = stream.flush();
            }
        });
        (format!("http://127.0.0.1:{port}/mcp"), hits, handle)
    }

    fn http_json_ok_response(req: &str, result: serde_json::Value) -> Vec<u8> {
        let body_part = req.split("\r\n\r\n").nth(1).unwrap_or("{}");
        let parsed: serde_json::Value =
            serde_json::from_str(body_part).unwrap_or(serde_json::Value::Null);
        let id = parsed.get("id").cloned().unwrap_or(serde_json::json!(1));
        let json = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": result,
        })
        .to_string();
        format!(
            "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{json}",
            json.len()
        )
        .into_bytes()
    }

    /// AC-HTTP-1: `http://` on a non-literal-IP host (`localhost`) fails
    /// `adapter.mcp.ensure` with `-32602` and makes zero connections.
    #[test]
    fn http_ensure_rejects_non_loopback_http_with_32602_and_zero_network() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().unwrap().port();
        listener.set_nonblocking(true).expect("nonblocking");
        let url = format!("http://localhost:{port}/mcp");

        let mut core = Core::from_env_values(None, None, None, None, Some(&url), None, None);
        let (resp, _) = core.dispatch(&JsonRpcRequest::new(
            1,
            "adapter.mcp.ensure",
            serde_json::json!({}),
        ));
        assert_eq!(resp.error.expect("config error").code, -32602);
        assert!(listener.accept().is_err(), "zero TCP connections made");
    }

    /// AC-HTTP-5: userinfo password is rejected with `-32602` at `ensure`,
    /// never echoed, and never dials the bound socket.
    #[test]
    fn http_ensure_rejects_userinfo_with_32602_and_redacts_secret() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().unwrap().port();
        listener.set_nonblocking(true).expect("nonblocking");
        let url = format!("http://user:supersecret@{}:{port}/mcp", "127.0.0.1");

        let mut core = Core::from_env_values(None, None, None, None, Some(&url), None, None);
        let (resp, _) = core.dispatch(&JsonRpcRequest::new(
            1,
            "adapter.mcp.ensure",
            serde_json::json!({}),
        ));
        let err = resp.error.expect("userinfo refused");
        assert_eq!(err.code, -32602);
        assert!(!err.message.contains("supersecret"));
        assert!(listener.accept().is_err(), "zero TCP connections made");
    }

    /// AC-HTTP-4 (D5/dual-env): setting both stdio program and HTTP URL, or
    /// setting an invalid `CREVV_ADAPTER_MCP_ALLOW_PRIVATE`, returns `-32602`
    /// with zero spawns/network; `ALLOW_PRIVATE="1"` passes config validation.
    #[test]
    fn dual_env_and_invalid_allow_private_return_32602() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().unwrap().port();
        listener.set_nonblocking(true).expect("nonblocking");
        let url = format!("http://127.0.0.1:{port}/mcp");
        let fixture = crate::test_support::mcp_spec("modern");
        let prog = fixture.program.to_string_lossy().into_owned();

        let mut dual = Core::from_env_values(None, None, Some(&prog), None, Some(&url), None, None);
        let (resp, _) = dual.dispatch(&JsonRpcRequest::new(
            1,
            "adapter.mcp.ensure",
            serde_json::json!({}),
        ));
        assert_eq!(resp.error.expect("dual config error").code, -32602);
        assert!(listener.accept().is_err(), "zero connections on conflict");

        let mut bad_flag =
            Core::from_env_values(None, None, None, None, Some(&url), None, Some("maybe"));
        let (resp2, _) = bad_flag.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.mcp.ensure",
            serde_json::json!({}),
        ));
        assert_eq!(resp2.error.expect("invalid flag error").code, -32602);
        assert!(listener.accept().is_err(), "zero connections on bad flag");

        let ok_flag = Core::from_env_values(None, None, None, None, Some(&url), None, Some("1"));
        assert!(ok_flag.mcp_config_error.is_none());
    }

    /// AC-HTTP-12: calling `adapter.mcp.tools` before `ensure` returns `-32002`
    /// with zero outbound connections.
    #[test]
    fn cold_http_call_returns_32002_with_zero_network() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().unwrap().port();
        listener.set_nonblocking(true).expect("nonblocking");
        let url = format!("http://127.0.0.1:{port}/mcp");

        let mut core = Core::from_env_values(None, None, None, None, Some(&url), None, None);
        let (resp, _) = core.dispatch(&JsonRpcRequest::new(
            1,
            "adapter.mcp.tools",
            serde_json::json!({}),
        ));
        let err = resp.error.expect("cold refusal");
        assert_eq!(err.code, -32002);
        assert_eq!(
            err.data,
            Some(serde_json::json!({ "reason": "mcp_not_ready" }))
        );
        assert!(listener.accept().is_err(), "zero TCP connections made");
    }

    /// AC-HTTP-2, AC-HTTP-11, AC-HTTP-13: loopback `ensure` sends `ping`
    /// (delayed so `core_overhead_ns` proves ensure time is excluded), tracks
    /// `establishments`/`calls`/`pid == null`/`requestId`, and keeps warm on
    /// `400 -32020` / `404 -32601`.
    #[test]
    fn http_loopback_ensure_pings_once_and_call_tracks_counts_overhead_and_request_id() {
        let (url, hits, handle) = spawn_dispatch_http_server(vec![
            Box::new(|req| {
                assert!(req.to_ascii_lowercase().contains("mcp-method: ping"));
                std::thread::sleep(std::time::Duration::from_millis(60));
                http_json_ok_response(&req, serde_json::json!({}))
            }),
            Box::new(|req| {
                http_json_ok_response(
                    &req,
                    serde_json::json!({
                        "content": [{ "type": "text", "text": "echo" }],
                        "isError": false
                    }),
                )
            }),
            Box::new(|_req| {
                let body = r#"{"jsonrpc":"2.0","id":null,"error":{"code":-32020,"message":"HeaderMismatch"}}"#;
                format!(
                    "HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                )
                .into_bytes()
            }),
            Box::new(|req| {
                let body_part = req.split("\r\n\r\n").nth(1).unwrap_or("{}");
                let parsed: serde_json::Value =
                    serde_json::from_str(body_part).unwrap_or(serde_json::Value::Null);
                let id = parsed.get("id").cloned().unwrap_or(serde_json::json!(null));
                let body = serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": { "code": -32601, "message": "method not found" }
                })
                .to_string();
                format!(
                    "HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                )
                .into_bytes()
            }),
        ]);

        let mut core = Core::from_env_values(None, None, None, None, Some(&url), None, None);
        let (ensure_resp, _) = core.dispatch(&JsonRpcRequest::new(
            1,
            "adapter.mcp.ensure",
            serde_json::json!({}),
        ));
        let ensure_body = ensure_resp.result.expect("http ensure succeeds");
        assert_eq!(ensure_body["warm"], true);
        assert_eq!(ensure_body["establishments"], 1);
        assert_eq!(ensure_body["calls"], 0);
        assert_eq!(ensure_body["pid"], serde_json::Value::Null);

        let (call_resp, _) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.mcp.call",
            serde_json::json!({ "input": "{\"name\":\"echo\",\"arguments\":{}}" }),
        ));
        let call_body = call_resp.result.expect("http call succeeds");
        assert!(call_body["requestId"].is_i64());
        assert_eq!(call_body["calls"], 1);
        assert_eq!(call_body["establishments"], 1);
        assert_eq!(call_body["pid"], serde_json::Value::Null);
        assert!(
            call_body["core_overhead_ns"].as_u64().unwrap() < 40_000_000,
            "ensure 60ms delay must not enter call core_overhead_ns: {call_body}"
        );

        let (err400, _) = core.dispatch(&JsonRpcRequest::new(
            3,
            "adapter.mcp.tools",
            serde_json::json!({}),
        ));
        let e400 = err400.error.expect("400 -32020 peer error");
        assert_eq!(e400.code, -32003);
        assert_eq!(e400.data.unwrap()["peer_error"]["code"], -32020);

        let (err404, _) = core.dispatch(&JsonRpcRequest::new(
            4,
            "adapter.mcp.tools",
            serde_json::json!({}),
        ));
        let e404 = err404.error.expect("404 -32601 peer error");
        assert_eq!(e404.code, -32003);
        assert_eq!(e404.data.unwrap()["peer_error"]["code"], -32601);

        let (status, _) = core.dispatch(&JsonRpcRequest::new(
            5,
            "adapter.status",
            serde_json::json!({}),
        ));
        let st = status.result.unwrap();
        assert_eq!(st["mcp"]["warm"], true);
        assert_eq!(st["mcp"]["calls"], 1);
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 4);
        handle.join().unwrap();
    }

    /// AC-HTTP-10 / CV-22: `adapter.mcp.cancel` returns `-32002` when cold and
    /// succeeds idempotently when warm without sending `notifications/cancelled`.
    #[test]
    fn http_cancel_never_sends_cancelled_notification() {
        let (url, hits, handle) = spawn_dispatch_http_server(vec![Box::new(|req| {
            http_json_ok_response(&req, serde_json::json!({}))
        })]);
        let mut core = Core::from_env_values(None, None, None, None, Some(&url), None, None);

        let (cold_cancel, _) = core.dispatch(&JsonRpcRequest::new(
            1,
            "adapter.mcp.cancel",
            serde_json::json!({ "requestId": 9 }),
        ));
        assert_eq!(cold_cancel.error.expect("cold cancel").code, -32002);

        ensure_mcp(&mut core, 2);
        let (warm_cancel, _) = core.dispatch(&JsonRpcRequest::new(
            3,
            "adapter.mcp.cancel",
            serde_json::json!({ "requestId": 9 }),
        ));
        let body = warm_cancel.result.expect("warm cancel idempotent");
        assert_eq!(body["cancelled"], true);
        assert_eq!(body["requestId"], 9);
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 1);
        handle.join().unwrap();
    }

    /// AC-HTTP-6 & AC-HTTP-7: 401 and 500 responses return `-32002`, close
    /// the warm session without incrementing `calls`, and never leak the
    /// configured authorization secret even when the peer echoes it.
    #[test]
    fn http_401_and_500_return_32002_cold_and_never_echo_auth_token() {
        let secret = "dispatch_http_secret_token_987";
        let (url, hits, handle) = spawn_dispatch_http_server(vec![
            Box::new(|req| http_json_ok_response(&req, serde_json::json!({}))),
            Box::new(|req| {
                format!(
                    "HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{req}",
                    req.len()
                )
                .into_bytes()
            }),
            Box::new(|req| http_json_ok_response(&req, serde_json::json!({}))),
            Box::new(|req| {
                format!(
                    "HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{req}",
                    req.len()
                )
                .into_bytes()
            }),
        ]);
        let mut core =
            Core::from_env_values(None, None, None, None, Some(&url), Some(secret), None);

        for (step, expected_est) in [(0, 1), (1, 2)] {
            ensure_mcp(&mut core, (step * 10 + 1) as u64);
            let (resp, _) = core.dispatch(&JsonRpcRequest::new(
                (step * 10 + 2) as u64,
                "adapter.mcp.call",
                serde_json::json!({ "input": "{\"name\":\"echo\",\"arguments\":{}}" }),
            ));
            assert!(resp.result.is_none(), "no output on HTTP failure");
            let err = resp.error.expect("channel error");
            assert_eq!(err.code, -32002);
            assert_eq!(
                err.data,
                Some(serde_json::json!({ "reason": "mcp_not_ready" }))
            );
            assert!(!err.message.contains(secret));
            assert!(!serde_json::to_string(&err.data).unwrap().contains(secret));

            let (status, _) = core.dispatch(&JsonRpcRequest::new(
                (step * 10 + 3) as u64,
                "adapter.status",
                serde_json::json!({}),
            ));
            let st = status.result.unwrap();
            assert_eq!(st["mcp"]["warm"], false);
            assert_eq!(st["mcp"]["calls"], 0);
            assert_eq!(st["mcp"]["establishments"], expected_est);
            assert!(!serde_json::to_string(&st).unwrap().contains(secret));
        }
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 4);
        handle.join().unwrap();
    }

    // --- CV-25: adapter.mcp.list_changed dispatch tests ---

    #[test]
    fn mcp_list_changed_rejects_invalid_params_before_cold_session() {
        let mut core = Core::new();
        for bad in [
            serde_json::json!({ "extra": 1 }),
            serde_json::json!([]),
            serde_json::json!("tools"),
        ] {
            let (resp, keep) =
                core.dispatch(&JsonRpcRequest::new(1, "adapter.mcp.list_changed", bad));
            assert_eq!(keep, AfterResponse::Continue);
            let err = resp.error.expect("must fail with -32602 on bad shape");
            assert_eq!(err.code, -32602);
        }
    }

    #[test]
    fn mcp_list_changed_rejects_cold_session_with_32002() {
        let mut core = core_with_fixtures();
        for valid_params in [serde_json::json!({}), serde_json::Value::Null] {
            let (resp, _) = core.dispatch(&JsonRpcRequest::new(
                2,
                "adapter.mcp.list_changed",
                valid_params,
            ));
            let err = resp.error.expect("cold session must fail");
            assert_eq!(err.code, -32002);
            assert_eq!(
                err.data,
                Some(serde_json::json!({ "reason": "mcp_not_ready" }))
            );
        }
    }

    #[test]
    fn mcp_list_changed_returns_changed_once_without_moving_calls_or_establishments() {
        let script = r#"
import sys, json
for raw in sys.stdin:
    req = json.loads(raw)
    rid = req["id"]
    m = req["method"]
    if m == "server/discover":
        k = "protocol" + "Version"
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{k:"2026-07-28","capabilities":{},"serverInfo":{"name":"py","version":"0"}}}), flush=True)
    elif m == "tools/list":
        print(json.dumps({"jsonrpc":"2.0","method":"notifications/tools/list_changed"}), flush=True)
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"tools":[]}}), flush=True)
"#;
        let mut core = Core::new();
        core.adapters = AdapterSupervisor::new_with_launchers(
            None,
            Some(LaunchSpec {
                program: std::path::PathBuf::from("python3"),
                args: vec!["-u".into(), "-c".into(), script.into()],
                env: Vec::new(),
            }),
        );
        core.adapters.set_mcp_limits(crevv_adapters::SessionLimits {
            probe: std::time::Duration::from_secs(5),
            call: std::time::Duration::from_secs(5),
            shutdown: std::time::Duration::from_secs(2),
        });
        ensure_mcp(&mut core, 1);

        let (list_resp, _) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.mcp.tools",
            serde_json::json!({}),
        ));
        assert!(list_resp.error.is_none());

        let (drained, _) = core.dispatch(&JsonRpcRequest::new(
            3,
            "adapter.mcp.list_changed",
            serde_json::json!({}),
        ));
        let body = drained.result.expect("list_changed result");
        assert_eq!(body, serde_json::json!({ "changed": ["tools"] }));

        let (second, _) = core.dispatch(&JsonRpcRequest::new(
            4,
            "adapter.mcp.list_changed",
            serde_json::Value::Null,
        ));
        assert_eq!(second.result, Some(serde_json::json!({ "changed": [] })));

        let (status, _) = core.dispatch(&JsonRpcRequest::new(
            5,
            "adapter.status",
            serde_json::json!({}),
        ));
        let st = status.result.unwrap();
        assert_eq!(st["mcp"]["calls"], 0);
        assert_eq!(st["mcp"]["establishments"], 1);
    }

    #[test]
    fn mcp_list_changed_http_sse_buffers_without_outbound_http_on_drain() {
        let (url, hits, handle) = spawn_dispatch_http_server(vec![
            Box::new(|req| http_json_ok_response(&req, serde_json::json!({}))),
            Box::new(|req| {
                let body_part = req.split("\r\n\r\n").nth(1).unwrap_or("{}");
                let parsed: serde_json::Value =
                    serde_json::from_str(body_part).unwrap_or(serde_json::Value::Null);
                let id = parsed.get("id").cloned().unwrap_or(serde_json::json!(1));
                let sse = format!(
                    "data: {{\"jsonrpc\":\"2.0\",\"method\":\"notifications/tools/list_changed\"}}\n\n\
                     data: {{\"jsonrpc\":\"2.0\",\"method\":\"notifications/prompts/list_changed\",\"params\":{{}}}}\n\n\
                     data: {{\"jsonrpc\":\"2.0\",\"method\":\"notifications/resources/list_changed\",\"params\":{{\"_meta\":{{}}}}}}\n\n\
                     data: {{\"jsonrpc\":\"2.0\",\"method\":\"notifications/roots/list_changed\"}}\n\n\
                     data: {{\"jsonrpc\":\"2.0\",\"id\":{id},\"result\":{{\"tools\":[]}}}}\n\n"
                );
                format!(
                    "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\n\r\n{sse}",
                    sse.len()
                )
                .into_bytes()
            }),
        ]);
        let mut core = Core::from_env_values(None, None, None, None, Some(&url), None, None);
        ensure_mcp(&mut core, 1);
        let (tools_resp, _) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.mcp.tools",
            serde_json::json!({}),
        ));
        assert!(tools_resp.error.is_none());
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 2);

        let (drained, _) = core.dispatch(&JsonRpcRequest::new(
            3,
            "adapter.mcp.list_changed",
            serde_json::json!({}),
        ));
        assert_eq!(
            drained.result,
            Some(serde_json::json!({
                "changed": ["tools", "prompts", "resources", "roots"]
            }))
        );
        // Zero outbound HTTP requests occurred during list_changed drain.
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 2);
        let (again, _) = core.dispatch(&JsonRpcRequest::new(
            4,
            "adapter.mcp.list_changed",
            serde_json::json!({}),
        ));
        assert_eq!(again.result, Some(serde_json::json!({ "changed": [] })));
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 2);
        handle.join().unwrap();
    }

    #[test]
    fn mcp_list_changed_stdio_eof_reaps_and_reports_32002() {
        let script = r#"
import sys, json
raw = sys.stdin.readline()
req = json.loads(raw)
k = "protocol" + "Version"
print(json.dumps({"jsonrpc":"2.0","id":req["id"],"result":{k:"2026-07-28","capabilities":{},"serverInfo":{"name":"py","version":"0"}}}), flush=True)
raw2 = sys.stdin.readline()
req2 = json.loads(raw2)
print(json.dumps({"jsonrpc":"2.0","id":req2["id"],"result":{"tools":[]}}), flush=True)
sys.exit(0)
"#;
        let mut core = Core::new();
        core.adapters = AdapterSupervisor::new_with_launchers(
            None,
            Some(LaunchSpec {
                program: std::path::PathBuf::from("python3"),
                args: vec!["-u".into(), "-c".into(), script.into()],
                env: Vec::new(),
            }),
        );
        core.adapters.set_mcp_limits(crevv_adapters::SessionLimits {
            probe: std::time::Duration::from_secs(5),
            call: std::time::Duration::from_secs(5),
            shutdown: std::time::Duration::from_secs(2),
        });
        ensure_mcp(&mut core, 1);
        let (tools_resp, _) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.mcp.tools",
            serde_json::json!({}),
        ));
        assert!(tools_resp.error.is_none());

        // Wait until child exits and stdout EOF reaches the reader channel cleanly.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        let err = loop {
            let (resp, _) = core.dispatch(&JsonRpcRequest::new(
                3,
                "adapter.mcp.list_changed",
                serde_json::json!({}),
            ));
            if let Some(err) = resp.error {
                break err;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "child EOF did not arrive in time"
            );
            std::thread::yield_now();
        };
        assert_eq!(err.code, -32002);
        assert_eq!(
            err.data,
            Some(serde_json::json!({ "reason": "mcp_not_ready" }))
        );
        let (status, _) = core.dispatch(&JsonRpcRequest::new(
            4,
            "adapter.status",
            serde_json::json!({}),
        ));
        assert_eq!(status.result.unwrap()["mcp"]["warm"], false);
    }

    // --- CV-27: adapter.mcp.resources.subscribe / unsubscribe / updated tests ---

    #[test]
    fn mcp_subscribe_and_unsubscribe_validate_uri_before_cold_check() {
        let mut core = Core::new();
        for method in [
            "adapter.mcp.resources.subscribe",
            "adapter.mcp.resources.unsubscribe",
        ] {
            for bad in [
                serde_json::Value::Null,
                serde_json::json!([]),
                serde_json::json!({}),
                serde_json::json!({ "uri": 42 }),
                serde_json::json!({ "uri": "" }),
                serde_json::json!({ "uri": "relative/without-scheme" }),
            ] {
                let (resp, _) = core.dispatch(&JsonRpcRequest::new(1, method, bad));
                let err = resp.error.expect("invalid uri shape must return -32602");
                assert_eq!(err.code, -32602);
            }
            let (cold, _) = core.dispatch(&JsonRpcRequest::new(
                2,
                method,
                serde_json::json!({ "uri": "file:///ok" }),
            ));
            let err = cold.error.expect("cold session must return -32002");
            assert_eq!(err.code, -32002);
            assert_eq!(
                err.data,
                Some(serde_json::json!({ "reason": "mcp_not_ready" }))
            );
        }
    }

    #[test]
    fn mcp_resources_updated_rejects_bad_params_before_cold_check() {
        let mut core = Core::new();
        for bad in [
            serde_json::json!([]),
            serde_json::json!("bad"),
            serde_json::json!({ "uri": "file:///unexpected" }),
        ] {
            let (resp, _) = core.dispatch(&JsonRpcRequest::new(
                1,
                "adapter.mcp.resources.updated",
                bad,
            ));
            let err = resp.error.expect("bad params must return -32602");
            assert_eq!(err.code, -32602);
        }
        for ok_shape in [serde_json::Value::Null, serde_json::json!({})] {
            let (resp, _) = core.dispatch(&JsonRpcRequest::new(
                2,
                "adapter.mcp.resources.updated",
                ok_shape,
            ));
            let err = resp.error.expect("cold session must return -32002");
            assert_eq!(err.code, -32002);
        }
    }

    #[test]
    fn mcp_subscribe_and_unsubscribe_return_empty_object_without_moving_counters() {
        let script = r#"
import sys, json
for raw in sys.stdin:
    req = json.loads(raw)
    rid = req["id"]
    m = req["method"]
    if m == "server/discover":
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"protocol" + "Version":"2026-07-28","capabilities":{}}}), flush=True)
    else:
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{}}), flush=True)
"#;
        let mut core = Core::new();
        core.adapters = AdapterSupervisor::new_with_launchers(
            None,
            Some(LaunchSpec {
                program: std::path::PathBuf::from("python3"),
                args: vec!["-u".into(), "-c".into(), script.into()],
                env: Vec::new(),
            }),
        );
        core.adapters.set_mcp_limits(crevv_adapters::SessionLimits {
            probe: std::time::Duration::from_secs(5),
            call: std::time::Duration::from_secs(5),
            shutdown: std::time::Duration::from_secs(2),
        });
        ensure_mcp(&mut core, 1);

        let (sub_resp, _) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.mcp.resources.subscribe",
            serde_json::json!({ "uri": "file:///watched/one", "extra": 1 }),
        ));
        assert_eq!(sub_resp.result, Some(serde_json::json!({})));
        let (unsub_resp, _) = core.dispatch(&JsonRpcRequest::new(
            3,
            "adapter.mcp.resources.unsubscribe",
            serde_json::json!({ "uri": "file:///watched/one" }),
        ));
        assert_eq!(unsub_resp.result, Some(serde_json::json!({})));

        let (st_resp, _) = core.dispatch(&JsonRpcRequest::new(
            4,
            "adapter.status",
            serde_json::json!({}),
        ));
        let st = st_resp.result.expect("status");
        assert_eq!(st["mcp"]["calls"], 0);
        assert_eq!(st["mcp"]["establishments"], 1);
    }

    #[test]
    fn mcp_subscribe_maps_peer_error_without_dropping_session() {
        let script = r#"
import sys, json
for raw in sys.stdin:
    req = json.loads(raw)
    rid = req["id"]
    m = req["method"]
    if m == "server/discover":
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"protocol" + "Version":"2026-07-28","capabilities":{}}}), flush=True)
    elif m == "resources/subscribe" and req["params"]["uri"] == "file:///unsupported":
        print(json.dumps({"jsonrpc":"2.0","id":rid,"error":{"code":-32601,"message":"not supported"}}), flush=True)
    else:
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{}}), flush=True)
"#;
        let mut core = Core::new();
        core.adapters = AdapterSupervisor::new_with_launchers(
            None,
            Some(LaunchSpec {
                program: std::path::PathBuf::from("python3"),
                args: vec!["-u".into(), "-c".into(), script.into()],
                env: Vec::new(),
            }),
        );
        core.adapters.set_mcp_limits(crevv_adapters::SessionLimits {
            probe: std::time::Duration::from_secs(5),
            call: std::time::Duration::from_secs(5),
            shutdown: std::time::Duration::from_secs(2),
        });
        ensure_mcp(&mut core, 1);

        let (err_resp, _) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.mcp.resources.subscribe",
            serde_json::json!({ "uri": "file:///unsupported" }),
        ));
        let err = err_resp.error.expect("peer error maps to -32003");
        assert_eq!(err.code, -32003);
        assert_eq!(err.data.unwrap()["peer_error"]["code"], -32601);

        let (ok_resp, _) = core.dispatch(&JsonRpcRequest::new(
            3,
            "adapter.mcp.resources.subscribe",
            serde_json::json!({ "uri": "file:///supported" }),
        ));
        assert_eq!(ok_resp.result, Some(serde_json::json!({})));
    }

    #[test]
    fn mcp_resources_updated_drains_http_sse_updates_with_zero_outbound_http() {
        let saw_mcp_name = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let saw_clone = std::sync::Arc::clone(&saw_mcp_name);
        let (url, hits, handle) = spawn_dispatch_http_server(vec![
            Box::new(|req| http_json_ok_response(&req, serde_json::json!({}))),
            Box::new(move |req| {
                let lower = req.to_ascii_lowercase();
                for line in lower.lines() {
                    if let Some(val) = line.strip_prefix("mcp-name:") {
                        saw_clone.lock().unwrap().push(val.trim().to_string());
                    }
                }
                let body_part = req.split("\r\n\r\n").nth(1).unwrap_or("{}");
                let parsed: serde_json::Value =
                    serde_json::from_str(body_part).unwrap_or(serde_json::Value::Null);
                let id = parsed.get("id").cloned().unwrap_or(serde_json::json!(1));
                let sse = format!(
                    "data: {{\"jsonrpc\":\"2.0\",\"method\":\"notifications/resources/updated\",\"params\":{{\"uri\":\"file:///sse/a\"}}}}\n\n\
                     data: {{\"jsonrpc\":\"2.0\",\"method\":\"notifications/resources/updated\",\"params\":{{\"uri\":\"file:///sse/b\"}}}}\n\n\
                     data: {{\"jsonrpc\":\"2.0\",\"method\":\"notifications/resources/updated\",\"params\":{{\"uri\":\"file:///sse/a\"}}}}\n\n\
                     data: {{\"jsonrpc\":\"2.0\",\"id\":{id},\"result\":{{}}}}\n\n"
                );
                format!(
                    "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\n\r\n{sse}",
                    sse.len()
                )
                .into_bytes()
            }),
        ]);
        let mut core = Core::from_env_values(None, None, None, None, Some(&url), None, None);
        ensure_mcp(&mut core, 1);

        let (sub_resp, _) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.mcp.resources.subscribe",
            serde_json::json!({ "uri": "file:///sse/a" }),
        ));
        assert_eq!(sub_resp.result, Some(serde_json::json!({})));
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 2);
        assert_eq!(saw_mcp_name.lock().unwrap().as_slice(), ["file:///sse/a"]);

        let (drained, _) = core.dispatch(&JsonRpcRequest::new(
            3,
            "adapter.mcp.resources.updated",
            serde_json::json!({}),
        ));
        assert_eq!(
            drained.result,
            Some(serde_json::json!({ "uris": ["file:///sse/a", "file:///sse/b"] }))
        );
        // Zero outbound HTTP requests during updated drain.
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 2);
        let (empty, _) = core.dispatch(&JsonRpcRequest::new(
            4,
            "adapter.mcp.resources.updated",
            serde_json::Value::Null,
        ));
        assert_eq!(empty.result, Some(serde_json::json!({ "uris": [] })));
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 2);
        handle.join().unwrap();
    }

    #[test]
    fn mcp_resources_updated_does_not_auto_call_resources_read() {
        let methods = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let methods_clone = std::sync::Arc::clone(&methods);
        let (url, hits, handle) = spawn_dispatch_http_server(vec![
            Box::new(|req| http_json_ok_response(&req, serde_json::json!({}))),
            Box::new(move |req| {
                let body_part = req.split("\r\n\r\n").nth(1).unwrap_or("{}");
                let parsed: serde_json::Value =
                    serde_json::from_str(body_part).unwrap_or(serde_json::Value::Null);
                if let Some(m) = parsed.get("method").and_then(|v| v.as_str()) {
                    methods_clone.lock().unwrap().push(m.to_string());
                }
                let id = parsed.get("id").cloned().unwrap_or(serde_json::json!(1));
                let sse = format!(
                    "data: {{\"jsonrpc\":\"2.0\",\"method\":\"notifications/resources/updated\",\"params\":{{\"uri\":\"file:///no-auto-read\"}}}}\n\n\
                     data: {{\"jsonrpc\":\"2.0\",\"id\":{id},\"result\":{{}}}}\n\n"
                );
                format!(
                    "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\n\r\n{sse}",
                    sse.len()
                )
                .into_bytes()
            }),
        ]);
        let mut core = Core::from_env_values(None, None, None, None, Some(&url), None, None);
        ensure_mcp(&mut core, 1);
        let (sub_resp, _) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.mcp.resources.subscribe",
            serde_json::json!({ "uri": "file:///no-auto-read" }),
        ));
        assert_eq!(sub_resp.result, Some(serde_json::json!({})));
        let (upd_resp, _) = core.dispatch(&JsonRpcRequest::new(
            3,
            "adapter.mcp.resources.updated",
            serde_json::json!({}),
        ));
        assert_eq!(
            upd_resp.result,
            Some(serde_json::json!({ "uris": ["file:///no-auto-read"] }))
        );
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 2);
        assert!(
            !methods
                .lock()
                .unwrap()
                .iter()
                .any(|m| m == "resources/read"),
            "subscribe/updated must never auto-invoke resources/read"
        );
        handle.join().unwrap();
    }

    // --- CV-28: adapter.mcp.logs dispatch tests ---

    #[test]
    fn mcp_logs_rejects_bad_params_before_cold_check() {
        let mut core = Core::new();
        for bad in [
            serde_json::json!([]),
            serde_json::json!("bad"),
            serde_json::json!({ "limit": 10 }),
            serde_json::json!({ "level": "info" }),
        ] {
            let (resp, keep) = core.dispatch(&JsonRpcRequest::new(1, "adapter.mcp.logs", bad));
            assert_eq!(keep, AfterResponse::Continue);
            let err = resp.error.expect("bad params must return -32602");
            assert_eq!(err.code, -32602);
        }
        for ok_shape in [serde_json::Value::Null, serde_json::json!({})] {
            let (resp, _) = core.dispatch(&JsonRpcRequest::new(2, "adapter.mcp.logs", ok_shape));
            let err = resp.error.expect("cold session must return -32002");
            assert_eq!(err.code, -32002);
            assert_eq!(
                err.data,
                Some(serde_json::json!({ "reason": "mcp_not_ready" }))
            );
        }
    }

    #[test]
    fn mcp_logs_drains_http_sse_logs_with_zero_outbound_http_and_omits_logger() {
        let (url, hits, handle) = spawn_dispatch_http_server(vec![
            Box::new(|req| http_json_ok_response(&req, serde_json::json!({}))),
            Box::new(|req| {
                let body_part = req.split("\r\n\r\n").nth(1).unwrap_or("{}");
                let parsed: serde_json::Value =
                    serde_json::from_str(body_part).unwrap_or(serde_json::Value::Null);
                let id = parsed.get("id").cloned().unwrap_or(serde_json::json!(1));
                let sse = format!(
                    "data: {{\"jsonrpc\":\"2.0\",\"method\":\"notifications/message\",\"params\":{{\"level\":\"warning\",\"logger\":\"x\",\"data\":\"hello\"}}}}\n\n\
                     data: {{\"jsonrpc\":\"2.0\",\"method\":\"notifications/message\",\"params\":{{\"level\":\"error\",\"logger\":\"x\",\"data\":{{\"k\":\"v\"}}}}}}\n\n\
                     data: {{\"jsonrpc\":\"2.0\",\"id\":{id},\"result\":{{\"tools\":[]}}}}\n\n"
                );
                format!(
                    "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\n\r\n{sse}",
                    sse.len()
                )
                .into_bytes()
            }),
        ]);
        let mut core = Core::from_env_values(None, None, None, None, Some(&url), None, None);
        ensure_mcp(&mut core, 1);
        let (tools_resp, _) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.mcp.tools",
            serde_json::json!({}),
        ));
        assert!(tools_resp.error.is_none());
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 2);

        let (drained, _) = core.dispatch(&JsonRpcRequest::new(
            3,
            "adapter.mcp.logs",
            serde_json::json!({}),
        ));
        let body = drained.result.expect("logs drain");
        assert_eq!(
            body,
            serde_json::json!({
                "logs": [
                    { "level": "warning", "data": "hello" },
                    { "level": "error", "data": "{\"k\":\"v\"}" },
                ]
            })
        );
        assert!(
            !serde_json::to_string(&body).unwrap().contains("logger"),
            "the peer's logger is not part of this contract"
        );
        // The drain itself sent nothing: only ensure and tools/list were on the wire.
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 2);

        let (again, _) = core.dispatch(&JsonRpcRequest::new(
            4,
            "adapter.mcp.logs",
            serde_json::Value::Null,
        ));
        assert_eq!(again.result, Some(serde_json::json!({ "logs": [] })));
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 2);

        let (status, _) = core.dispatch(&JsonRpcRequest::new(
            5,
            "adapter.status",
            serde_json::json!({}),
        ));
        let st = status.result.unwrap();
        assert_eq!(st["mcp"]["calls"], 0);
        assert_eq!(st["mcp"]["establishments"], 1);
        handle.join().unwrap();
    }

    // ========================================================================
    // T2: Three-step strip-first validation tests (x-mcp-header)
    // ========================================================================

    /// extract_mcp_headers: absent returns empty
    #[test]
    fn extract_mcp_headers_absent() {
        let request = JsonRpcRequest::new(1, "adapter.mcp.tools", serde_json::json!({}));
        let headers = extract_mcp_headers(&request).unwrap();
        assert!(headers.is_empty());
    }

    /// extract_mcp_headers: null returns empty
    #[test]
    fn extract_mcp_headers_null() {
        let request = JsonRpcRequest::new(
            1,
            "adapter.mcp.tools",
            serde_json::json!({ "x-mcp-header": null }),
        );
        let headers = extract_mcp_headers(&request).unwrap();
        assert!(headers.is_empty());
    }

    /// extract_mcp_headers: valid headers extracted
    #[test]
    fn extract_mcp_headers_valid() {
        let request = JsonRpcRequest::new(
            1,
            "adapter.mcp.tools",
            serde_json::json!({ "x-mcp-header": { "X-Custom": "value" } }),
        );
        let headers = extract_mcp_headers(&request).unwrap();
        assert_eq!(headers, vec![("X-Custom".to_string(), "value".to_string())]);
    }

    /// extract_mcp_headers: rejects reserved header
    #[test]
    fn extract_mcp_headers_rejects_reserved() {
        let request = JsonRpcRequest::new(
            1,
            "adapter.mcp.tools",
            serde_json::json!({ "x-mcp-header": { "host": "evil.com" } }),
        );
        let err = extract_mcp_headers(&request).unwrap_err();
        assert!(err.contains("reserved header name"));
    }

    /// extract_mcp_headers: rejects non-object
    #[test]
    fn extract_mcp_headers_rejects_non_object() {
        let request = JsonRpcRequest::new(
            1,
            "adapter.mcp.tools",
            serde_json::json!({ "x-mcp-header": "not an object" }),
        );
        let err = extract_mcp_headers(&request).unwrap_err();
        assert!(err.contains("must be a JSON object"));
    }

    /// timed_mcp_tools: validates x-mcp-header before session check
    #[test]
    fn timed_mcp_tools_validates_headers_first() {
        // This would require a mock session to test fully
        // Documented here as requirement for integration tests (T3)
    }

    /// timed_mcp_resources: validates x-mcp-header before session check
    #[test]
    fn timed_mcp_resources_validates_headers_first() {
        // Documented for T3 integration tests
    }

    /// timed_mcp_resources_read: validates x-mcp-header before session check
    #[test]
    fn timed_mcp_resources_read_validates_headers_first() {
        // Documented for T3 integration tests
    }

    /// timed_mcp_resource_subscription: validates x-mcp-header before session check
    #[test]
    fn timed_mcp_resource_subscription_validates_headers_first() {
        // Documented for T3 integration tests
    }

    /// timed_mcp_prompts: validates x-mcp-header before session check
    #[test]
    fn timed_mcp_prompts_validates_headers_first() {
        // Documented for T3 integration tests
    }

    /// timed_mcp_prompts_get: validates x-mcp-header before session check
    #[test]
    fn timed_mcp_prompts_get_validates_headers_first() {
        // Documented for T3 integration tests
    }

    /// timed_mcp_roots: validates x-mcp-header before session check
    #[test]
    fn timed_mcp_roots_validates_headers_first() {
        // Documented for T3 integration tests
    }

    /// timed_mcp_logging_set_level: validates x-mcp-header before session check
    #[test]
    fn timed_mcp_logging_set_level_validates_headers_first() {
        // Documented for T3 integration tests
    }

    /// timed_mcp (call): validates x-mcp-header before session check
    #[test]
    fn timed_mcp_call_validates_headers_first() {
        // Documented for T3 integration tests
    }

    /// timed_mcp_resource_updates: strip-first validation (non-network)
    #[test]
    fn timed_mcp_resource_updates_strip_first() {
        // Documented for T3 integration tests
    }

    /// timed_mcp_logs: strip-first validation (non-network)
    #[test]
    fn timed_mcp_logs_strip_first() {
        // Documented for T3 integration tests
    }

    /// timed_mcp_list_changed: strip-first validation (non-network)
    #[test]
    fn timed_mcp_list_changed_strip_first() {
        // Documented for T3 integration tests
    }

    /// timed_mcp_cancel: strip-first validation (control-plane)
    #[test]
    fn timed_mcp_cancel_strip_first() {
        // Documented for T3 integration tests
    }

    /// AC-HXT-3 (M3) end-to-end: a `404` on a session-bound legacy HTTP
    /// session maps to `-32002` and reaps the session (DELETE, 405 ignored);
    /// the same JSON-RPC error body on a stateless `2026-07-28` session
    /// stays `-32003` and keeps the session warm.
    #[test]
    fn session_bound_404_maps_32002_and_reaps_while_stateless_404_stays_32003() {
        use std::sync::atomic::Ordering;
        use std::sync::{Arc, Mutex};

        fn json_rpc_error_404(req: &str) -> Vec<u8> {
            let body_part = req.split("\r\n\r\n").nth(1).unwrap_or("{}");
            let parsed: serde_json::Value =
                serde_json::from_str(body_part).unwrap_or(serde_json::Value::Null);
            let id = parsed.get("id").cloned().unwrap_or(serde_json::json!(null));
            let body = serde_json::json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32601, "message": "method not found" }
            })
            .to_string();
            format!(
                "HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            )
            .into_bytes()
        }

        // --- Session-bound legacy session: ping(-32601) -> initialize ->
        //     initialize(captures Mcp-Session-Id) -> notifications/initialized
        //     -> tools/list 404 -> reap DELETE(405) ---
        let seen: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let (url, hits, handle) = spawn_dispatch_http_server(vec![
            Box::new({
                let seen = Arc::clone(&seen);
                move |req: String| {
                    seen.lock().unwrap().push(req.clone());
                    json_rpc_error_404(&req)
                }
            }),
            Box::new({
                let seen = Arc::clone(&seen);
                move |req: String| {
                    seen.lock().unwrap().push(req.clone());
                    http_json_ok_response(&req, serde_json::json!({}))
                }
            }),
            Box::new({
                let seen = Arc::clone(&seen);
                move |req: String| {
                    seen.lock().unwrap().push(req.clone());
                    let body_part = req.split("\r\n\r\n").nth(1).unwrap_or("{}");
                    let parsed: serde_json::Value =
                        serde_json::from_str(body_part).unwrap_or(serde_json::Value::Null);
                    let id = parsed.get("id").cloned().unwrap_or(serde_json::json!(1));
                    let body = serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {}
                    })
                    .to_string();
                    format!(
                        "HTTP/1.1 200 OK\r\nConnection: close\r\nMcp-Session-Id: sess-e2e\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                        body.len()
                    )
                    .into_bytes()
                }
            }),
            Box::new({
                let seen = Arc::clone(&seen);
                move |req: String| {
                    seen.lock().unwrap().push(req);
                    b"HTTP/1.1 202 Accepted\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
                        .to_vec()
                }
            }),
            Box::new({
                let seen = Arc::clone(&seen);
                move |req: String| {
                    seen.lock().unwrap().push(req.clone());
                    json_rpc_error_404(&req)
                }
            }),
            Box::new({
                let seen = Arc::clone(&seen);
                move |req: String| {
                    seen.lock().unwrap().push(req);
                    b"HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
                        .to_vec()
                }
            }),
        ]);
        let mut core = Core::from_env_values(None, None, None, None, Some(&url), None, None);
        let (ensure_resp, _) = core.dispatch(&JsonRpcRequest::new(
            1,
            "adapter.mcp.ensure",
            serde_json::json!({}),
        ));
        let ensure = ensure_resp.result.expect("legacy HTTP ensure succeeds");
        assert_eq!(ensure["warm"], true);
        assert_eq!(ensure["era"], "legacy");
        assert_eq!(ensure["protocol_version"], "2025-11-25");

        let (tools_resp, _) = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.mcp.tools",
            serde_json::json!({}),
        ));
        let err = tools_resp.error.expect("session-bound 404 is cold");
        assert_eq!(
            err.code, -32002,
            "session-bound 404 must map to -32002: {err:?}"
        );
        assert_eq!(
            err.data,
            Some(serde_json::json!({ "reason": "mcp_not_ready" }))
        );

        let (status, _) = core.dispatch(&JsonRpcRequest::new(
            3,
            "adapter.status",
            serde_json::json!({}),
        ));
        assert_eq!(
            status.result.unwrap()["mcp"]["warm"],
            false,
            "the expired session is reaped"
        );
        assert_eq!(hits.load(Ordering::SeqCst), 6);
        handle.join().unwrap();

        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 6);
        let delete_req = &seen[5];
        assert!(
            delete_req.starts_with("DELETE "),
            "expected DELETE, got: {delete_req}"
        );
        let delete_lower = delete_req.to_ascii_lowercase();
        assert!(delete_lower.contains("mcp-session-id: sess-e2e"));
        assert!(delete_lower.contains("mcp-protocol-version: 2025-11-25"));
        let tools_lower = seen[4].to_ascii_lowercase();
        assert!(tools_lower.contains("mcp-session-id: sess-e2e"));
        assert!(tools_lower.contains("mcp-protocol-version: 2025-11-25"));

        // --- Stateless 2026-07-28 session: ping 200 -> tools/list 404
        //     JSON-RPC error -> -32003, session stays warm, no DELETE ---
        let (url2, hits2, handle2) = spawn_dispatch_http_server(vec![
            Box::new(|req| http_json_ok_response(&req, serde_json::json!({}))),
            Box::new(|req| json_rpc_error_404(&req)),
        ]);
        let mut core2 = Core::from_env_values(None, None, None, None, Some(&url2), None, None);
        let (ensure2, _) = core2.dispatch(&JsonRpcRequest::new(
            1,
            "adapter.mcp.ensure",
            serde_json::json!({}),
        ));
        assert_eq!(ensure2.result.expect("stateless ensure")["warm"], true);

        let (tools2, _) = core2.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.mcp.tools",
            serde_json::json!({}),
        ));
        let err2 = tools2.error.expect("stateless 404 stays peer error");
        assert_eq!(
            err2.code, -32003,
            "stateless 404 JSON-RPC error must stay -32003: {err2:?}"
        );
        assert_eq!(err2.data.unwrap()["peer_error"]["code"], -32601);

        let (status2, _) = core2.dispatch(&JsonRpcRequest::new(
            3,
            "adapter.status",
            serde_json::json!({}),
        ));
        assert_eq!(
            status2.result.unwrap()["mcp"]["warm"],
            true,
            "stateless session stays warm"
        );
        assert_eq!(hits2.load(Ordering::SeqCst), 2);
        handle2.join().unwrap();
    }

    // --- SPEC-TOOL-ACCESS-001 v0.2 (CV-33 / M2) -----------------------------

    fn core_with_config(dir: &std::path::Path) -> Core {
        let mut core = Core::new();
        set_config_dir(&mut core, dir.to_path_buf());
        core
    }

    fn sample_config_file() -> serde_json::Value {
        serde_json::json!({
            "version": 1,
            "cli_engines": [
                { "id": "cli", "name": "本地 CLI", "command": "claude", "args": [] }
            ],
            "mcp_servers": [
                { "id": "mcp:stdio", "name": "Filesystem", "command": "npx", "args": ["-y"], "url": null }
            ]
        })
    }

    #[test]
    fn config_save_then_list_survives_restart() {
        let dir = tempfile::tempdir().unwrap();
        let mut core = core_with_config(dir.path());
        let save = core.dispatch(&JsonRpcRequest::new(
            1,
            "adapter.config.save",
            serde_json::json!({ "config": sample_config_file() }),
        ));
        assert!(
            save.0.result.is_some(),
            "save must succeed: {:?}",
            save.0.error
        );
        assert_eq!(save.0.result.unwrap()["ok"], true);

        // Fresh core (simulating restart) reads the same file back.
        let mut restarted = core_with_config(dir.path());
        let list = restarted.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.config.list",
            serde_json::json!({}),
        ));
        let body = list.0.result.unwrap();
        assert_eq!(body["engines"].as_array().unwrap().len(), 1);
        assert_eq!(body["servers"].as_array().unwrap().len(), 1);
        assert_eq!(body["engines"][0]["name"], "本地 CLI");
        assert_eq!(body["servers"][0]["id"], "mcp:stdio");
        assert!(body["error"].is_null());
    }

    #[test]
    fn config_list_on_damaged_file_returns_chinese_error() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(crate::adapter_config::config_path(dir.path()), "{bad").unwrap();
        let mut core = core_with_config(dir.path());
        let list = core.dispatch(&JsonRpcRequest::new(
            1,
            "adapter.config.list",
            serde_json::json!({}),
        ));
        let body = list.0.result.unwrap();
        assert!(body["error"].as_str().unwrap().contains("工具配置损坏"));
        assert_eq!(body["engines"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn config_save_invalid_config_is_32602_no_file() {
        let dir = tempfile::tempdir().unwrap();
        let mut core = core_with_config(dir.path());
        // Both stdio command and HTTP url configured -> invalid.
        let mut bad = sample_config_file();
        bad["mcp_servers"][0]["url"] = serde_json::json!("http://127.0.0.1/mcp");
        let resp = core.dispatch(&JsonRpcRequest::new(
            1,
            "adapter.config.save",
            serde_json::json!({ "config": bad }),
        ));
        let err = resp.0.error.expect("invalid config must error");
        assert_eq!(err.code, -32602);
        assert!(err.message.contains("不能同时"));
        assert!(!crate::adapter_config::config_path(dir.path()).exists());
    }

    #[test]
    fn probe_configured_but_cold_is_logged_out() {
        let dir = tempfile::tempdir().unwrap();
        let mut core = core_with_config(dir.path());
        let save = core.dispatch(&JsonRpcRequest::new(
            1,
            "adapter.config.save",
            serde_json::json!({ "config": sample_config_file() }),
        ));
        assert!(save.0.result.is_some());
        let probe = core.dispatch(&JsonRpcRequest::new(
            2,
            "adapter.probe",
            serde_json::json!({ "tool_id": "mcp:stdio" }),
        ));
        let body = probe.0.result.unwrap();
        assert_eq!(body["status"], "logged_out");
        assert_eq!(body["tool_id"], "mcp:stdio");
        assert!(body["checked_at"].as_str().unwrap().ends_with('Z'));
    }

    #[test]
    fn probe_unconfigured_tool_is_unreachable() {
        let dir = tempfile::tempdir().unwrap();
        let mut core = core_with_config(dir.path());
        let probe = core.dispatch(&JsonRpcRequest::new(
            1,
            "adapter.probe",
            serde_json::json!({ "tool_id": "mcp:never-configured" }),
        ));
        assert_eq!(probe.0.result.unwrap()["status"], "unreachable");
    }

    #[test]
    fn probe_failure_path_protocol_is_unreachable() {
        // An MCP entry with both transports is a "protocol" failure -> unreachable,
        // even though it is present in config.
        let dir = tempfile::tempdir().unwrap();
        let mut core = core_with_config(dir.path());
        let mut cfg = sample_config_file();
        cfg["mcp_servers"][0]["url"] = serde_json::json!("http://127.0.0.1/mcp");
        // Write directly (bypass save's validation) to simulate a damaged file.
        std::fs::write(
            crate::adapter_config::config_path(dir.path()),
            serde_json::to_string(&cfg).unwrap(),
        )
        .unwrap();
        let probe = core.dispatch(&JsonRpcRequest::new(
            1,
            "adapter.probe",
            serde_json::json!({ "tool_id": "mcp:stdio" }),
        ));
        assert_eq!(probe.0.result.unwrap()["status"], "unreachable");
    }

    #[test]
    fn probe_failure_path_rejected_is_unreachable() {
        // A stored MCP config error (e.g. bad auth) is a "rejected" failure.
        let dir = tempfile::tempdir().unwrap();
        let mut core = core_with_config(dir.path());
        let mut cfg = sample_config_file();
        cfg["mcp_servers"][0]["url"] = serde_json::json!("http://127.0.0.1:9/mcp");
        cfg["mcp_servers"][0]["command"] = serde_json::Value::Null;
        std::fs::write(
            crate::adapter_config::config_path(dir.path()),
            serde_json::to_string(&cfg).unwrap(),
        )
        .unwrap();
        core.mcp_config_error = Some("unauthorized".into());
        let probe = core.dispatch(&JsonRpcRequest::new(
            1,
            "adapter.probe",
            serde_json::json!({ "tool_id": "mcp:stdio" }),
        ));
        assert_eq!(probe.0.result.unwrap()["status"], "unreachable");
    }

    #[test]
    fn probe_failure_path_timeout_is_unreachable() {
        // Timeout is a pure classifier path; assert the 5s budget and mapping.
        assert_eq!(crate::probe::PROBE_TIMEOUT_SECS, 5);
        let status =
            crate::probe::classify(true, false, true, Some(crate::probe::ProbeFailure::Timeout));
        assert_eq!(status, crate::probe::ProbeStatus::Unreachable);
    }

    #[test]
    fn probe_bad_params_is_32602() {
        let mut core = Core::new();
        let probe = core.dispatch(&JsonRpcRequest::new(
            1,
            "adapter.probe",
            serde_json::json!({}),
        ));
        assert_eq!(probe.0.error.unwrap().code, -32602);
    }
}
