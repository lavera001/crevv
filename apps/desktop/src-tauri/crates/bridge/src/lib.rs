//! Local UDS bridge for the Crevv desktop shell.
//!
//! Responsible for reaching the resident `crevv-core` over a Unix domain
//! socket with newline-delimited JSON-RPC: computing the data root and socket
//! path, reusing an already-running core, spawning one with an explicit
//! `--socket` when none answers, forwarding the shell's fixed method set, and
//! shutting the core down on window close.
//!
//! Not responsible for windows, UI state, or adapter session internals. It
//! opens no network listener: the only wire it touches is a local UDS.
//!
//! Exists so the Tauri host stays a thin forwarder and so all bridge behavior
//! stays testable in headless environments.

mod uds_client;

use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

pub use crevv_core::external_url::{
    validate_external_url, ExternalUrlRejected, BLUESKY_APP_PASSWORDS_URL, DEVTO_API_KEYS_URL,
    DISCORD_DEV_PORTAL_URL, DISCORD_WEBHOOK_GUIDE_URL, FARCASTER_NEYNAR_URL, HASHNODE_TOKENS_URL,
    MEDIUM_IMPORT_URL, NOSTR_GUIDE_URL, SLACK_APPS_URL, TELEGRAM_BOTFATHER_URL, TUMBLR_APPS_URL,
    TUMBLR_OAUTH2_AUTHORIZE_URL, X_DEVELOPER_CONSOLE_URL, X_OAUTH2_AUTHORIZE_URL,
    X_OAUTH2_CALLBACK_PORT, X_OAUTH2_REDIRECT_URI,
};
pub use uds_client::{BridgeClient, BridgeError, DEFAULT_READ_TIMEOUT};

/// The one JSON-RPC method set the desktop shell speaks to the core.
pub const BRIDGE_METHODS: [&str; 42] = [
    "ping",
    "adapter.status",
    "adapter.mcp.ensure",
    "adapter.mcp.tools",
    "adapter.mcp.list_changed",
    "adapter.probe",
    "adapter.config.list",
    "adapter.config.save",
    "shutdown",
    "draft.generate",
    "draft.cancel",
    "draft.status",
    "draft.progress",
    "draft.list",
    "draft.read",
    "draft.save",
    "draft.create",
    "draft.delete",
    "engine.list",
    "engine.cli.scan",
    "engine.cli.install.start",
    "engine.cli.install.poll",
    "engine.cli.install.cancel",
    "engine.cli.install.current",
    "engine.cli.models",
    "engine.ollama_local.probe",
    "engine.test_cli",
    "engine.cli.login.start",
    "engine.cli.login.poll",
    "engine.cli.login.input",
    "engine.cli.login.cancel",
    "engine.cli.login.probe",
    "engine.set_active",
    "engine.config.save",
    "engine.config.delete",
    "engine.secret.set",
    "engine.secret.unlock",
    "engine.secret.delete",
    "marketing.calendar.list",
    // Video generation boundary.
    "plugin.video_gen",
    "plugin.video_gen.status",
    "plugin.video_gen.cancel",
];

/// Readable hint for a JSON-RPC error code, rendered by the UI.
///
/// `-32602` invalid params, `-32002` MCP session not ready, `-32003` MCP
/// peer protocol error; `-32000`/`-32004` are the bridge's own transport
/// failure families; `-32005` probe failed/unauthorized (SPEC-TOOL-ACCESS-001,
/// probe only). `-32001` is method-aware (SPEC-CREATE-DRAFT-001 §3.4): the
/// same "not found / not configured" code means different things per method
/// face, so callers pass the originating method; `None` method keeps the
/// adapter-era wording. Unknown codes return `None` and the raw message shows.
pub fn error_hint(code: i64, method: Option<&str>) -> Option<&'static str> {
    match code {
        -32602 => Some("Invalid parameters: check request fields"),
        -32001 => match method {
            Some("draft.generate") => Some("Engine not configured or invalid request"),
            Some("draft.cancel") => Some("Request ID is invalid or already finished"),
            Some("draft.status") | Some("draft.progress") => Some("Request ID is invalid or expired"),
            Some("draft.read") | Some("draft.save") | Some("draft.delete") => Some("Draft not found"),
            Some("engine.secret.set") => Some("Configure the engine first"),
            Some("engine.secret.unlock") => Some("No secret file found for this engine; configure an API key in Settings"),
            Some("plugin.video_gen")
            | Some("plugin.video_gen.status")
            | Some("plugin.video_gen.cancel") => {
                Some("Engine not configured, or check model/API key")
            }
            _ => Some("CLI is not ready: connect it on the Tools page first"),
        },
        -32002 => Some("MCP session is not ready: connect it on the Tools page first"),
        -32003 => Some("MCP peer protocol error: check peer response details"),
        -32000 => Some("Core request failed: retry or restart the core"),
        -32004 => Some("Crevv is restarting. Please retry in a moment."),
        -32005 => Some("Tool probe failed: check configuration or connect on the Tools page"),
        _ => None,
    }
}

/// One forwarded result for the UI: either the core's `result` value or a
/// structured error the host serializes verbatim.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(untagged)]
pub enum BridgeResponse {
    Ok {
        ok: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        result: Option<serde_json::Value>,
    },
    Err {
        ok: bool,
        code: i64,
        message: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        data: Option<serde_json::Value>,
    },
}

impl BridgeResponse {
    fn from_response(response: &crevv_ipc::JsonRpcResponse) -> Self {
        if let Some(error) = &response.error {
            BridgeResponse::Err {
                ok: false,
                code: error.code,
                message: error.message.clone(),
                data: error.data.clone(),
            }
        } else {
            BridgeResponse::Ok {
                ok: true,
                result: response.result.clone(),
            }
        }
    }

    fn from_error(error: &BridgeError) -> Self {
        BridgeResponse::Err {
            ok: false,
            code: error.code(),
            message: error.to_string(),
            data: None,
        }
    }
}

/// Where desktop-shell data lives. D7: the base is always `$HOME/.crevv`;
/// the build's `dev-data` feature picks `crevv` (everyday use) or `crevv-dev`
/// (development) underneath it, exactly like a core build of the same
/// configuration.
fn data_roots() -> crevv_store::DataRoots {
    let base = match std::env::var_os("HOME") {
        Some(home) => PathBuf::from(home).join(".crevv"),
        None => PathBuf::from(".crevv"),
    };
    crevv_store::DataRoots::under(base)
}

/// Socket path for this build's data layout, via the core's own exported
/// `socket_path` so the shell can never drift from the core's convention.
pub fn bridge_socket_path() -> PathBuf {
    let layout = crevv_core::open_layout(&data_roots());
    crevv_core::socket_path(&layout)
}

/// How a core binary is located when the shell must spawn one.
pub trait CoreBinaryLocator: Send + Sync {
    fn core_binary_path(&self) -> Option<PathBuf>;
}

/// Looks next to the running shell executable, then in `$PATH`.
pub struct DefaultCoreLocator;

impl CoreBinaryLocator for DefaultCoreLocator {
    fn core_binary_path(&self) -> Option<PathBuf> {
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                let candidate = dir.join("crevv-core");
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
        which_crevv_core()
    }
}

fn which_crevv_core() -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|dir| dir.join("crevv-core"))
        .find(|candidate| candidate.is_file())
}

/// Ensure a resident core is reachable at this build's socket path.
///
/// Probes with `ping` first: an existing instance answers and is reused, and
/// nothing is spawned. Only when no instance answers does the bridge spawn
/// `crevv-core --socket <path>`. This ordering exists because binding the
/// socket silently removes a stale file, which would otherwise clobber a
/// running core's socket.
pub fn ensure_core_responding() -> Result<SpawnReport, BridgeError> {
    ensure_core_responding_with(&DefaultCoreLocator)
}

/// Same behavior with an injectable core-binary locator (used by tests).
/// Whether this shell process spawned the core it is talking to. Only a
/// self-spawned core may be shut down on window close; a pre-existing core
/// belongs to whoever started it and must survive the shell.
static SPAWNED_BY_SHELL: AtomicBool = AtomicBool::new(false);

static ENSURE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
pub fn ensure_core_responding_with(
    locator: &dyn CoreBinaryLocator,
) -> Result<SpawnReport, BridgeError> {
    // Single-flight: concurrent launch/watchdog/forward callers share one spawn.
    let _guard = ENSURE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let socket = bridge_socket_path();
    // A failed connect (no socket file, stale socket, refused) means no
    // core is answering: fall through to spawning instead of giving up.
    let reused = match BridgeClient::connect(&socket) {
        Ok(mut client) => client.call("ping", serde_json::json!({})).is_ok(),
        Err(_) => false,
    };
    if reused {
        // Do not clear ownership here: a second ensure after our own spawn
        // also lands in this branch, and the core is still ours to stop.
        return Ok(SpawnReport::reused_existing(socket));
    }
    let binary = locator
        .core_binary_path()
        .ok_or(BridgeError::CoreBinaryNotFound)?;
    spawn_core(&binary, &socket)?;
    // Claim ownership immediately, before the readiness wait: closing the
    // window during the wait must still stop the core we just spawned.
    SPAWNED_BY_SHELL.store(true, Ordering::SeqCst);
    wait_for_core(&socket)?;
    Ok(SpawnReport::spawned(socket, binary))
}

/// Whether the last `ensure_core_responding` spawned a core or reused one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpawnReport {
    pub socket_path: PathBuf,
    pub spawned: bool,
    pub binary_path: Option<PathBuf>,
}

impl SpawnReport {
    fn reused_existing(socket_path: PathBuf) -> Self {
        Self {
            socket_path,
            spawned: false,
            binary_path: None,
        }
    }

    fn spawned(socket_path: PathBuf, binary_path: PathBuf) -> Self {
        Self {
            socket_path,
            spawned: true,
            binary_path: Some(binary_path),
        }
    }
}

/// Spawn `crevv-core` with an explicit `--socket`. The core binary's
/// `temp_dir()` default is never relied on.
fn spawn_core(binary: &std::path::Path, socket: &std::path::Path) -> Result<(), BridgeError> {
    let mut cmd = Command::new(binary);
    cmd.arg("--socket").arg(socket);
    // Spawned core must see the same toolchain dirs scan uses (GUI PATH is minimal).
    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
        let mut paths = crevv_ipc::well_known_toolchain_bins(&home);
        if let Some(existing) = std::env::var_os("PATH") {
            paths.extend(std::env::split_paths(&existing));
        }
        if let Ok(joined) = std::env::join_paths(paths) { cmd.env("PATH", joined); }
    }
    cmd.spawn()
        .map(|_| ())
        .map_err(|source| BridgeError::SpawnFailed {
            binary: binary.to_path_buf(),
            source,
        })
}

/// Poll until the freshly spawned core answers `ping`.
fn wait_for_core(socket: &std::path::Path) -> Result<(), BridgeError> {
    let deadline = std::time::Instant::now() + Duration::from_secs(30);
    let mut last_err = None;
    while std::time::Instant::now() < deadline {
        match BridgeClient::connect(socket) {
            Ok(mut client) => {
                if client.call("ping", serde_json::json!({})).is_ok() {
                    return Ok(());
                }
            }
            Err(err) => last_err = Some(err),
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    Err(BridgeError::CoreDidNotStart {
        detail: last_err
            .map(|err| err.to_string())
            .unwrap_or_else(|| "no answer before deadline".into()),
    })
}

/// Forward one shell method to the resident core.
fn forward(method: &str, params: serde_json::Value) -> BridgeResponse {
    let socket = bridge_socket_path();
    let first = BridgeClient::connect(&socket)
        .and_then(|mut client| client.call(method, params.clone()));
    match first {
        Ok(response) => BridgeResponse::from_response(&response),
        // Unreachable = connect failed inside call(), request never sent:
        // respawn (takeover, single-flight) and send once. Any other error
        // may mean the request was sent; never auto-retry those.
        Err(BridgeError::Unreachable { .. }) if method != "shutdown" => {
            match ensure_core_responding() {
                Ok(_) => match BridgeClient::connect(&socket)
                    .and_then(|mut client| client.call(method, params)) {
                    Ok(response) => BridgeResponse::from_response(&response),
                    Err(error) => BridgeResponse::from_error(&error),
                },
                Err(error) => BridgeResponse::from_error(&error),
            }
        }
        Err(error) => BridgeResponse::from_error(&error),
    }
}

/// UI entry points. Each is a fixed method forward; the Tauri host commands
/// call exactly these.
pub fn ping() -> BridgeResponse {
    forward("ping", serde_json::json!({}))
}

pub fn adapter_status() -> BridgeResponse {
    forward("adapter.status", serde_json::json!({}))
}

pub fn adapter_mcp_ensure() -> BridgeResponse {
    forward("adapter.mcp.ensure", serde_json::json!({}))
}

pub fn adapter_mcp_tools(cursor: Option<String>) -> BridgeResponse {
    let params = match cursor {
        Some(cursor) => serde_json::json!({ "cursor": cursor }),
        None => serde_json::json!({}),
    };
    forward("adapter.mcp.tools", params)
}

pub fn adapter_mcp_list_changed() -> BridgeResponse {
    forward("adapter.mcp.list_changed", serde_json::json!({}))
}

/// Probe one configured tool: `{ status, checked_at, tool_id }`.
pub fn adapter_probe(tool_id: &str) -> BridgeResponse {
    forward("adapter.probe", serde_json::json!({ "tool_id": tool_id }))
}

/// List configured CLI engines and MCP servers (with warm state).
pub fn adapter_config_list() -> BridgeResponse {
    forward("adapter.config.list", serde_json::json!({}))
}

/// Persist an adapter config document.
pub fn adapter_config_save(config: serde_json::Value) -> BridgeResponse {
    forward("adapter.config.save", serde_json::json!({ "config": config }))
}

/// Ask the resident core to exit so closing the window leaves no orphan.
/// Only a core this shell spawned is shut down; a reused pre-existing core
/// is left running for its owner.
pub fn shutdown() -> BridgeResponse {
    if !SPAWNED_BY_SHELL.swap(false, Ordering::SeqCst) {
        return BridgeResponse::Ok {
            ok: true,
            result: Some(serde_json::json!({ "shutdown": "skipped-reused-core" })),
        };
    }
    forward("shutdown", serde_json::json!({}))
}

// --- M3 draft/engine surface (SPEC-CREATE-DRAFT-001 §3.3). Thin forwards
// only: params pass through verbatim so the frozen wire shapes live in one
// place (the core's dispatch structs), never re-shaped per layer.

/// Start one generation; the ack (`request_id`/`draft_id`/`attempt_id`)
/// returns immediately and frames arrive via `draft.progress`.
pub fn draft_generate(params: serde_json::Value) -> BridgeResponse {
    forward("draft.generate", params)
}

/// Cancel an in-flight or finished attempt; idempotent per the core.
pub fn draft_cancel(params: serde_json::Value) -> BridgeResponse {
    forward("draft.cancel", params)
}

/// Current terminal/prefix state of one attempt.
pub fn draft_status(params: serde_json::Value) -> BridgeResponse {
    forward("draft.status", params)
}

/// Pull-drain the bounded frame queue for one attempt.
pub fn draft_progress(params: serde_json::Value) -> BridgeResponse {
    forward("draft.progress", params)
}

/// One page of the local draft store (oldest first).
pub fn draft_list(params: serde_json::Value) -> BridgeResponse {
    forward("draft.list", params)
}

/// Full text + metadata of one draft.
pub fn draft_read(params: serde_json::Value) -> BridgeResponse {
    forward("draft.read", params)
}

/// Overwrite draft text with optional `updated_at` CAS.
pub fn draft_save(params: serde_json::Value) -> BridgeResponse {
    forward("draft.save", params)
}

/// Create a manual (non-generated) succeeded draft row.
pub fn draft_create(params: serde_json::Value) -> BridgeResponse {
    forward("draft.create", params)
}

/// Physical delete of one draft.
pub fn draft_delete(params: serde_json::Value) -> BridgeResponse {
    forward("draft.delete", params)
}

/// Configured CLI/api engines; zero key material in the response.
pub fn engine_list() -> BridgeResponse {
    forward("engine.list", serde_json::json!({}))
}

/// Read-only scan of the canonical CLI catalog with concurrent `--version` probes.
pub fn engine_cli_scan(params: serde_json::Value) -> BridgeResponse {
    forward("engine.cli.scan", params)
}

/// CV-140 click-to-install forwards (params verbatim; core enforces
/// cli_id-only and the InstallSpec allowlist).
pub fn engine_cli_install_start(params: serde_json::Value) -> BridgeResponse {
    forward("engine.cli.install.start", params)
}

pub fn engine_cli_install_poll(params: serde_json::Value) -> BridgeResponse {
    forward("engine.cli.install.poll", params)
}

pub fn engine_cli_install_cancel(params: serde_json::Value) -> BridgeResponse {
    forward("engine.cli.install.cancel", params)
}

pub fn engine_cli_install_current(params: serde_json::Value) -> BridgeResponse {
    forward("engine.cli.install.current", params)
}

/// Refresh available model IDs for a local CLI, falling back to its built-in list.
pub fn engine_cli_models(params: serde_json::Value) -> BridgeResponse {
    forward("engine.cli.models", params)
}

/// CV-141: probe a local Ollama for its real installed models (loopback only).
pub fn engine_ollama_local_probe(params: serde_json::Value) -> BridgeResponse {
    forward("engine.ollama_local.probe", params)
}

/// Send a short real connection-test prompt to a local CLI.
pub fn engine_test_cli(params: serde_json::Value) -> BridgeResponse {
    forward("engine.test_cli", params)
}

/// Start the CLI's own verified sign-in in an embedded PTY session.
pub fn engine_cli_login_start(params: serde_json::Value) -> BridgeResponse {
    forward("engine.cli.login.start", params)
}

/// Poll streamed sign-in output, state, and live probe verdict.
pub fn engine_cli_login_poll(params: serde_json::Value) -> BridgeResponse {
    forward("engine.cli.login.poll", params)
}

/// Forward panel input to the sign-in process (never stored).
pub fn engine_cli_login_input(params: serde_json::Value) -> BridgeResponse {
    forward("engine.cli.login.input", params)
}

/// Cancel a sign-in session and its process tree.
pub fn engine_cli_login_cancel(params: serde_json::Value) -> BridgeResponse {
    forward("engine.cli.login.cancel", params)
}

/// Live sign-in state via the CLI's own status command.
pub fn engine_cli_login_probe(params: serde_json::Value) -> BridgeResponse {
    forward("engine.cli.login.probe", params)
}

/// Persist the single active local CLI without rewriting command, args, or model.
pub fn engine_set_active(params: serde_json::Value) -> BridgeResponse {
    forward("engine.set_active", params)
}

/// Validate + persist one engine entry (CLI command or api baseURL/model).
pub fn engine_config_save(params: serde_json::Value) -> BridgeResponse {
    forward("engine.config.save", params)
}

/// Idempotent deletion of one engine entry and its local secret key file.
pub fn engine_config_delete(params: serde_json::Value) -> BridgeResponse {
    forward("engine.config.delete", params)
}

/// Write-only api key path: encrypt + store, response `{"stored": true}`.
pub fn engine_secret_set(params: serde_json::Value) -> BridgeResponse {
    forward("engine.secret.set", params)
}

/// Unlock an encrypted api key in core process memory; response `{"unlocked": true}`.
pub fn engine_secret_unlock(params: serde_json::Value) -> BridgeResponse {
    forward("engine.secret.unlock", params)
}

/// CV-129: delete a stored key (per-CLI or BYOK); response `{"deleted": bool}`.
pub fn engine_secret_delete(params: serde_json::Value) -> BridgeResponse {
    forward("engine.secret.delete", params)
}

// --- CV-70 video generation forwards (ADR-5) -----------------------------
// Thin forwards only. Params travel verbatim (closed whitelist enforced in
// core); no key field ever crosses this face (AC-V-4).

/// Start one video generation (idempotent by `idempotency_key`).
pub fn plugin_video_gen(params: serde_json::Value) -> BridgeResponse {
    forward("plugin.video_gen", params)
}

/// Poll progress / read result of one video call.
pub fn plugin_video_gen_status(params: serde_json::Value) -> BridgeResponse {
    forward("plugin.video_gen.status", params)
}

/// Cancel one video call (idempotent); reports `provider_inflight`.
pub fn plugin_video_gen_cancel(params: serde_json::Value) -> BridgeResponse {
    forward("plugin.video_gen.cancel", params)
}

// --- M4 social/publish forwards (CV-68, plan §6.3(b)) ---------------------
// Proposed names only: owner review / M2 protocol freeze still required.
// No dedicated error code is introduced; a publish failure keeps its
// classification in `data.kind` on the existing BridgeResponse error shape.

pub fn social_platforms() -> BridgeResponse {
    forward("social.platforms", serde_json::json!({}))
}

pub fn social_connect(params: serde_json::Value) -> BridgeResponse {
    forward("social.connect", params)
}

pub fn social_status(params: serde_json::Value) -> BridgeResponse {
    forward("social.status", params)
}

pub fn social_disconnect(params: serde_json::Value) -> BridgeResponse {
    forward("social.disconnect", params)
}

pub fn social_probe_permissions(params: serde_json::Value) -> BridgeResponse {
    forward("social.probe_permissions", params)
}

pub fn social_oauth2_start(params: serde_json::Value) -> BridgeResponse {
    forward("social.oauth2.start", params)
}

pub fn social_oauth2_poll(params: serde_json::Value) -> BridgeResponse {
    forward("social.oauth2.poll", params)
}

pub fn social_oauth2_cancel(params: serde_json::Value) -> BridgeResponse {
    forward("social.oauth2.cancel", params)
}

pub fn social_x_oauth2_start(params: serde_json::Value) -> BridgeResponse {
    forward("social.x.oauth2.start", params)
}

pub fn social_x_oauth2_poll(params: serde_json::Value) -> BridgeResponse {
    forward("social.x.oauth2.poll", params)
}

pub fn social_x_oauth2_cancel(params: serde_json::Value) -> BridgeResponse {
    forward("social.x.oauth2.cancel", params)
}

pub fn publish_preflight(params: serde_json::Value) -> BridgeResponse {
    forward("publish.preflight", params)
}

pub fn publish_post(params: serde_json::Value) -> BridgeResponse {
    forward("publish.post", params)
}

pub fn publish_resolve_unknown(params: serde_json::Value) -> BridgeResponse {
    forward("publish.resolve_unknown", params)
}

pub fn publish_test_post(params: serde_json::Value) -> BridgeResponse {
    forward("publish.test_post", params)
}

pub fn publish_history(params: serde_json::Value) -> BridgeResponse {
    forward("publish.history", params)
}

// --- Backup forwards (export / import / reset) ----------------------------
// Kept outside the fixed BRIDGE_METHODS list (same as workbench.* / social.*).

pub fn backup_export(params: serde_json::Value) -> BridgeResponse {
    forward("backup.export", params)
}

pub fn backup_import(params: serde_json::Value) -> BridgeResponse {
    forward("backup.import", params)
}

pub fn backup_reset(params: serde_json::Value) -> BridgeResponse {
    forward("backup.reset", params)
}

/// Read-only marketing calendar events for one year, filtered by region.
pub fn marketing_calendar_list(params: serde_json::Value) -> BridgeResponse {
    forward("marketing.calendar.list", params)
}

// --- Media provider, secret, artifact & host-script forwards --------------
// Kept outside the fixed 42-method BRIDGE_METHODS contract (same as workbench.*
// / social.* / backup.*).

pub fn media_provider_list() -> BridgeResponse {
    forward("media.provider.list", serde_json::json!({}))
}

pub fn media_provider_save(params: serde_json::Value) -> BridgeResponse {
    forward("media.provider.save", params)
}

pub fn media_provider_delete(params: serde_json::Value) -> BridgeResponse {
    forward("media.provider.delete", params)
}

pub fn media_secret_set(params: serde_json::Value) -> BridgeResponse {
    forward("media.secret.set", params)
}

pub fn media_secret_unlock(params: serde_json::Value) -> BridgeResponse {
    forward("media.secret.unlock", params)
}

pub fn artifact_read(params: serde_json::Value) -> BridgeResponse {
    forward("artifact.read", params)
}

pub fn plugin_host_script_run(params: serde_json::Value) -> BridgeResponse {
    forward("plugin.host_script.run", params)
}

/// Response returned by the restricted `crevv-artifact://` protocol handler.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArtifactHttpResponse {
    pub status: u16,
    pub content_type: String,
    pub content_range: Option<String>,
    pub accept_ranges: bool,
    pub body: Vec<u8>,
}

/// Data root directory for this build (used by the custom artifact protocol).
pub fn bridge_data_root() -> PathBuf {
    crevv_core::open_layout(&data_roots()).root().to_path_buf()
}

/// Serve a registered local media artifact with strict containment and HTTP
/// Range (`206 Partial Content`) support.
/// Rejects unknown ids, `..`, path separators, and symlinks outside the
/// artifacts root.
pub fn serve_artifact_request(
    data_root: &std::path::Path,
    artifact_id: &str,
    range_header: Option<&str>,
) -> ArtifactHttpResponse {
    use std::io::{Read, Seek, SeekFrom};
    let clean = artifact_id.trim().trim_start_matches('/');
    let (entry, path) = match crevv_core::draft::media::resolve_artifact_path(data_root, clean) {
        Ok(pair) => pair,
        Err(err) => {
            let status = match err.kind {
                crevv_core::draft::media::ArtifactPathErrorKind::Invalid
                | crevv_core::draft::media::ArtifactPathErrorKind::OutOfBounds => 403,
                crevv_core::draft::media::ArtifactPathErrorKind::NotFound => 404,
            };
            return ArtifactHttpResponse {
                status,
                content_type: "text/plain; charset=utf-8".into(),
                content_range: None,
                accept_ranges: false,
                body: err.message.into_bytes(),
            };
        }
    };
    let mut file = match std::fs::File::open(&path) {
        Ok(f) => f,
        Err(_) => {
            return ArtifactHttpResponse {
                status: 404,
                content_type: "text/plain; charset=utf-8".into(),
                content_range: None,
                accept_ranges: false,
                body: b"artifact missing".to_vec(),
            };
        }
    };
    let total_len = match file.metadata() {
        Ok(m) => m.len(),
        Err(_) => {
            return ArtifactHttpResponse {
                status: 500,
                content_type: "text/plain; charset=utf-8".into(),
                content_range: None,
                accept_ranges: false,
                body: b"metadata error".to_vec(),
            };
        }
    };
    if let Some(range) = range_header.and_then(|r| parse_byte_range(r, total_len)) {
        let (start, end) = range;
        let len = (end - start + 1) as usize;
        if file.seek(SeekFrom::Start(start)).is_err() {
            return ArtifactHttpResponse {
                status: 416,
                content_type: "text/plain; charset=utf-8".into(),
                content_range: Some(format!("bytes */{total_len}")),
                accept_ranges: true,
                body: Vec::new(),
            };
        }
        let mut buf = vec![0u8; len];
        if file.read_exact(&mut buf).is_err() {
            return ArtifactHttpResponse {
                status: 500,
                content_type: "text/plain; charset=utf-8".into(),
                content_range: None,
                accept_ranges: true,
                body: Vec::new(),
            };
        }
        return ArtifactHttpResponse {
            status: 206,
            content_type: entry.mime,
            content_range: Some(format!("bytes {start}-{end}/{total_len}")),
            accept_ranges: true,
            body: buf,
        };
    }
    if range_header.is_some() {
        return ArtifactHttpResponse {
            status: 416,
            content_type: "text/plain; charset=utf-8".into(),
            content_range: Some(format!("bytes */{total_len}")),
            accept_ranges: true,
            body: Vec::new(),
        };
    }
    let mut buf = Vec::with_capacity(total_len.min(16 * 1024 * 1024) as usize);
    if file.read_to_end(&mut buf).is_err() {
        return ArtifactHttpResponse {
            status: 500,
            content_type: "text/plain; charset=utf-8".into(),
            content_range: None,
            accept_ranges: false,
            body: b"read error".to_vec(),
        };
    }
    ArtifactHttpResponse {
        status: 200,
        content_type: entry.mime,
        content_range: None,
        accept_ranges: true,
        body: buf,
    }
}

fn parse_byte_range(header: &str, total_len: u64) -> Option<(u64, u64)> {
    if total_len == 0 {
        return None;
    }
    let spec = header.trim().strip_prefix("bytes=")?;
    let first = spec.split(',').next()?.trim();
    let (start_s, end_s) = first.split_once('-')?;
    if start_s.is_empty() {
        let suffix: u64 = end_s.parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = total_len.saturating_sub(suffix);
        return Some((start, total_len - 1));
    }
    let start: u64 = start_s.parse().ok()?;
    if start >= total_len {
        return None;
    }
    let end = if end_s.is_empty() {
        total_len - 1
    } else {
        end_s.parse::<u64>().ok()?.min(total_len - 1)
    };
    if end < start {
        return None;
    }
    Some((start, end))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn method_set_is_the_fixed_shell_surface() {
        assert_eq!(BRIDGE_METHODS.len(), 42);
        assert_eq!(
            BRIDGE_METHODS,
            [
                "ping",
                "adapter.status",
                "adapter.mcp.ensure",
                "adapter.mcp.tools",
                "adapter.mcp.list_changed",
                "adapter.probe",
                "adapter.config.list",
                "adapter.config.save",
                "shutdown",
                "draft.generate",
                "draft.cancel",
                "draft.status",
                "draft.progress",
                "draft.list",
                "draft.read",
                "draft.save",
                "draft.create",
                "draft.delete",
                "engine.list",
                "engine.cli.scan",
                "engine.cli.install.start",
                "engine.cli.install.poll",
                "engine.cli.install.cancel",
                "engine.cli.install.current",
                "engine.cli.models",
                "engine.ollama_local.probe",
                "engine.test_cli",
                "engine.cli.login.start",
                "engine.cli.login.poll",
                "engine.cli.login.input",
                "engine.cli.login.cancel",
                "engine.cli.login.probe",
                "engine.set_active",
                "engine.config.save",
                "engine.config.delete",
                "engine.secret.set",
                "engine.secret.unlock",
                "engine.secret.delete",
                "marketing.calendar.list",
                "plugin.video_gen",
                "plugin.video_gen.status",
                "plugin.video_gen.cancel"
            ]
        );
    }

    #[test]
    fn data_roots_base_is_home_dot_crevv() {
        // Not touching the real directory: this only inspects the computed
        // base string shape.
        let base = match std::env::var_os("HOME") {
            Some(home) => PathBuf::from(home).join(".crevv"),
            None => PathBuf::from(".crevv"),
        };
        assert!(base.ends_with(".crevv"));
        let roots = crevv_store::DataRoots::under(base);
        let layout = crevv_core::open_layout(&roots);
        assert!(layout
            .root()
            .ends_with(crevv_core::build_data_profile().dir_name()));
    }

    #[test]
    fn bridge_response_maps_error_objects_with_code_and_data() {
        let response = crevv_ipc::JsonRpcResponse {
            jsonrpc: "2.0".into(),
            id: 1,
            result: None,
            error: Some(crevv_ipc::JsonRpcErrorObject::with_data(
                -32002,
                "mcp session has not completed handshake",
                serde_json::json!({ "reason": "mcp_not_ready" }),
            )),
        };
        match BridgeResponse::from_response(&response) {
            BridgeResponse::Err {
                ok,
                code,
                message,
                data,
            } => {
                assert!(!ok);
                assert_eq!(code, -32002);
                assert_eq!(message, "mcp session has not completed handshake");
                assert_eq!(data, Some(serde_json::json!({ "reason": "mcp_not_ready" })));
            }
            _ => panic!("expected Err variant"),
        }
    }

    #[test]
    fn bridge_response_maps_success_results() {
        let response = crevv_ipc::JsonRpcResponse {
            jsonrpc: "2.0".into(),
            id: 1,
            result: Some(serde_json::json!({ "ok": true })),
            error: None,
        };
        match BridgeResponse::from_response(&response) {
            BridgeResponse::Ok { ok, result } => {
                assert!(ok);
                assert_eq!(result, Some(serde_json::json!({ "ok": true })));
            }
            _ => panic!("expected Ok variant"),
        }
    }

    #[test]
    fn error_codes_map_to_readable_chinese_hints() {
        for (code, hint) in [
            (-32602, "Invalid parameters: check request fields"),
            (-32002, "MCP session is not ready: connect it on the Tools page first"),
            (-32003, "MCP peer protocol error: check peer response details"),
        ] {
            let mapped = error_hint(code, None).expect("known code must map");
            assert_eq!(mapped, hint);
        }
        assert_eq!(
            error_hint(-32000, None),
            Some("Core request failed: retry or restart the core")
        );
        assert_eq!(
            error_hint(-32004, None),
            Some("Crevv is restarting. Please retry in a moment.")
        );
        assert_eq!(
            error_hint(-32005, None),
            Some("Tool probe failed: check configuration or connect on the Tools page")
        );
        assert_eq!(
            error_hint(-32601, None),
            None,
            "unknown codes fall through"
        );
    }

    #[test]
    fn host_command_surface_matches_bridge_entry_points() {
        // The host's #[tauri::command] functions must stay thin forwards:
        // one command per bridge entry point, nothing else. This pins the
        // contract; the forwarders themselves are compiled at packaging time.
        let commands = [
            "bridge_ping",
            "bridge_adapter_status",
            "bridge_adapter_mcp_ensure",
            "bridge_adapter_mcp_tools",
            "bridge_adapter_mcp_list_changed",
            "bridge_adapter_probe",
            "bridge_adapter_config_list",
            "bridge_adapter_config_save",
            "bridge_shutdown",
            "bridge_draft_generate",
            "bridge_draft_cancel",
            "bridge_draft_status",
            "bridge_draft_progress",
            "bridge_draft_list",
            "bridge_draft_read",
            "bridge_draft_save",
            "bridge_draft_create",
            "bridge_draft_delete",
            "bridge_engine_list",
            "bridge_engine_cli_scan",
            "bridge_engine_cli_install_start",
            "bridge_engine_cli_install_poll",
            "bridge_engine_cli_install_cancel",
            "bridge_engine_cli_install_current",
            "bridge_engine_cli_models",
            "bridge_engine_ollama_local_probe",
            "bridge_engine_test_cli",
            "bridge_engine_cli_login_start",
            "bridge_engine_cli_login_poll",
            "bridge_engine_cli_login_input",
            "bridge_engine_cli_login_cancel",
            "bridge_engine_cli_login_probe",
            "bridge_engine_set_active",
            "bridge_engine_config_save",
            "bridge_engine_config_delete",
            "bridge_engine_secret_set",
            "bridge_engine_secret_unlock",
            "bridge_engine_secret_delete",
            "bridge_marketing_calendar_list",
            "bridge_plugin_video_gen",
            "bridge_plugin_video_gen_status",
            "bridge_plugin_video_gen_cancel",
        ];
        let entries = [
            "ping",
            "adapter_status",
            "adapter_mcp_ensure",
            "adapter_mcp_tools",
            "adapter_mcp_list_changed",
            "adapter_probe",
            "adapter_config_list",
            "adapter_config_save",
            "shutdown",
            "draft_generate",
            "draft_cancel",
            "draft_status",
            "draft_progress",
            "draft_list",
            "draft_read",
            "draft_save",
            "draft_create",
            "draft_delete",
            "engine_list",
            "engine_cli_scan",
            "engine_cli_install_start",
            "engine_cli_install_poll",
            "engine_cli_install_cancel",
            "engine_cli_install_current",
            "engine_cli_models",
            "engine_ollama_local_probe",
            "engine_test_cli",
            "engine_cli_login_start",
            "engine_cli_login_poll",
            "engine_cli_login_input",
            "engine_cli_login_cancel",
            "engine_cli_login_probe",
            "engine_set_active",
            "engine_config_save",
            "engine_config_delete",
            "engine_secret_set",
            "engine_secret_unlock",
            "engine_secret_delete",
            "marketing_calendar_list",
            "plugin_video_gen",
            "plugin_video_gen_status",
            "plugin_video_gen_cancel",
        ];
        assert_eq!(commands.len(), entries.len());
        assert_eq!(commands.len(), BRIDGE_METHODS.len());
        for (command, entry) in commands.iter().zip(entries.iter()) {
            let expected: String = command.strip_prefix("bridge_").unwrap().chars().collect();
            assert_eq!(&expected, entry);
        }
        for method in BRIDGE_METHODS {
            let entry = method.replace('.', "_");
            assert!(
                entries.contains(&entry.as_str()),
                "method {method} has no bridge entry point"
            );
        }
    }

    #[test]
    fn error_hint_is_method_aware_for_the_draft_faces() {
        // -32001 means a different thing per method face (SPEC §3.4).
        assert_eq!(
            error_hint(-32001, Some("draft.generate")),
            Some("Engine not configured or invalid request")
        );
        assert_eq!(
            error_hint(-32001, Some("draft.cancel")),
            Some("Request ID is invalid or already finished")
        );
        assert_eq!(
            error_hint(-32001, Some("draft.status")),
            Some("Request ID is invalid or expired")
        );
        assert_eq!(
            error_hint(-32001, Some("draft.progress")),
            Some("Request ID is invalid or expired")
        );
        assert_eq!(error_hint(-32001, Some("draft.read")), Some("Draft not found"));
        assert_eq!(error_hint(-32001, Some("draft.save")), Some("Draft not found"));
        assert_eq!(error_hint(-32001, Some("draft.delete")), Some("Draft not found"));
        assert_eq!(
            error_hint(-32001, Some("engine.secret.set")),
            Some("Configure the engine first")
        );
        assert_eq!(
            error_hint(-32001, Some("adapter.probe")),
            Some("CLI is not ready: connect it on the Tools page first")
        );
        // No method keeps the adapter-era wording (backward compatible).
        assert_eq!(
            error_hint(-32001, None),
            Some("CLI is not ready: connect it on the Tools page first")
        );
        assert_eq!(
            error_hint(-32001, Some("ping")),
            Some("CLI is not ready: connect it on the Tools page first")
        );
        // draft.list has no -32001 semantics, but if one ever surfaces the
        // generic draft wording is still safer than the MCP face.
        assert_eq!(
            error_hint(-32001, Some("draft.list")),
            Some("CLI is not ready: connect it on the Tools page first")
        );
    }

    #[test]
    fn serve_artifact_request_supports_range_and_blocks_traversal() {
        let tmp = tempfile::tempdir().unwrap();
        let data_root = tmp.path();
        let payload = b"0123456789abcdef";
        crevv_core::draft::media::store_verified_artifact(
            data_root,
            "art-range-1",
            crevv_store::DraftForm::Video,
            "video/mp4",
            payload,
            "vid-prov",
            "vid-m",
            None,
            None,
            Some(1000),
        )
        .unwrap();

        let full = serve_artifact_request(data_root, "art-range-1", None);
        assert_eq!(full.status, 200);
        assert_eq!(full.content_type, "video/mp4");
        assert!(full.accept_ranges);
        assert_eq!(full.body, payload);

        let partial = serve_artifact_request(data_root, "art-range-1", Some("bytes=2-5"));
        assert_eq!(partial.status, 206);
        assert_eq!(partial.content_range.as_deref(), Some("bytes 2-5/16"));
        assert_eq!(partial.body, b"2345");

        let bad_range = serve_artifact_request(data_root, "art-range-1", Some("bytes=99-120"));
        assert_eq!(bad_range.status, 416);

        let trav = serve_artifact_request(data_root, "../etc/passwd", None);
        assert_eq!(trav.status, 403);

        let missing = serve_artifact_request(data_root, "unknown-id", None);
        assert_eq!(missing.status, 404);
    }
}
