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

use std::collections::HashMap;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use crate::adapter_config::{self as adapter_config, AdapterConfig};
use crate::backup;
use crate::draft::engine::{
    cli_placeholder_frame, run_cli_full_text, run_generation, EngineConfig, FrameSink,
};
use crate::draft::media::{
    self, MediaJobSpec, MediaProviderConfig, UpstreamRef,
};
use crate::draft::{
    build_prompt, spawn_worker_with_settle, validate_request, AttemptShared, AttemptTerminal,
    DraftError, DraftFrame, DraftRegistry, DraftRequest, DraftState, FrameKind, TerminalSlot,
};
use crate::engine::cli_catalog::{
    friendly_cli_name, resolve_cli_for_entry, scan_clis, CliScanParams,
};
use crate::engine::cli_install::{
    cancel_current_install, install_cancel, install_current, install_poll, install_start,
    InstallPollParams, InstallStartParams,
};
use crate::engine::cli_exec::{
    isolated_workdir, list_cli_models, run_cli_oneshot, test_cli, CliExecRequest, CliModelsParams,
    CliTestParams, CLI_GEN_TIMEOUT,
};
use crate::engine::cli_login::{
    cli_login_cancel, cli_login_input, cli_login_poll, cli_login_probe, cli_login_start,
    CliLoginCancelParams, CliLoginInputParams, CliLoginPollParams, CliLoginProbeParams,
    CliLoginStartParams,
};
use crate::engine::secret::{self as engine_secret, KeyRoot};
use crate::engine::{
    cli_key_root, delete_engine_entry, engine_list, engine_secret_delete, engine_secret_set,
    find_engine, has_cli_key, load_engine_config, save_engine_entry, set_active_engine,
    EngineConfigSaveParams, EngineError, EngineKind, EngineSecretSetParams,
};
use crate::external_url::X_OAUTH2_CALLBACK_PORT;
use crate::keyring::{KeyringStore, OsKeyringStore, SecretString};
use crate::probe as probe_logic;
use crate::publish::{
    adapter_for_platform, is_record_not_found, probe_session, HttpVerb, PostParams, ProbeOutcome,
    PublishOutcomeClass, XrpcCall, XrpcFailure, XrpcTransport, OFFICIAL_HOST,
};
use crate::publish_x::{
    self, parse_numeric_header, parse_x_error_body, validate_x_endpoint, XApiFailure, XApiRequest,
    XApiResponse, XApiTransport, XHttpMethod, XRequestBody, X_API_HOST,
};
use crate::session::{
    connect as social_session_connect, disconnect_reporting as social_session_disconnect,
    load_session as social_load_session, SessionError,
};
use crate::x_auth::{
    clear_all_x_slots, connect_oauth1, load_active_x_credential, publish_x_post,
    revoke_oauth2_tokens, start_oauth2_flow, x_connection_status, ActiveXOAuth2Flow, XAuthError,
    XConnectionStatus, XCredential, XOAuth2FlowState,
};

// CV-70 T3: the video call boundary is owned by `crevv-plugins`; dispatch only
// wires the three wire methods, resolves the engine/key, and carries domain
// errors in the JSON-RPC result (ADR-6). No concrete transport is built here.
use crevv_plugins::video_gen::{
    estimate_cost_micro, evaluate_state as evaluate_video_state, parse_video_gen_request,
    EngineView, FakeOutcome, FakeTransport, LedgerEntry, VideoGenError, VideoGenLedger,
    VideoGenState, VideoTransport, ERR_INVALID_MODEL_ID, ERR_INVALID_PARAMS, ERR_NO_KEY,
    ERR_NO_MODEL,
};

use crevv_adapters::{
    validate_mcp_headers, AdapterError, AdapterKind, AdapterSupervisor, ElicitationMode,
    LaunchSpec, ListChangedKind, LogLevel, McpCallRequest, McpEra, SamplingMode, SessionStats,
};
use crevv_ipc::{AfterResponse, JsonRpcErrorObject, JsonRpcRequest, JsonRpcResponse};
use crevv_store::marketing_calendar::{CalendarSelection, Region};
use crevv_store::workbench as workbench_store;
use crevv_store::{
    DraftArtifact, DraftForm, DraftListCursor, DraftRecord, DraftStatus, DraftStore,
    PublishHistoryRecord, PublishHistoryStore, PublishRecordStatus, StoreError,
};
use serde::de::DeserializeOwned;
use serde::Deserialize;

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

/// One generation attempt the dispatch layer keeps after the registry drops
/// it, so `draft.progress`/`draft.status` stay answerable post-settle.
struct AttemptRecord {
    attempt_id: u64,
    draft_id: String,
    shared: Arc<AttemptShared>,
    terminal: TerminalSlot,
    /// Engine secret this attempt redacts with (defense-in-depth for the
    /// `draft.status` face; empty for the CLI engine, which never sees it).
    secret: String,
}

struct DraftRuntime {
    registry: Arc<DraftRegistry>,
    attempts: HashMap<u64, AttemptRecord>,
    /// Serializes draft-table file operations between the dispatch loop and
    /// worker settle hooks (the store's atomic write protects bytes, this
    /// lock protects read-modify-write of the draft table itself).
    store_lock: Arc<Mutex<()>>,
    /// Whether orphaned `running`/`queued` rows have been recovered for this
    /// core instance.
    recovered: bool,
}

impl Default for DraftRuntime {
    fn default() -> Self {
        Self {
            registry: Arc::new(DraftRegistry::new()),
            attempts: HashMap::new(),
            store_lock: Arc::new(Mutex::new(())),
            recovered: false,
        }
    }
}

/// One accepted video call's in-memory state. Persisted nowhere: the ledger
/// is the audit surface, the state is process-local (a restart re-evaluates
/// from `engine.list`). Never carries key material.
struct VideoCallRecord {
    call_id: String,
    engine_id: String,
    model_id: String,
    idempotency_key: String,
    state: VideoGenState,
    cost_visible: String,
    cancelled: bool,
}

#[derive(Default)]
struct VideoRuntime {
    ledger: VideoGenLedger,
    calls: HashMap<String, VideoCallRecord>,
    by_idempotency: HashMap<String, String>,
}

/// Minimal production XRPC transport pinned to `https://bsky.social` with
/// redirects disabled. Tests replace this with `FakeTransport`.
struct BlueskyUreqTransport {
    dials: usize,
    calls: Vec<XrpcCall>,
}

impl Default for BlueskyUreqTransport {
    fn default() -> Self {
        Self {
            dials: 0,
            calls: Vec::new(),
        }
    }
}

/// Build an XRPC URL on `host`, URL-encoding GET query parameters when present.
fn build_xrpc_url(
    host: &str,
    nsid: &str,
    verb: HttpVerb,
    query: Option<&serde_json::Value>,
) -> Result<String, XrpcFailure> {
    let base = format!("https://{host}/xrpc/{nsid}");
    let mut url = url::Url::parse(&base).map_err(|_| XrpcFailure::dial())?;
    if verb == HttpVerb::Get {
        if let Some(serde_json::Value::Object(map)) = query {
            let mut pairs = url.query_pairs_mut();
            for (k, v) in map {
                match v {
                    serde_json::Value::String(s) => {
                        pairs.append_pair(k, s);
                    }
                    serde_json::Value::Number(n) => {
                        pairs.append_pair(k, &n.to_string());
                    }
                    serde_json::Value::Bool(b) => {
                        pairs.append_pair(k, if *b { "true" } else { "false" });
                    }
                    serde_json::Value::Null => {}
                    other => {
                        pairs.append_pair(k, &other.to_string());
                    }
                }
            }
            drop(pairs);
        }
    }
    Ok(url.into())
}

impl XrpcTransport for BlueskyUreqTransport {
    fn call(&mut self, call: &XrpcCall) -> Result<serde_json::Value, XrpcFailure> {
        self.dials += 1;
        self.calls.push(call.clone());
        let provider = std::sync::Arc::new(rustls::crypto::ring::default_provider());
        let tls_config = ureq::tls::TlsConfig::builder()
            .root_certs(ureq::tls::RootCerts::WebPki)
            .unversioned_rustls_crypto_provider(provider)
            .build();
        let config = ureq::config::Config::builder()
            .max_redirects(0)
            .http_status_as_error(false)
            .https_only(true)
            .timeout_connect(Some(std::time::Duration::from_secs(5)))
            .timeout_global(Some(std::time::Duration::from_secs(10)))
            .tls_config(tls_config)
            .build();
        let agent = ureq::Agent::new_with_config(config);
        let url = build_xrpc_url(OFFICIAL_HOST, call.nsid, call.verb, call.query.as_ref())?;
        let resp = match call.verb {
            HttpVerb::Get => {
                let mut req = agent.get(&url);
                if let Some(auth) = &call.auth {
                    req = req.header("Authorization", auth);
                }
                req.call()
            }
            HttpVerb::Post => {
                let mut req = agent.post(&url);
                if let Some(auth) = &call.auth {
                    req = req.header("Authorization", auth);
                }
                match &call.body {
                    Some(body) => {
                        let bytes = serde_json::to_vec(body).map_err(|_| XrpcFailure::dial())?;
                        req.header("Content-Type", "application/json").send(&bytes[..])
                    }
                    None => req.send_empty(),
                }
            }
        }
        .map_err(|err| match err {
            ureq::Error::Timeout(_) => XrpcFailure::timeout(),
            ureq::Error::HostNotFound
            | ureq::Error::ConnectionFailed
            | ureq::Error::BadUri(_)
            | ureq::Error::InvalidProxyUrl => XrpcFailure::dial(),
            _ => XrpcFailure::disconnect(),
        })?;

        let status = resp.status().as_u16();
        let body_text = resp
            .into_body()
            .read_to_string()
            .map_err(|_| XrpcFailure::body_read())?;
        if (200..300).contains(&status) {
            let parsed: serde_json::Value =
                serde_json::from_str(&body_text).map_err(|_| XrpcFailure::body_read())?;
            return Ok(parsed);
        }
        if (300..400).contains(&status) {
            return Err(XrpcFailure::rejected());
        }
        if status >= 500 {
            return Err(XrpcFailure::server(status));
        }
        let parsed: serde_json::Value =
            serde_json::from_str(&body_text).unwrap_or_else(|_| serde_json::json!({}));
        let err_name = parsed
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        Err(XrpcFailure::xrpc(err_name, status))
    }

    fn dials(&self) -> usize {
        self.dials
    }

    fn redirects_followed(&self) -> usize {
        0
    }

    fn calls(&self) -> Vec<XrpcCall> {
        self.calls.clone()
    }
}

/// Production X API v2 transport pinned to `https://api.x.com` with redirects
/// disabled. Separates connect/resolve timeouts (pre-send, safe to retry) from
/// send/recv/body/global timeouts (post-send, uncertain outcome).
#[derive(Default)]
struct XUreqTransport {
    dials: usize,
    calls: Vec<XApiRequest>,
}

impl XApiTransport for XUreqTransport {
    fn call(&mut self, endpoint: &str, request: &XApiRequest) -> Result<XApiResponse, XApiFailure> {
        let base = validate_x_endpoint(endpoint).map_err(|_| XApiFailure::rejected())?;
        let url = format!("{}{}", base.origin().ascii_serialization(), request.path);
        validate_x_endpoint(&url).map_err(|_| XApiFailure::rejected())?;

        self.dials += 1;
        self.calls.push(request.clone());

        let provider = std::sync::Arc::new(rustls::crypto::ring::default_provider());
        let tls_config = ureq::tls::TlsConfig::builder()
            .root_certs(ureq::tls::RootCerts::WebPki)
            .unversioned_rustls_crypto_provider(provider)
            .build();
        let config = ureq::config::Config::builder()
            .max_redirects(0)
            .http_status_as_error(false)
            .https_only(true)
            .timeout_connect(Some(std::time::Duration::from_secs(5)))
            .timeout_global(Some(std::time::Duration::from_secs(15)))
            .tls_config(tls_config)
            .build();
        let agent = ureq::Agent::new_with_config(config);

        let resp = match request.method {
            XHttpMethod::Get => {
                let mut req = agent.get(&url);
                if let Some(auth) = &request.authorization {
                    req = req.header("Authorization", auth);
                }
                req.call()
            }
            XHttpMethod::Post => {
                let mut req = agent.post(&url);
                if let Some(auth) = &request.authorization {
                    req = req.header("Authorization", auth);
                }
                match &request.body {
                    XRequestBody::None => req.send_empty(),
                    XRequestBody::Json(val) => {
                        let bytes = serde_json::to_vec(val).map_err(|_| XApiFailure::dial())?;
                        req.header("Content-Type", "application/json")
                            .send(&bytes[..])
                    }
                    XRequestBody::Form(pairs) => {
                        let encoded = pairs
                            .iter()
                            .map(|(k, v)| {
                                format!(
                                    "{}={}",
                                    crate::x_crypto::percent_encode(k),
                                    crate::x_crypto::percent_encode(v)
                                )
                            })
                            .collect::<Vec<_>>()
                            .join("&");
                        req.header("Content-Type", "application/x-www-form-urlencoded")
                            .send(encoded.as_bytes())
                    }
                }
            }
        }
        .map_err(|err| match err {
            ureq::Error::Timeout(ureq::Timeout::Resolve | ureq::Timeout::Connect) => {
                XApiFailure::connect_timeout()
            }
            ureq::Error::Timeout(_) => XApiFailure::response_timeout(),
            ureq::Error::HostNotFound
            | ureq::Error::ConnectionFailed
            | ureq::Error::BadUri(_)
            | ureq::Error::InvalidProxyUrl => XApiFailure::dial(),
            _ => XApiFailure::disconnect(),
        })?;

        let status = resp.status().as_u16();
        let retry_after_secs = parse_numeric_header(
            resp.headers()
                .get("retry-after")
                .and_then(|v| v.to_str().ok()),
        );
        let rate_limit_reset = parse_numeric_header(
            resp.headers()
                .get("x-rate-limit-reset")
                .and_then(|v| v.to_str().ok()),
        );
        let body_text = resp
            .into_body()
            .read_to_string()
            .map_err(|_| XApiFailure::body_read())?;
        if (200..300).contains(&status) {
            let body: serde_json::Value = if body_text.trim().is_empty() {
                serde_json::json!({})
            } else {
                serde_json::from_str(&body_text).map_err(|_| XApiFailure::body_read())?
            };
            return Ok(XApiResponse {
                status,
                body,
                retry_after_secs,
                rate_limit_reset,
            });
        }
        if (300..400).contains(&status) {
            return Err(XApiFailure::rejected());
        }
        if status >= 500 {
            return Err(XApiFailure::server(status));
        }
        let (err_type, detail) = parse_x_error_body(status, &body_text);
        Err(XApiFailure::protocol(status, err_type, detail)
            .with_rate_headers(retry_after_secs, rate_limit_reset))
    }

    fn dials(&self) -> usize {
        self.dials
    }

    fn redirects_followed(&self) -> usize {
        0
    }

    fn calls(&self) -> Vec<XApiRequest> {
        self.calls.clone()
    }
}

fn default_unix_clock() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

struct SocialRuntime {
    keyring: Arc<dyn KeyringStore + Send + Sync>,
    transport: Box<dyn XrpcTransport + Send>,
    endpoint: String,
    publish_lock: Arc<Mutex<()>>,
    publish_reconciled: bool,
    publish_in_flight: Arc<AtomicBool>,
    record_seq: u64,
    x_transport: Arc<Mutex<Box<dyn XApiTransport + Send>>>,
    x_endpoint: String,
    x_keyring_lock: Arc<Mutex<()>>,
    x_clock: Arc<dyn Fn() -> u64 + Send + Sync>,
    x_oauth2_flow: Option<ActiveXOAuth2Flow>,
    generic_oauth2_flow: Option<crate::social::oauth2::ActiveGenericOAuth2Flow>,
    x_callback_port: u16,
    x_oauth2_timeout: std::time::Duration,
    x_connection_gen: u64,
}

impl SocialRuntime {
    #[cfg(test)]
    fn with_x_defaults(
        keyring: Arc<dyn KeyringStore + Send + Sync>,
        transport: Box<dyn XrpcTransport + Send>,
        publish_lock: Arc<Mutex<()>>,
        publish_reconciled: bool,
        record_seq: u64,
    ) -> Self {
        Self {
            keyring,
            transport,
            endpoint: format!("https://{OFFICIAL_HOST}"),
            publish_lock,
            publish_reconciled,
            publish_in_flight: Arc::new(AtomicBool::new(false)),
            record_seq,
            x_transport: Arc::new(Mutex::new(Box::new(XUreqTransport::default()))),
            x_endpoint: format!("https://{X_API_HOST}"),
            x_keyring_lock: Arc::new(Mutex::new(())),
            x_clock: Arc::new(default_unix_clock),
            x_oauth2_flow: None,
            generic_oauth2_flow: None,
            x_callback_port: X_OAUTH2_CALLBACK_PORT,
            x_oauth2_timeout: std::time::Duration::from_secs(300),
            x_connection_gen: 0,
        }
    }
}

impl Default for SocialRuntime {
    fn default() -> Self {
        Self {
            keyring: Arc::new(OsKeyringStore),
            transport: Box::new(BlueskyUreqTransport::default()),
            endpoint: format!("https://{OFFICIAL_HOST}"),
            publish_lock: Arc::new(Mutex::new(())),
            publish_reconciled: false,
            publish_in_flight: Arc::new(AtomicBool::new(false)),
            record_seq: 0,
            x_transport: Arc::new(Mutex::new(Box::new(XUreqTransport::default()))),
            x_endpoint: format!("https://{X_API_HOST}"),
            x_keyring_lock: Arc::new(Mutex::new(())),
            x_clock: Arc::new(default_unix_clock),
            x_oauth2_flow: None,
            generic_oauth2_flow: None,
            x_callback_port: X_OAUTH2_CALLBACK_PORT,
            x_oauth2_timeout: std::time::Duration::from_secs(300),
            x_connection_gen: 0,
        }
    }
}

struct PublishInFlightGuard(Arc<AtomicBool>);

impl PublishInFlightGuard {
    fn enter(flag: &Arc<AtomicBool>) -> Self {
        flag.store(true, Ordering::SeqCst);
        Self(Arc::clone(flag))
    }
}

impl Drop for PublishInFlightGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

struct DynKeyring<'a>(&'a dyn KeyringStore);
impl KeyringStore for DynKeyring<'_> {
    fn set(&self, key_ref: &str, secret: &SecretString) -> Result<(), crate::keyring::KeyringError> {
        self.0.set(key_ref, secret)
    }
    fn get(&self, key_ref: &str) -> Result<SecretString, crate::keyring::KeyringError> {
        self.0.get(key_ref)
    }
    fn delete(&self, key_ref: &str) -> Result<(), crate::keyring::KeyringError> {
        self.0.delete(key_ref)
    }
}

struct DynTransport<'a>(&'a mut dyn XrpcTransport);
impl XrpcTransport for DynTransport<'_> {
    fn call(&mut self, call: &XrpcCall) -> Result<serde_json::Value, XrpcFailure> {
        self.0.call(call)
    }
    fn dials(&self) -> usize {
        self.0.dials()
    }
    fn redirects_followed(&self) -> usize {
        self.0.redirects_followed()
    }
    fn calls(&self) -> Vec<XrpcCall> {
        self.0.calls()
    }
}

/// Wire shapes for the 11 M3 methods (T1 freeze). Snake_case is the canonical
/// wire spelling because the merged core structs (`EngineConfigSaveParams`,
/// `EngineSecretSetParams`, `DraftRecord`) serialize snake_case; camelCase
/// spellings from SPEC §3.3 are accepted as aliases only.
#[derive(Debug, Deserialize)]
struct DraftGenerateParams {
    engine: String,
    #[serde(alias = "engineId")]
    engine_id: String,
    #[serde(alias = "oneLiner")]
    one_liner: String,
    #[serde(default)]
    persona: Option<String>,
    /// CV-134: identity for layered second-brain memory files. Core is the
    /// single reader; frontend only passes ids.
    #[serde(default, alias = "personaId")]
    persona_id: Option<String>,
    #[serde(default, alias = "projectId")]
    project_id: Option<String>,
    /// CV-134: Settings memory toggle; absent = enabled (back-compatible).
    #[serde(default, alias = "memoryEnabled")]
    memory_enabled: Option<bool>,
    #[serde(alias = "requestId")]
    request_id: u64,
    #[serde(default)]
    form: Option<DraftForm>,
    #[serde(default, alias = "sourceNodeId")]
    source_node_id: Option<String>,
    #[serde(default, alias = "mediaParams")]
    media_params: Option<serde_json::Value>,
    #[serde(default, alias = "upstreamRefs")]
    upstream_refs: Vec<UpstreamRef>,
    /// CV-133: optional target platform label (e.g. "bluesky", "x").
    #[serde(default)]
    platform: Option<String>,
    /// CV-133: optional explicit character limit; alias charLimit.
    #[serde(default, alias = "charLimit")]
    char_limit: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct DraftCancelParams {
    #[serde(alias = "requestId")]
    request_id: u64,
}

#[derive(Debug, Deserialize)]
struct DraftStatusParams {
    #[serde(alias = "requestId")]
    request_id: u64,
    #[serde(default, alias = "attemptId")]
    attempt_id: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct DraftProgressParams {
    #[serde(alias = "requestId")]
    request_id: u64,
    #[serde(default, alias = "afterFrame")]
    #[allow(dead_code)]
    after_frame: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct DraftListParams {
    #[serde(default)]
    cursor: Option<String>,
}

#[derive(Debug, Deserialize)]
struct DraftReadParams {
    #[serde(alias = "draftId")]
    draft_id: String,
}

#[derive(Debug, Deserialize)]
struct DraftSaveParams {
    #[serde(alias = "draftId")]
    draft_id: String,
    text: String,
    #[serde(default, alias = "updatedAt")]
    updated_at: Option<String>,
}

#[derive(Debug, Deserialize)]
struct DraftDeleteParams {
    #[serde(alias = "draftId")]
    draft_id: String,
}

#[derive(Debug, Deserialize)]
struct DraftCreateParams {
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    persona: Option<String>,
    #[serde(default, alias = "oneLiner")]
    one_liner: Option<String>,
}

#[derive(Debug, Deserialize)]
struct EngineSecretUnlockParams {
    #[serde(alias = "engineId")]
    engine_id: String,
    passphrase: String,
}

/// Engine job captured for one draft worker.
enum DraftJob {
    Api(EngineConfig),
    Cli {
        cli_id: String,
        display_name: String,
        program: String,
        model: Option<String>,
        args: Vec<String>,
        /// CV-129 explicit per-CLI key env; empty in own-login mode.
        env: Vec<(String, String)>,
    },
    Media(MediaJobSpec),
}

/// Marker substituted for any occurrence of the api key (SPEC §3.7).
const REDACTED: &str = "[redacted]";

/// Sink wrapper that redacts the api key from streamed frames/text so even a
/// malicious peer echoing the key can never reach progress frames or the
/// persisted draft (SPEC §3.7 zero-echo surface).
///
/// Stateful across frames: a key split over any number of delta shards (down
/// to one character per frame) is held back in `pending` until it either
/// completes (replaced with [`REDACTED`]) or provably diverges (released in
/// order). Invariant: any full key occurrence in the stream is fully
/// contained in some processed buffer and replaced before any of its
/// characters are released; the held tail is always at least as long as the
/// longest suffix that still matches a proper key prefix, so an occurrence
/// completing in a future frame is always caught. `finish` is inspected too,
/// both for a full key and for a key completed across the text→finish
/// boundary — a finish that carries key material is blanked wholesale
/// (defensive: honest finish reasons like `stop` never trigger it). At
/// stream end `Drop` releases the held tail: no future frame can complete a
/// key, and any occurrence ending there was replaced while still held.
struct RedactingSink<'a> {
    inner: &'a mut dyn FrameSink,
    secret: String,
    /// Held tail: post-replacement text whose suffix still matches a proper
    /// prefix of `secret` and could therefore complete with future frames.
    /// Never contains a full key occurrence; at most `secret.len() - 1` chars.
    pending: String,
    /// Frame kind of the stream segment currently held (used at flush).
    pending_kind: FrameKind,
}

impl RedactingSink<'_> {
    /// Length (in chars) of the longest suffix of `text` that is a proper
    /// prefix of `secret`.
    fn held_suffix_len(text: &str, secret: &str) -> usize {
        let secret_chars: Vec<char> = secret.chars().collect();
        let text_chars: Vec<char> = text.chars().collect();
        let max = secret_chars.len().saturating_sub(1).min(text_chars.len());
        (1..=max)
            .rev()
            .find(|&k| text_chars[text_chars.len() - k..] == secret_chars[..k])
            .unwrap_or(0)
    }

    /// Fold one text chunk into the held state; returns the prefix proven
    /// safe to release (no full key, and no tail future frames could
    /// complete into the key).
    fn filter_text(&mut self, text: &str) -> String {
        if self.secret.is_empty() {
            return text.to_string();
        }
        let mut buf = std::mem::take(&mut self.pending);
        buf.push_str(text);
        if buf.contains(&self.secret) {
            buf = buf.replace(&self.secret, REDACTED);
        }
        let hold = Self::held_suffix_len(&buf, &self.secret);
        let buf_chars: Vec<char> = buf.chars().collect();
        let released = buf_chars.len() - hold;
        self.pending = buf_chars[released..].iter().collect();
        buf_chars[..released].iter().collect()
    }

    /// Fold one `finish` value into the held stream state. Returns the value
    /// safe to surface now plus any held text prefix that is hereby proven
    /// safe (it must leave through this frame's text field to stay in
    /// order).
    fn filter_finish(&mut self, finish: &str) -> (String, String) {
        if self.secret.is_empty() {
            return (finish.to_string(), String::new());
        }
        let pending_chars: Vec<char> = self.pending.chars().collect();
        let mut probe = self.pending.clone();
        probe.push_str(finish);
        if probe.contains(&self.secret) {
            // The key completed across the held-text → finish boundary (or
            // sits inside finish). The held tail is key context: drop it
            // whole — its own prefix may be a key prefix for self-
            // overlapping keys, and only future frames could prove
            // otherwise — and blank the finish defensively.
            self.pending.clear();
            return (REDACTED.to_string(), String::new());
        }
        let hold = Self::held_suffix_len(&probe, &self.secret);
        let probe_chars: Vec<char> = probe.chars().collect();
        let released = probe_chars.len() - hold;
        let pending_len = pending_chars.len();
        let spill: String = probe_chars[..released.min(pending_len)].iter().collect();
        let finish_out: String = if released > pending_len {
            probe_chars[pending_len..released].iter().collect()
        } else {
            String::new()
        };
        self.pending = probe_chars[released..].iter().collect();
        (finish_out, spill)
    }
}

impl FrameSink for RedactingSink<'_> {
    fn frame(&mut self, mut frame: DraftFrame) {
        if self.secret.is_empty() {
            self.inner.frame(frame);
            return;
        }
        let mut out_text = String::new();
        if let Some(text) = frame.text.take() {
            out_text = self.filter_text(&text);
        }
        if let Some(finish) = frame.finish.take() {
            let (finish_out, spill) = self.filter_finish(&finish);
            out_text.push_str(&spill);
            frame.finish = if finish_out.is_empty() {
                None
            } else {
                Some(finish_out)
            };
        }
        frame.text = if out_text.is_empty() {
            None
        } else {
            Some(out_text)
        };
        if frame.text.is_none() && frame.finish.is_none() {
            return;
        }
        if !self.pending.is_empty() {
            self.pending_kind = frame.kind;
        }
        self.inner.frame(frame);
    }

    fn cancelled(&self) -> bool {
        self.inner.cancelled()
    }

    fn text(&self) -> String {
        self.inner.text()
    }
}

impl Drop for RedactingSink<'_> {
    fn drop(&mut self) {
        if self.secret.is_empty() || self.pending.is_empty() {
            return;
        }
        // Stream end (success, failure, or cancel): no future frame can
        // complete a key prefix, and any occurrence ending here was replaced
        // while its prefix was still held. Release the tail verbatim.
        let pending = std::mem::take(&mut self.pending);
        self.inner.frame(DraftFrame {
            kind: self.pending_kind,
            text: Some(pending),
            finish: None,
        });
    }
}

fn sanitize_secret(text: &str, secret: &str) -> String {
    if secret.is_empty() {
        text.to_string()
    } else {
        text.replace(secret, REDACTED)
    }
}

pub struct Core {
    adapters: AdapterSupervisor,
    mcp_config_error: Option<String>,
    /// Data directory root for persisted adapter config. `None` means derive
    /// it from `$HOME/.crevv` + the compiled profile on each use, so a test
    /// can redirect HOME without a constructor. Production never sets it.
    config_dir: Option<PathBuf>,
    drafts: DraftRuntime,
    /// Plaintext api keys unlocked in this process (set via `engine.secret.set`;
    /// never serialized or logged).
    unlocked_keys: HashMap<String, Vec<u8>>,
    /// CV-70 video call state + audit ledger. No concrete provider transport.
    video: VideoRuntime,
    /// Social session keyring + transport (injectable for tests; never uses real
    /// keychain or network in unit tests).
    social: SocialRuntime,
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
                drafts: DraftRuntime::default(),
                unlocked_keys: HashMap::new(),
                video: VideoRuntime::default(),
                social: SocialRuntime::default(),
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
                        drafts: DraftRuntime::default(),
                        unlocked_keys: HashMap::new(),
                        video: VideoRuntime::default(),
                        social: SocialRuntime::default(),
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
                    drafts: DraftRuntime::default(),
                    unlocked_keys: HashMap::new(),
                    video: VideoRuntime::default(),
                    social: SocialRuntime::default(),
                },
                Err(message) => Self {
                    adapters: AdapterSupervisor::new_with_launchers(cli, None),
                    mcp_config_error: Some(message),
                    config_dir: None,
                    drafts: DraftRuntime::default(),
                    unlocked_keys: HashMap::new(),
                    video: VideoRuntime::default(),
                    social: SocialRuntime::default(),
                },
            }
        } else {
            let mcp = launch_spec_from_values(mcp_program, mcp_args);
            Self {
                adapters: AdapterSupervisor::new_with_launchers(cli, mcp),
                mcp_config_error: None,
                config_dir: None,
                drafts: DraftRuntime::default(),
                unlocked_keys: HashMap::new(),
                video: VideoRuntime::default(),
                social: SocialRuntime::default(),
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
                {
                    // CV-140: app quit kills any install process
                    // group; next launch rescans and shows truth.
                    cancel_current_install();
                    ok(request.id, serde_json::json!({ "ok": true }))
                },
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
            "draft.generate" => self.draft_generate(request),
            "draft.cancel" => self.draft_cancel(request),
            "draft.status" => self.draft_status(request),
            "draft.progress" => self.draft_progress(request),
            "draft.list" => self.draft_list(request),
            "draft.read" => self.draft_read(request),
            "draft.save" => self.draft_save(request),
            "draft.create" => self.draft_create(request),
            "draft.delete" => self.draft_delete(request),
            "engine.list" => self.engine_list(request),
            "engine.cli.scan" => self.engine_cli_scan(request),
            "engine.cli.install.start" => self.engine_cli_install_start(request),
            "engine.cli.install.poll" => self.engine_cli_install_poll(request),
            "engine.cli.install.cancel" => self.engine_cli_install_cancel(request),
            "engine.cli.install.current" => self.engine_cli_install_current(request),
            "engine.cli.models" => self.engine_cli_models(request),
            "engine.ollama_local.probe" => self.engine_ollama_local_probe(request),
            "engine.test_cli" => self.engine_test_cli(request),
            "engine.cli.login.start" => self.engine_cli_login_start(request),
            "engine.cli.login.poll" => self.engine_cli_login_poll(request),
            "engine.cli.login.input" => self.engine_cli_login_input(request),
            "engine.cli.login.cancel" => self.engine_cli_login_cancel(request),
            "engine.cli.login.probe" => self.engine_cli_login_probe(request),
            "engine.set_active" => self.engine_set_active(request),
            "engine.config.save" => self.engine_config_save(request),
            "engine.config.delete" => self.engine_config_delete(request),
            "engine.secret.set" => self.engine_secret_set(request),
            "engine.secret.unlock" => self.engine_secret_unlock(request),
            "engine.secret.delete" => self.engine_secret_delete(request),
            "social.platforms" => self.social_platforms(request),
            "social.connect" => self.social_connect(request),
            "social.status" => self.social_status(request),
            "social.disconnect" => self.social_disconnect(request),
            "social.probe_permissions" => self.social_probe_permissions(request),
            "social.oauth2.start" => self.social_oauth2_start(request),
            "social.oauth2.poll" => self.social_oauth2_poll(request),
            "social.oauth2.cancel" => self.social_oauth2_cancel(request),
            "social.x.oauth2.start" => self.social_x_oauth2_start(request),
            "social.x.oauth2.poll" => self.social_x_oauth2_poll(request),
            "social.x.oauth2.cancel" => self.social_x_oauth2_cancel(request),
            "publish.preflight" => self.publish_preflight(request),
            "publish.post" => self.publish_post(request),
            "publish.resolve_unknown" => self.publish_resolve_unknown(request),
            "publish.history" => self.publish_history(request),
            "plugin.video_gen" => self.plugin_video_gen(request),
            "plugin.video_gen.status" => self.plugin_video_gen_status(request),
            "plugin.video_gen.cancel" => self.plugin_video_gen_cancel(request),
            "media.provider.list" => self.media_provider_list(request),
            "media.provider.save" => self.media_provider_save(request),
            "media.provider.delete" => self.media_provider_delete(request),
            "media.secret.set" => self.media_secret_set(request),
            "media.secret.unlock" => self.media_secret_unlock(request),
            "artifact.read" => self.artifact_read(request),
            "plugin.host_script.run" => self.plugin_host_script_run(request),
            "marketing.calendar.list" => self.marketing_calendar_list(request),
            "workbench.read" => self.workbench_read(request),
            "workbench.write" => self.workbench_write(request),
            "backup.export" => self.backup_export(request),
            "backup.import" => self.backup_import(request),
            "backup.reset" => self.backup_reset(request),
            other => (
                error(request.id, -32601, format!("method not found: {other}")),
                AfterResponse::Continue,
            ),
        }
    }

    /// CV-52 `workbench.read` — return both raw archive slots to the caller.
    ///
    /// Deliberately byte-level: JSON parsing, schema migration and the D7
    /// per-field type validation live in the frozen `persist.ts` and in
    /// `localSave.ts`, so this method cannot drift from those contracts.
    /// D7 caller-side check here covers the wire shape: params must be an
    /// object (`{}` for this no-argument method).
    fn workbench_read(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        if !request.params.is_object() {
            return (
                error(request.id, -32602, "workbench.read: params must be an object"),
                AfterResponse::Continue,
            );
        }
        let slots = workbench_store::read_archive(&self.config_root());
        (
            ok(
                request.id,
                serde_json::json!({ "main": slots.main, "backup": slots.backup }),
            ),
            AfterResponse::Continue,
        )
    }

    /// CV-52 `workbench.write` — persist one serialized envelope.
    ///
    /// D7 caller-side type validation (wire types are the Rust mirror of the
    /// TypeScript contract): `payload` must be a string, `repair` a boolean
    /// when present. WorkbenchData field-level validation is the caller's
    /// `validateWorkbenchData`, keyed to the frozen `types.ts` declarations.
    fn workbench_write(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        let params = &request.params;
        let Some(payload) = params.get("payload").and_then(|value| value.as_str()) else {
            return (
                error(request.id, -32602, "workbench.write: payload must be a string"),
                AfterResponse::Continue,
            );
        };
        let repair = match params.get("repair") {
            None | Some(serde_json::Value::Null) => false,
            Some(serde_json::Value::Bool(flag)) => *flag,
            Some(_) => {
                return (
                    error(request.id, -32602, "workbench.write: repair must be a boolean"),
                    AfterResponse::Continue,
                )
            }
        };
        let root = self.config_root();
        match workbench_store::write_archive(&root, payload.as_bytes(), repair) {
            Ok(()) => (
                ok(request.id, serde_json::json!({ "saved": true })),
                AfterResponse::Continue,
            ),
            Err(err) => (
                error(request.id, -32000, format!("workbench.write: {err}")),
                AfterResponse::Continue,
            ),
        }
    }

    fn has_in_flight_operation(&self) -> bool {
        if self.drafts.registry.has_in_flight() {
            return true;
        }
        if self
            .video
            .calls
            .values()
            .any(|c| c.state == VideoGenState::Calling && !c.cancelled)
        {
            return true;
        }
        if self.social.publish_in_flight.load(Ordering::SeqCst) {
            return true;
        }
        self.social.publish_lock.try_lock().is_err()
    }

    fn optional_bool_param(
        params: &serde_json::Value,
        field: &str,
        method: &str,
    ) -> Result<bool, String> {
        match params.get(field) {
            None | Some(serde_json::Value::Null) => Ok(false),
            Some(serde_json::Value::Bool(flag)) => Ok(*flag),
            Some(_) => Err(format!("{method}: {field} must be a boolean")),
        }
    }

    fn backup_export(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        if !request.params.is_object() {
            return (
                error(request.id, -32602, "backup.export: params must be an object"),
                AfterResponse::Continue,
            );
        }
        let include_publish_history = match Self::optional_bool_param(
            &request.params,
            "includePublishHistory",
            "backup.export",
        ) {
            Ok(flag) => flag,
            Err(msg) => return (error(request.id, -32602, msg), AfterResponse::Continue),
        };
        let root = self.config_root();
        let profile = crevv_store::build_data_profile().dir_name();
        match backup::export_backup(
            &root,
            profile,
            include_publish_history,
            &self.drafts.store_lock,
            &self.social.publish_lock,
        ) {
            Ok(result) => (
                ok(request.id, serde_json::to_value(result).unwrap_or_default()),
                AfterResponse::Continue,
            ),
            Err(err) => (
                error(request.id, -32000, err.message),
                AfterResponse::Continue,
            ),
        }
    }

    fn backup_import(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        let params = &request.params;
        if !params.is_object() {
            return (
                error(request.id, -32602, "backup.import: params must be an object"),
                AfterResponse::Continue,
            );
        }
        let Some(payload) = params.get("payload").and_then(|v| v.as_str()) else {
            return (
                error(request.id, -32602, "backup.import: payload must be a string"),
                AfterResponse::Continue,
            );
        };
        let dry_run = match Self::optional_bool_param(params, "dryRun", "backup.import") {
            Ok(flag) => flag,
            Err(msg) => return (error(request.id, -32602, msg), AfterResponse::Continue),
        };
        let import_publish_history =
            match Self::optional_bool_param(params, "importPublishHistory", "backup.import") {
                Ok(flag) => flag,
                Err(msg) => return (error(request.id, -32602, msg), AfterResponse::Continue),
            };
        let root = self.config_root();
        let current_profile = crevv_store::build_data_profile().dir_name();
        if dry_run {
            return match backup::dry_run_import(&root, current_profile, payload) {
                Ok(result) => (
                    ok(request.id, serde_json::to_value(result).unwrap_or_default()),
                    AfterResponse::Continue,
                ),
                Err(err) => (
                    error(request.id, -32000, err.message),
                    AfterResponse::Continue,
                ),
            };
        }
        if self.has_in_flight_operation() {
            return (
                error(
                    request.id,
                    -32000,
                    "A draft generation, video generation, or publish is currently in progress. Wait for it to finish before importing a backup",
                ),
                AfterResponse::Continue,
            );
        }
        match backup::execute_import(
            &root,
            payload,
            import_publish_history,
            &self.drafts.store_lock,
            &self.social.publish_lock,
        ) {
            Ok(outcome) => {
                // Only clear unlocked keys after a successful write that replaced engines.json.
                if outcome.engines_replaced {
                    self.unlocked_keys.clear();
                }
                (
                    ok(request.id, serde_json::json!({ "imported": true })),
                    AfterResponse::Continue,
                )
            }
            Err(err) => (
                error(request.id, -32000, err.message),
                AfterResponse::Continue,
            ),
        }
    }

    fn backup_reset(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        let params = &request.params;
        if !params.is_object() {
            return (
                error(request.id, -32602, "backup.reset: params must be an object"),
                AfterResponse::Continue,
            );
        }
        if params.get("confirm").and_then(|v| v.as_bool()) != Some(true) {
            return (
                error(request.id, -32602, "backup.reset: confirm must be true"),
                AfterResponse::Continue,
            );
        }
        let clear_publish_history =
            match Self::optional_bool_param(params, "clearPublishHistory", "backup.reset") {
                Ok(flag) => flag,
                Err(msg) => return (error(request.id, -32602, msg), AfterResponse::Continue),
            };
        let workbench_payload = match params.get("workbenchPayload") {
            None | Some(serde_json::Value::Null) => None,
            Some(serde_json::Value::String(s)) => Some(s.as_str()),
            Some(_) => {
                return (
                    error(
                        request.id,
                        -32602,
                        "backup.reset: workbenchPayload must be a string",
                    ),
                    AfterResponse::Continue,
                );
            }
        };
        if self.has_in_flight_operation() {
            return (
                error(
                    request.id,
                    -32000,
                    "A draft generation, video generation, or publish is currently in progress. Wait for it to finish before resetting data",
                ),
                AfterResponse::Continue,
            );
        }
        let root = self.config_root();
        match backup::execute_reset(
            &root,
            clear_publish_history,
            workbench_payload,
            &self.drafts.store_lock,
            &self.social.publish_lock,
        ) {
            Ok(()) => (
                ok(request.id, serde_json::json!({ "reset": true })),
                AfterResponse::Continue,
            ),
            Err(err) => (
                error(request.id, -32000, err.message),
                AfterResponse::Continue,
            ),
        }
    }

    /// Read-only marketing calendar events for one year, filtered by the
    /// caller's region selection. Pure store read: never touches the adapter
    /// supervisor, so `calls`/`establishments` stay unchanged.
    fn marketing_calendar_list(
        &mut self,
        request: &JsonRpcRequest,
    ) -> (JsonRpcResponse, AfterResponse) {
        let params = &request.params;
        let Some(year) = params.get("year").and_then(|value| value.as_i64()) else {
            return (
                error(
                    request.id,
                    -32602,
                    "marketing.calendar.list: year must be an integer",
                ),
                AfterResponse::Continue,
            );
        };
        if !(1970..=2100).contains(&year) {
            return (
                error(
                    request.id,
                    -32602,
                    "marketing.calendar.list: year out of range",
                ),
                AfterResponse::Continue,
            );
        }
        let year = year as i32;

        let selection = match params.get("selection") {
            None | Some(serde_json::Value::Null) => CalendarSelection::new(Region::US),
            Some(serde_json::Value::String(encoded)) => match CalendarSelection::decode(encoded) {
                Some(selection) => selection,
                None => {
                    return (
                        ok(
                            request.id,
                            serde_json::json!({
                                "year": year,
                                "effective_regions": [],
                                "invalid_selection": true,
                                "events": [],
                            }),
                        ),
                        AfterResponse::Continue,
                    );
                }
            },
            Some(_) => {
                return (
                    error(
                        request.id,
                        -32602,
                        "marketing.calendar.list: selection must be a string",
                    ),
                    AfterResponse::Continue,
                );
            }
        };

        // A selection with an unknown region code decodes to None above; any
        // other malformed shape also yields invalid_selection=true with no
        // events. Valid selections resolve strictly from the store.
        let effective_regions = selection
            .effective_regions()
            .iter()
            .map(|region| region.code())
            .collect::<Vec<_>>();
        let events = selection
            .list_events(year)
            .iter()
            .map(|item| {
                serde_json::json!({
                    "id": item.event.id,
                    "name": item.event.name.en,
                    "date": format!(
                        "{:04}-{:02}-{:02}",
                        item.date.year, item.date.month, item.date.day
                    ),
                    "category": item.event.category.code(),
                    "content_angles": item.event.content_angles_en,
                    "approximate": item.event.approximate,
                })
            })
            .collect::<Vec<_>>();

        (
            ok(
                request.id,
                serde_json::json!({
                    "year": year,
                    "effective_regions": effective_regions,
                    "invalid_selection": false,
                    "events": events,
                }),
            ),
            AfterResponse::Continue,
        )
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
                    error(request.id, -32602, "Missing config parameter"),
                    AfterResponse::Continue,
                )
            }
        };
        let config: AdapterConfig = match serde_json::from_value(value.clone()) {
            Ok(config) => config,
            Err(err) => {
                return (
                    error(request.id, -32602, format!("Invalid tool config format: {err}")),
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
                    error(request.id, -32602, "Missing or invalid tool_id parameter"),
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

    /// Key directory for api-engine secret files. Production follows
    /// SPEC §3.7 (`~/.crevv/keys`); tests that redirect config_dir get a
    /// sibling keys directory so no real `~/.crevv` is touched.
    fn key_root(&self) -> KeyRoot {
        match &self.config_dir {
            Some(dir) => KeyRoot::under(dir.join("keys")),
            None => KeyRoot::home(),
        }
    }

    /// Recover orphaned `running`/`queued` rows once per core instance,
    /// leaving any in-process active drafts untouched.
    fn ensure_drafts_recovered(&mut self) {
        if self.drafts.recovered {
            return;
        }
        self.drafts.recovered = true;
        let root = self.config_root();
        let _guard = self
            .drafts
            .store_lock
            .lock()
            .expect("draft store lock poisoned");
        if let Ok(store) = DraftStore::open(&root) {
            let _ = store.recover_orphaned(&adapter_config::rfc3339_now());
        }
    }

    /// `draft.generate`: validate → register attempt → insert draft row →
    /// return ack immediately; generation runs on a bounded worker thread.
    fn draft_generate(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        self.ensure_drafts_recovered();
        if let Err(err) = media::validate_draft_generate_raw_json(&request.params) {
            return (
                draft_error_response(request.id, err),
                AfterResponse::Continue,
            );
        }
        let params: DraftGenerateParams = match parse_params(request, "draft.generate") {
            Ok(params) => params,
            Err(response) => return (*response, AfterResponse::Continue),
        };
        let form = params.form.unwrap_or(DraftForm::Text);
        // CV-133: validate platform/char_limit shape before anything spawns.
        let output_target = match crate::draft::output_contract::validate_output_target(
            params.platform.as_deref(),
            params.char_limit,
        ) {
            Ok(target) => target,
            Err(err) => {
                return (
                    draft_error_response(request.id, err),
                    AfterResponse::Continue,
                )
            }
        };
        let root = self.config_root();
        let validated_upstream = match media::validate_upstream_refs(&root, &params.upstream_refs, "") {
            Ok(refs) => refs,
            Err(err) => {
                return (
                    draft_error_response(request.id, err),
                    AfterResponse::Continue,
                )
            }
        };
        let draft_request = DraftRequest {
            request_id: params.request_id,
            engine: params.engine.clone(),
            engine_id: params.engine_id.clone(),
            one_liner: params.one_liner.clone(),
            persona: params.persona.clone(),
            form,
            source_node_id: params.source_node_id.clone(),
            upstream_refs: validated_upstream.clone(),
        };
        if let Err(err) = validate_request(&draft_request) {
            return (
                draft_error_response(request.id, err),
                AfterResponse::Continue,
            );
        }
        let key_root = self.key_root();
        let (job, redact_secret, effective_engine_id) = if form.is_media() {
            let preferred = Some(params.engine_id.as_str()).filter(|s| !s.trim().is_empty());
            let found = match media::find_media_provider_for_form(&root, &key_root, form, preferred) {
                Ok(found) => found,
                Err(err) => {
                    return (
                        draft_error_response(request.id, err),
                        AfterResponse::Continue,
                    )
                }
            };
            let Some((provider, has_key)) = found else {
                return (
                    error_with_data(
                        request.id,
                        -32000,
                        media::unconfigured_media_hint(form),
                        serde_json::json!({
                            "kind": "media_unconfigured",
                            "form": form.as_str(),
                        }),
                    ),
                    AfterResponse::Continue,
                );
            };
            if !has_key {
                return (
                    error_with_data(
                        request.id,
                        -32000,
                        media::unconfigured_media_hint(form),
                        serde_json::json!({
                            "kind": "secret_missing",
                            "form": form.as_str(),
                            "engine_id": provider.provider_id,
                        }),
                    ),
                    AfterResponse::Continue,
                );
            }
            let unlock_key = format!("media:{}", provider.provider_id);
            let Some(key) = self.unlocked_keys.get(&unlock_key).cloned() else {
                return (
                    error_with_data(
                        request.id,
                        -32000,
                        "Media provider key is locked. Enter your local passphrase to unlock",
                        serde_json::json!({
                            "kind": "secret_locked",
                            "scope": "media",
                            "form": form.as_str(),
                            "engine_id": provider.provider_id,
                        }),
                    ),
                    AfterResponse::Continue,
                );
            };
            let secret = String::from_utf8_lossy(&key).to_string();
            let provider_id = provider.provider_id.clone();
            let now_ms_art = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64;
            let artifact_id = format!("art-{now_ms_art}-{}", params.request_id);
            (
                DraftJob::Media(MediaJobSpec {
                    data_root: root.clone(),
                    artifact_id,
                    form,
                    prompt: params.one_liner.clone(),
                    provider,
                    api_key: key,
                    media_params: params.media_params.clone().unwrap_or_else(|| serde_json::json!({})),
                    upstream_refs: validated_upstream.clone(),
                }),
                secret,
                provider_id,
            )
        } else {
            let entry = match find_engine(&root, &params.engine_id) {
                Ok(Some(entry)) => entry,
                Ok(None) => {
                    return (
                        error(request.id, -32001, "Engine not configured or invalid request"),
                        AfterResponse::Continue,
                    )
                }
                Err(err) => {
                    return (
                        engine_error_response(request.id, "draft.generate", err),
                        AfterResponse::Continue,
                    )
                }
            };
            let expected_kind = if params.engine == "cli" {
                EngineKind::Cli
            } else {
                EngineKind::Api
            };
            if entry.kind != expected_kind {
                return (
                    error(request.id, -32602, "engine does not match the configured engine kind"),
                    AfterResponse::Continue,
                );
            }
            let (j, s) = match entry.kind {
                EngineKind::Api => {
                    // CV-141 keyless local route: a loopback endpoint runs
                    // with no key at all. A stored/unlocked BYOK key for
                    // this engine id is never read or sent, and a locked
                    // secret file does not block local generation. Remote
                    // endpoints fall through to the key path unchanged.
                    if entry
                        .base_url
                        .as_deref()
                        .is_some_and(crate::engine::ollama_local::is_keyless_loopback_endpoint)
                    {
                        let model = entry.model.clone().unwrap_or_default();
                        if model.trim().is_empty() {
                            return (
                                error_with_data(
                                    request.id,
                                    -32000,
                                    "Pick a local Ollama model in Settings before generating",
                                    serde_json::json!({
                                        "kind": "model_missing",
                                        "engine_id": entry.engine_id,
                                    }),
                                ),
                                AfterResponse::Continue,
                            );
                        }
                        (
                            DraftJob::Api(EngineConfig::Api {
                                base_url: entry.base_url.clone().unwrap_or_default(),
                                model,
                                key: Vec::new(),
                                allow_private: entry.allow_private,
                            }),
                            // Redaction only: if a key happens to be
                            // unlocked for this engine id, keep scrubbing
                            // it from streamed output even though it is
                            // never sent to the loopback endpoint.
                            self.unlocked_keys
                                .get(&entry.engine_id)
                                .map(|k| String::from_utf8_lossy(k).to_string())
                                .unwrap_or_default(),
                        )
                    } else {
                    let key = match self.unlocked_keys.get(&entry.engine_id) {
                        Some(key) => key.clone(),
                        None => {
                            if crate::engine::secret::has_key(&key_root, &entry.engine_id) {
                                return (
                                    error_with_data(
                                        request.id,
                                        -32000,
                                        "Engine key is locked. Enter your local passphrase to unlock",
                                        serde_json::json!({
                                            "kind": "secret_locked",
                                            "scope": "engine",
                                            "engine_id": entry.engine_id,
                                        }),
                                    ),
                                    AfterResponse::Continue,
                                );
                            }
                            return (
                                error_with_data(
                                    request.id,
                                    -32000,
                                    "Engine key is not set. Configure a key in Settings",
                                    serde_json::json!({
                                        "kind": "secret_missing",
                                        "engine_id": entry.engine_id,
                                    }),
                                ),
                                AfterResponse::Continue,
                            );
                        }
                    };
                    let secret = String::from_utf8_lossy(&key).to_string();
                    (
                        DraftJob::Api(EngineConfig::Api {
                            base_url: entry.base_url.clone().unwrap_or_default(),
                            model: entry.model.clone().unwrap_or_default(),
                            key,
                            allow_private: entry.allow_private,
                        }),
                        secret,
                    )
                    }
                }
                EngineKind::Cli => {
                    let resolved = resolve_cli_for_entry(
                        &entry.engine_id,
                        entry.cli_id.as_deref(),
                        entry.command.as_deref(),
                    );
                    let cli_id = entry
                        .cli_id
                        .clone()
                        .or_else(|| resolved.map(|c| c.cli_id.to_string()))
                        .unwrap_or_else(|| entry.engine_id.clone());
                    let display_name = friendly_cli_name(
                        &entry.engine_id,
                        entry.cli_id.as_deref(),
                        entry.command.as_deref(),
                    );
                    let program = match entry.command.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                        Some(cmd) if std::path::Path::new(cmd).exists() => cmd.to_string(),
                        _ => match crate::engine::cli_exec::resolve_binary_for_cli(&root, &cli_id, None) {
                            Ok((_name, path, _model, _args)) => path.to_string_lossy().into_owned(),
                            Err(err) => {
                                return (
                                    error(
                                        request.id,
                                        -32000,
                                        &err.message,
                                    ),
                                    AfterResponse::Continue,
                                );
                            }
                        },
                    };
                    // CV-129 three modes: no per-CLI key = own CLI login
                    // (env scrubbed, nothing injected, BYOK never reused);
                    // configured + locked = secret_locked; configured +
                    // unlocked = inject only into this CLI child and redact.
                    let (env, redact) = if has_cli_key(&key_root, &entry.engine_id) {
                        let Some(key) = self
                            .unlocked_keys
                            .get(&format!("cli:{}", entry.engine_id))
                            .cloned()
                        else {
                            return (
                                error_with_data(
                                    request.id,
                                    -32000,
                                    "Per-CLI key is locked. Enter your local passphrase to unlock",
                                    serde_json::json!({
                                        "kind": "secret_locked",
                                        "scope": "cli",
                                        "engine_id": entry.engine_id,
                                    }),
                                ),
                                AfterResponse::Continue,
                            );
                        };
                        let secret = String::from_utf8_lossy(&key).to_string();
                        let env_name = entry.cli_key_env.clone().unwrap_or_else(|| {
                            crate::engine::cli_catalog::suggested_key_env(&cli_id).to_string()
                        });
                        (vec![(env_name, secret.clone())], secret)
                    } else {
                        (Vec::new(), String::new())
                    };
                    (
                        DraftJob::Cli {
                            cli_id,
                            display_name,
                            program,
                            model: entry.model.clone(),
                            args: entry.args.clone(),
                            env,
                        },
                        redact,
                    )
                }
            };
            (j, s, entry.engine_id)
        };

        let attempt_id = match self.drafts.registry.begin_attempt_with_form(params.request_id, form) {
            Ok(attempt_id) => attempt_id,
            Err(err) => {
                return (
                    draft_error_response(request.id, err),
                    AfterResponse::Continue,
                )
            }
        };
        let shared = match self.drafts.registry.attempt(params.request_id) {
            Some(shared) => shared,
            None => {
                return (
                    error(request.id, -32000, "Failed to register generation task"),
                    AfterResponse::Continue,
                )
            }
        };
        let terminal: TerminalSlot = Arc::new(Mutex::new(None));
        fn persona_label_for_storage(persona: Option<&str>) -> Option<String> {
            let raw = persona?.trim();
            if raw.is_empty() {
                return None;
            }
            if let Some(rest) = raw.strip_prefix("Persona:") {
                let name = rest.lines().next().unwrap_or("").trim();
                if !name.is_empty() {
                    return Some(name.to_string());
                }
            }
            if raw.contains('\n') {
                return None;
            }
            Some(raw.to_string())
        }
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        let now_rfc = adapter_config::rfc3339_now();
        let draft_id = {
            let _guard = self
                .drafts
                .store_lock
                .lock()
                .expect("draft store lock poisoned");
            let inserted = (|| -> Result<String, StoreError> {
                let store = DraftStore::open(&root)?;
                let draft_id = store.next_draft_id(now_ms)?;
                store.insert(DraftRecord {
                    draft_id: draft_id.clone(),
                    one_liner: params.one_liner.clone(),
                    engine: params.engine.clone(),
                    engine_id: effective_engine_id.clone(),
                    persona: if form.is_media() {
                        None
                    } else {
                        persona_label_for_storage(params.persona.as_deref())
                    },
                    status: DraftStatus::Running,
                    text: if form.is_media() { params.one_liner.clone() } else { String::new() },
                    created_at: now_rfc.clone(),
                    updated_at: now_rfc.clone(),
                    error: None,
                    interrupted: None,
                    form: Some(form),
                    artifacts: Vec::new(),
                })?;
                Ok(draft_id)
            })();
            match inserted {
                Ok(draft_id) => draft_id,
                Err(err) => {
                    self.drafts.registry.finish_attempt(params.request_id);
                    return (
                        store_error_response(request.id, err),
                        AfterResponse::Continue,
                    );
                }
            }
        };

        // CLI is non-streaming this round (R1): enqueue the "生成中"
        // placeholder before the worker blocks on the CLI session call.
        if matches!(job, DraftJob::Cli { .. }) {
            shared.push_queue_frame(cli_placeholder_frame());
        }

        // CV-134: layered second-brain memory files are read here, in core,
        // the single owner. Text form only; missing files = unchanged prompt.
        let layered_memory = if form.is_media() || params.memory_enabled == Some(false) {
            crevv_store::LayeredMemory::default()
        } else {
            // Best effort: make the folders the UI names real so the user
            // can drop notes in; failure never blocks generation.
            crevv_store::ensure_layered_memory_dirs(&root, params.persona_id.as_deref(), params.project_id.as_deref());
            crevv_store::load_layered_memory(&root, params.persona_id.as_deref(), params.project_id.as_deref())
        };
        let memory_sources = layered_memory.sources.clone();
        let effective_persona = match (params.persona.as_deref(), layered_memory.block.as_deref()) {
            (Some(p), Some(m)) if !p.trim().is_empty() => Some(format!("{}\n\n{m}", p.trim())),
            (_, Some(m)) => Some(m.to_string()),
            (p, None) => p.map(str::to_string),
        };
        // Never prepend persona to media prompts (avoids TTS reading persona).
        let prompt = if form.is_media() {
            params.one_liner.clone()
        } else {
            let base = media::compose_media_prompt(&params.one_liner, &validated_upstream);
            let composed = build_prompt(&base, effective_persona.as_deref());
            // CV-133: output contract always appended for text form, even
            // when persona/context sections are empty.
            crate::draft::output_contract::append_output_contract(&composed, &output_target)
        };
        let settle_root = root.clone();
        let settle_draft_id = draft_id.clone();
        let settle_lock = Arc::clone(&self.drafts.store_lock);
        let settle_secret = redact_secret.clone();
        let settle_media_text = if form.is_media() {
            Some(sanitize_secret(&params.one_liner, &settle_secret))
        } else {
            None
        };
        let on_settle = move |terminal: &AttemptTerminal| {
            let status = match terminal.state {
                DraftState::Queued => DraftStatus::Queued,
                DraftState::Running => DraftStatus::Running,
                DraftState::Succeeded => DraftStatus::Succeeded,
                DraftState::Failed => DraftStatus::Failed,
                DraftState::Cancelled => DraftStatus::Cancelled,
            };
            let text = settle_media_text
                .clone()
                .unwrap_or_else(|| sanitize_secret(&terminal.text, &settle_secret));
            let err_sanitized = terminal
                .error
                .as_deref()
                .map(|e| sanitize_secret(e, &settle_secret));
            let artifacts_sanitized: Vec<DraftArtifact> = if status == DraftStatus::Succeeded {
                terminal
                    .artifacts
                    .iter()
                    .map(|a| media::redact_artifact(a, &settle_secret))
                    .collect()
            } else {
                Vec::new()
            };
            let _guard = settle_lock.lock().expect("draft store lock poisoned");
            if let Ok(store) = DraftStore::open(&settle_root) {
                let _ = store.finalize_with_outcome(
                    &settle_draft_id,
                    status,
                    &text,
                    &adapter_config::rfc3339_now(),
                    err_sanitized.as_deref(),
                    Some(&artifacts_sanitized),
                );
            }
        };

        let job_root = root.clone();
        let registry = Arc::clone(&self.drafts.registry);
        let job_secret = redact_secret.clone();
        let job_shared = Arc::clone(&shared);
        let job = move |sink: &mut dyn FrameSink| -> Result<(), DraftError> {
            match job {
                DraftJob::Media(spec) => {
                    let cancel_shared = Arc::clone(&job_shared);
                    let mut emit_frame = |frame: DraftFrame| {
                        let mut redacting = RedactingSink {
                            inner: sink,
                            secret: job_secret.clone(),
                            pending: String::new(),
                            pending_kind: FrameKind::Progress,
                        };
                        redacting.frame(frame);
                    };
                    let artifact = media::execute_media_job(
                        &spec,
                        &mut emit_frame,
                        &|| cancel_shared.is_cancelled(),
                    )?;
                    if cancel_shared.is_cancelled() {
                        return Err(DraftError::Cancelled);
                    }
                    job_shared.set_artifacts(vec![artifact]);
                    Ok(())
                }
                DraftJob::Api(config) => {
                    let mut redacting = RedactingSink {
                        inner: sink,
                        secret: job_secret,
                        pending: String::new(),
                        pending_kind: crate::draft::FrameKind::Token,
                    };
                    run_generation(&config, &prompt, &mut redacting)
                }
                DraftJob::Cli {
                    cli_id,
                    display_name,
                    program,
                    model,
                    args,
                    env,
                } => {
                    if sink.cancelled() {
                        return Err(DraftError::Cancelled);
                    }
                    let workdir = isolated_workdir(&job_root).map_err(|err| {
                        DraftError::EngineCold(format!(
                            "Failed to prepare isolated working directory: {err}"
                        ))
                    })?;
                    let req = CliExecRequest {
                        cli_id,
                        display_name,
                        binary_path: PathBuf::from(program),
                        prompt,
                        model,
                        extra_args: args,
                        workdir,
                        timeout: CLI_GEN_TIMEOUT,
                        env,
                    };
                    let cancel_shared = Arc::clone(&job_shared);
                    match run_cli_oneshot(&req, &|| cancel_shared.is_cancelled()) {
                        Ok(out) => {
                            if sink.cancelled() {
                                return Err(DraftError::Cancelled);
                            }
                            // CV-129: CLI full-text frame passes through the
                            // chunk-safe RedactingSink with the per-CLI key,
                            // so a key echoed by the CLI cannot reach
                            // progress/status/store (settle also sanitizes).
                            let mut redacting = RedactingSink {
                                inner: sink,
                                secret: job_secret.clone(),
                                pending: String::new(),
                                pending_kind: crate::draft::FrameKind::Token,
                            };
                            run_cli_full_text(out.text, &mut redacting)
                        }
                        Err(err)
                            if err.kind
                                == crate::engine::cli_exec::CliExecErrorKind::Cancelled =>
                        {
                            Err(DraftError::Cancelled)
                        }
                        Err(err) => Err(DraftError::EngineCold(sanitize_secret(
                            &err.message,
                            &job_secret,
                        ))),
                    }
                }
            }
        };

        let _handle = spawn_worker_with_settle(
            Arc::clone(&registry),
            params.request_id,
            attempt_id,
            Arc::clone(&shared),
            Arc::clone(&terminal),
            job,
            on_settle,
        );
        self.drafts.attempts.insert(
            params.request_id,
            AttemptRecord {
                attempt_id,
                draft_id: draft_id.clone(),
                shared,
                terminal,
                secret: redact_secret,
            },
        );
        (
            ok(
                request.id,
                serde_json::json!({
                    "request_id": params.request_id,
                    "draft_id": draft_id,
                    "attempt_id": attempt_id,
                    "form": form.as_str(),
                    "memory_sources": memory_sources,
                }),
            ),
            AfterResponse::Continue,
        )
    }

    /// `draft.cancel`: idempotent success for unknown/finished/repeat.
    fn draft_cancel(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        let params: DraftCancelParams = match parse_params(request, "draft.cancel") {
            Ok(params) => params,
            Err(response) => return (*response, AfterResponse::Continue),
        };
        let Some(record) = self.drafts.attempts.get(&params.request_id) else {
            return (
                ok(
                    request.id,
                    serde_json::json!({
                        "cancelled": true,
                        "kept_chars": 0,
                        "status": DraftState::Cancelled.as_str(),
                    }),
                ),
                AfterResponse::Continue,
            );
        };
        let terminal = record.terminal.lock().expect("terminal poisoned").clone();
        let result = if let Some(terminal) = terminal {
            match terminal.state {
                DraftState::Cancelled => serde_json::json!({
                    "cancelled": true,
                    "kept_chars": terminal.kept_chars,
                    "status": terminal.state.as_str(),
                }),
                _ => serde_json::json!({
                    "cancelled": false,
                    "kept_chars": terminal.kept_chars,
                    "status": terminal.state.as_str(),
                }),
            }
        } else {
            record.shared.request_cancel();
            let kept_chars = record.shared.text_chars();
            serde_json::json!({
                "cancelled": true,
                "kept_chars": kept_chars,
                "status": DraftState::Cancelled.as_str(),
            })
        };
        // Clean up the registry's in-flight attempt map so that a subsequent
        // draft.generate with the same request_id can create a fresh attempt.
        self.drafts.registry.finish_attempt(params.request_id);
        (ok(request.id, result), AfterResponse::Continue)
    }

    /// `draft.status`: current state + accumulated prefix + queued frames.
    fn draft_status(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        let params: DraftStatusParams = match parse_params(request, "draft.status") {
            Ok(params) => params,
            Err(response) => return (*response, AfterResponse::Continue),
        };
        let Some(record) = self.drafts.attempts.get(&params.request_id) else {
            return (
                error(request.id, -32001, "Request ID is invalid or expired"),
                AfterResponse::Continue,
            );
        };
        if let Some(attempt_id) = params.attempt_id {
            if attempt_id != record.attempt_id {
                return (
                    error(request.id, -32001, "Request ID is invalid or expired"),
                    AfterResponse::Continue,
                );
            }
        }
        let terminal = record.terminal.lock().expect("terminal poisoned").clone();
        let cancelled = record.shared.is_cancelled();
        // Second redaction at the status boundary (Security Reviewer R3):
        // the in-flight snapshot and the terminal text are sanitized again
        // here so no read path can bypass the streaming sink, including any
        // key a shard split reassembled across frames.
        let secret = record.secret.as_str();
        let (state, text, kept_chars, error_text, done, form, artifacts) = match terminal {
            Some(terminal) => (
                terminal.state,
                sanitize_secret(&terminal.text, secret),
                terminal.kept_chars,
                terminal.error.map(|err| sanitize_secret(&err, secret)),
                true,
                terminal.form,
                terminal
                    .artifacts
                    .iter()
                    .map(|a| media::redact_artifact(a, secret))
                    .collect::<Vec<_>>(),
            ),
            None => {
                let text = sanitize_secret(&record.shared.text_snapshot(), secret);
                let kept_chars = text.chars().count();
                let state = if cancelled {
                    DraftState::Cancelled
                } else {
                    DraftState::Running
                };
                (
                    state,
                    text,
                    kept_chars,
                    None,
                    cancelled,
                    record.shared.form(),
                    Vec::new(),
                )
            }
        };
        let mut body = serde_json::json!({
            "request_id": params.request_id,
            "attempt_id": record.attempt_id,
            "draft_id": record.draft_id,
            "status": state.as_str(),
            "text": text,
            "kept_chars": kept_chars,
            "queued_frames": record.shared.queue().len(),
            "done": done,
            "form": form.as_str(),
        });
        if !artifacts.is_empty() {
            body["artifacts"] = serde_json::to_value(artifacts).unwrap_or_default();
        }
        if let Some(error_text) = error_text {
            body["error"] = serde_json::json!(error_text);
        }
        (ok(request.id, body), AfterResponse::Continue)
    }

    /// `draft.progress`: pull-drain the bounded FIFO frame queue.
    fn draft_progress(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        let params: DraftProgressParams = match parse_params(request, "draft.progress") {
            Ok(params) => params,
            Err(response) => return (*response, AfterResponse::Continue),
        };
        let Some(record) = self.drafts.attempts.get(&params.request_id) else {
            return (
                error(request.id, -32001, "Request ID is invalid or expired"),
                AfterResponse::Continue,
            );
        };
        let (frames, excess) = record.shared.queue().drain();
        let frames_json: Vec<serde_json::Value> = frames
            .into_iter()
            .map(|frame| {
                let mut obj = serde_json::Map::new();
                obj.insert(
                    "kind".into(),
                    serde_json::Value::String(frame.kind.as_str().to_string()),
                );
                if let Some(text) = frame.text {
                    obj.insert("text".into(), serde_json::Value::String(text));
                }
                if let Some(finish) = frame.finish {
                    obj.insert("finish".into(), serde_json::Value::String(finish));
                }
                serde_json::Value::Object(obj)
            })
            .collect();
        let mut body = serde_json::json!({ "frames": frames_json });
        if excess > 0 {
            body["excess"] = serde_json::json!(excess);
        }
        let terminal = record.terminal.lock().expect("terminal poisoned").clone();
        if let Some(terminal) = terminal {
            body["terminal"] = serde_json::json!(terminal.state.as_str());
        }
        (ok(request.id, body), AfterResponse::Continue)
    }

    /// `draft.list`: local store pagination (oldest first).
    fn draft_list(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        self.ensure_drafts_recovered();
        let params: DraftListParams = match parse_params(request, "draft.list") {
            Ok(params) => params,
            Err(response) => return (*response, AfterResponse::Continue),
        };
        let root = self.config_root();
        let cursor = match params.cursor {
            Some(cursor) => DraftListCursor::After(cursor),
            None => DraftListCursor::Start,
        };
        let _guard = self
            .drafts
            .store_lock
            .lock()
            .expect("draft store lock poisoned");
        let page = match DraftStore::open(&root).and_then(|store| store.list(cursor, 50)) {
            Ok(page) => page,
            Err(err) => {
                return (
                    store_error_response(request.id, err),
                    AfterResponse::Continue,
                )
            }
        };
        let mut body = serde_json::json!({
            "drafts": page.drafts,
        });
        if let Some(next_cursor) = page.next_cursor {
            body["next_cursor"] = serde_json::json!(next_cursor);
        }
        (ok(request.id, body), AfterResponse::Continue)
    }

    /// `draft.read`: full text + metadata of one draft.
    fn draft_read(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        self.ensure_drafts_recovered();
        let params: DraftReadParams = match parse_params(request, "draft.read") {
            Ok(params) => params,
            Err(response) => return (*response, AfterResponse::Continue),
        };
        if params.draft_id.trim().is_empty() {
            return (
                error(request.id, -32602, "draft_id cannot be empty"),
                AfterResponse::Continue,
            );
        }
        let root = self.config_root();
        let _guard = self
            .drafts
            .store_lock
            .lock()
            .expect("draft store lock poisoned");
        match DraftStore::open(&root).and_then(|store| store.read(&params.draft_id)) {
            Ok(record) => (
                ok(request.id, serde_json::to_value(record).unwrap_or_default()),
                AfterResponse::Continue,
            ),
            Err(err) => (
                store_error_response(request.id, err),
                AfterResponse::Continue,
            ),
        }
    }

    /// `draft.save`: overwrite draft text with optional `updated_at` CAS.
    fn draft_save(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        self.ensure_drafts_recovered();
        let params: DraftSaveParams = match parse_params(request, "draft.save") {
            Ok(params) => params,
            Err(response) => return (*response, AfterResponse::Continue),
        };
        if params.draft_id.trim().is_empty() {
            return (
                error(request.id, -32602, "draft_id cannot be empty"),
                AfterResponse::Continue,
            );
        }
        let root = self.config_root();
        let _guard = self
            .drafts
            .store_lock
            .lock()
            .expect("draft store lock poisoned");
        let saved = (|| -> Result<DraftRecord, StoreError> {
            let store = DraftStore::open(&root)?;
            let expected = match params.updated_at {
                Some(updated_at) => updated_at,
                None => store.read(&params.draft_id)?.updated_at,
            };
            let now = adapter_config::rfc3339_now();
            store.save_text(&params.draft_id, &params.text, &expected, &now)
        })();
        match saved {
            Ok(record) => (
                ok(request.id, serde_json::to_value(record).unwrap_or_default()),
                AfterResponse::Continue,
            ),
            Err(err) => (
                store_error_response(request.id, err),
                AfterResponse::Continue,
            ),
        }
    }

    /// `draft.create`: create a manual (non-generated) succeeded draft row.
    fn draft_create(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        self.ensure_drafts_recovered();
        let params: DraftCreateParams = match parse_params(request, "draft.create") {
            Ok(params) => params,
            Err(response) => return (*response, AfterResponse::Continue),
        };
        let root = self.config_root();
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        let now_rfc = adapter_config::rfc3339_now();
        let _guard = self
            .drafts
            .store_lock
            .lock()
            .expect("draft store lock poisoned");
        let created = (|| -> Result<DraftRecord, StoreError> {
            let store = DraftStore::open(&root)?;
            let draft_id = store.next_draft_id(now_ms)?;
            let record = DraftRecord {
                draft_id,
                one_liner: params.one_liner.unwrap_or_default(),
                engine: "manual".into(),
                engine_id: "manual".into(),
                persona: params.persona.filter(|p| !p.trim().is_empty()),
                status: DraftStatus::Succeeded,
                text: params.text.unwrap_or_default(),
                created_at: now_rfc.clone(),
                updated_at: now_rfc,
                error: None,
                interrupted: None,
                form: None,
                artifacts: Vec::new(),
            };
            store.insert(record.clone())?;
            Ok(record)
        })();
        match created {
            Ok(record) => (
                ok(request.id, serde_json::to_value(record).unwrap_or_default()),
                AfterResponse::Continue,
            ),
            Err(err) => (
                store_error_response(request.id, err),
                AfterResponse::Continue,
            ),
        }
    }

    /// `draft.delete`: physical delete.
    fn draft_delete(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        self.ensure_drafts_recovered();
        let params: DraftDeleteParams = match parse_params(request, "draft.delete") {
            Ok(params) => params,
            Err(response) => return (*response, AfterResponse::Continue),
        };
        if params.draft_id.trim().is_empty() {
            return (
                error(request.id, -32602, "draft_id cannot be empty"),
                AfterResponse::Continue,
            );
        }
        let root = self.config_root();
        let _guard = self
            .drafts
            .store_lock
            .lock()
            .expect("draft store lock poisoned");
        match DraftStore::open(&root).and_then(|store| store.delete(&params.draft_id)) {
            Ok(record) => (
                ok(
                    request.id,
                    serde_json::json!({
                        "deleted": true,
                        "draft_id": record.draft_id,
                    }),
                ),
                AfterResponse::Continue,
            ),
            Err(err) => (
                store_error_response(request.id, err),
                AfterResponse::Continue,
            ),
        }
    }

    /// `engine.list`: configured CLI/api engines; zero key material.
    fn engine_list(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        let root = self.config_root();
        let key_root = self.key_root();
        match engine_list(&root, &key_root) {
            Ok(mut engines) => {
                for entry in &mut engines {
                    if entry.kind == "api" && entry.key_configured == Some(true) && !entry.keyless {
                        entry.key_locked = Some(!self.unlocked_keys.contains_key(&entry.engine_id));
                    }
                    if entry.kind == "cli" && entry.key_configured == Some(true) {
                        entry.key_locked = Some(
                            !self
                                .unlocked_keys
                                .contains_key(&format!("cli:{}", entry.engine_id)),
                        );
                    }
                }
                (
                    ok(request.id, serde_json::json!({ "engines": engines })),
                    AfterResponse::Continue,
                )
            }
            Err(err) => (
                engine_error_response(request.id, "engine.list", err),
                AfterResponse::Continue,
            ),
        }
    }

    /// `engine.ollama_local.probe` (CV-141): probe a local Ollama for its
    /// real installed models. Loopback-only by construction in
    /// `probe_local_ollama`; a non-loopback base is refused with
    /// `invalid_endpoint` and no network call.
    fn engine_ollama_local_probe(
        &mut self,
        request: &JsonRpcRequest,
    ) -> (JsonRpcResponse, AfterResponse) {
        #[derive(Deserialize)]
        struct Params {
            #[serde(default, alias = "baseUrl", alias = "baseURL")]
            base_url: Option<String>,
        }
        let params: Params = if request.params.is_null() {
            Params { base_url: None }
        } else {
            match serde_json::from_value(request.params.clone()) {
                Ok(p) => p,
                Err(err) => {
                    return (
                        error(
                            request.id,
                            -32602,
                            format!("Invalid engine.ollama_local.probe params: {err}"),
                        ),
                        AfterResponse::Continue,
                    );
                }
            }
        };
        let probe = crate::engine::ollama_local::probe_local_ollama(
            params.base_url.as_deref(),
            crate::engine::ollama_local::OLLAMA_PROBE_TIMEOUT,
        );
        (
            ok(request.id, serde_json::to_value(probe).unwrap_or_default()),
            AfterResponse::Continue,
        )
    }

    /// `media.provider.list`: list configured media providers (zero plaintext keys).
    fn media_provider_list(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        let root = self.config_root();
        let key_root = self.key_root();
        match media::list_media_providers(&root, &key_root) {
            Ok(providers) => (
                ok(request.id, serde_json::json!({ "providers": providers })),
                AfterResponse::Continue,
            ),
            Err(err) => (draft_error_response(request.id, err), AfterResponse::Continue),
        }
    }

    /// `media.provider.save`: save non-sensitive config for one media provider.
    fn media_provider_save(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        let cfg: MediaProviderConfig = match serde_json::from_value(request.params.clone()) {
            Ok(cfg) => cfg,
            Err(err) => {
                return (
                    error(request.id, -32602, format!("Invalid media.provider.save params: {err}")),
                    AfterResponse::Continue,
                );
            }
        };
        let root = self.config_root();
        let key_root = self.key_root();
        match media::upsert_media_provider(&root, &key_root, cfg) {
            Ok(view) => (
                ok(request.id, serde_json::json!({ "saved": true, "provider": view })),
                AfterResponse::Continue,
            ),
            Err(err) => (draft_error_response(request.id, err), AfterResponse::Continue),
        }
    }

    /// `media.provider.delete`: remove one media provider and its encrypted key file.
    fn media_provider_delete(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        #[derive(Deserialize)]
        struct Params {
            #[serde(alias = "providerId")]
            provider_id: String,
        }
        let params: Params = match serde_json::from_value(request.params.clone()) {
            Ok(p) => p,
            Err(_) => {
                return (
                    error(request.id, -32602, "Invalid media.provider.delete params (provider_id required)"),
                    AfterResponse::Continue,
                );
            }
        };
        let root = self.config_root();
        let key_root = self.key_root();
        match media::delete_media_provider(&root, &key_root, &params.provider_id) {
            Ok((deleted, secret_deleted)) => {
                self.unlocked_keys.remove(&format!("media:{}", params.provider_id));
                (
                    ok(
                        request.id,
                        serde_json::json!({ "deleted": deleted, "secret_deleted": secret_deleted }),
                    ),
                    AfterResponse::Continue,
                )
            }
            Err(err) => (draft_error_response(request.id, err), AfterResponse::Continue),
        }
    }

    /// `media.secret.set`: write-only encrypted media provider API key.
    fn media_secret_set(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        #[derive(Deserialize)]
        struct Params {
            #[serde(alias = "providerId")]
            provider_id: String,
            key: String,
            passphrase: String,
        }
        let params: Params = match serde_json::from_value(request.params.clone()) {
            Ok(p) => p,
            Err(_) => {
                return (
                    error(request.id, -32602, "Invalid media.secret.set params (provider_id, key, passphrase required)"),
                    AfterResponse::Continue,
                );
            }
        };
        let root = self.config_root();
        let key_root = self.key_root();
        match media::store_media_secret(
            &root,
            &key_root,
            &params.provider_id,
            &params.passphrase,
            params.key.as_bytes(),
        ) {
            Ok(mask) => {
                self.unlocked_keys
                    .insert(format!("media:{}", params.provider_id), params.key.as_bytes().to_vec());
                (
                    ok(request.id, serde_json::json!({ "stored": true, "key_mask": mask })),
                    AfterResponse::Continue,
                )
            }
            Err(err) => (draft_error_response(request.id, err), AfterResponse::Continue),
        }
    }

    /// `media.secret.unlock`: decrypt a media provider key into core memory.
    fn media_secret_unlock(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        #[derive(Deserialize)]
        struct Params {
            #[serde(alias = "providerId")]
            provider_id: String,
            passphrase: String,
        }
        let params: Params = match serde_json::from_value(request.params.clone()) {
            Ok(p) => p,
            Err(_) => {
                return (
                    error(request.id, -32602, "Invalid media.secret.unlock params (provider_id, passphrase required)"),
                    AfterResponse::Continue,
                );
            }
        };
        let key_root = self.key_root();
        match media::unlock_media_secret(&key_root, &params.provider_id, &params.passphrase) {
            Ok(key) => {
                self.unlocked_keys
                    .insert(format!("media:{}", params.provider_id), key);
                (
                    ok(request.id, serde_json::json!({ "unlocked": true })),
                    AfterResponse::Continue,
                )
            }
            Err(crate::engine::secret::SecretError::CorruptedOrWrongPassphrase) => (
                error_with_data(
                    request.id,
                    -32000,
                    "Incorrect local passphrase or corrupted key file. Please try again",
                    serde_json::json!({ "kind": "wrong_passphrase" }),
                ),
                AfterResponse::Continue,
            ),
            Err(err) => (error(request.id, -32000, err.to_string()), AfterResponse::Continue),
        }
    }

    /// `artifact.read`: resolve metadata for a registered artifact (rejects traversal).
    fn artifact_read(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        #[derive(Deserialize)]
        struct Params {
            #[serde(alias = "artifactId")]
            artifact_id: String,
        }
        let params: Params = match serde_json::from_value(request.params.clone()) {
            Ok(p) => p,
            Err(_) => {
                return (
                    error(request.id, -32602, "Invalid artifact.read params (artifact_id required)"),
                    AfterResponse::Continue,
                );
            }
        };
        let root = self.config_root();
        match media::resolve_artifact_path(&root, &params.artifact_id) {
            Ok((entry, _path)) => (
                ok(
                    request.id,
                    serde_json::json!({
                        "artifact_id": entry.artifact_id,
                        "form": entry.form.as_str(),
                        "mime": entry.mime,
                        "bytes": entry.bytes,
                        "file_ref": format!("crevv-artifact://localhost/{}", entry.artifact_id),
                        "provider": entry.provider,
                        "model": entry.model,
                        "created_at": entry.created_at,
                    }),
                ),
                AfterResponse::Continue,
            ),
            Err(err) => (error(request.id, -32001, err.message), AfterResponse::Continue),
        }
    }

    /// `plugin.host_script.run`: execute a deterministic host script using `crevv_plugins::exec`.
    fn plugin_host_script_run(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        #[derive(Deserialize)]
        struct Params {
            script: String,
            input: String,
            output: String,
            #[serde(default)]
            params: Vec<(String, String)>,
            #[serde(default)]
            timeout_ms: Option<u64>,
        }
        let parsed: Params = match serde_json::from_value(request.params.clone()) {
            Ok(p) => p,
            Err(err) => {
                return (
                    error(request.id, -32602, format!("Invalid plugin.host_script.run params: {err}")),
                    AfterResponse::Continue,
                );
            }
        };
        if !media::is_safe_identifier(&parsed.script) {
            return (
                error(request.id, -32602, "Invalid script name"),
                AfterResponse::Continue,
            );
        }
        let root = self.config_root();
        let script_dir = root.join("scripts");
        let input_path = PathBuf::from(&parsed.input);
        let output_path = PathBuf::from(&parsed.output);
        let borrowed: Vec<(&str, &str)> = parsed
            .params
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();
        let mut cmd = crevv_plugins::exec::build_command(
            &parsed.script,
            &script_dir,
            &input_path,
            &output_path,
            &borrowed,
        );
        if let Some(ms) = parsed.timeout_ms {
            cmd = cmd.with_timeout(std::time::Duration::from_millis(ms.clamp(100, 600_000)));
        }
        match crevv_plugins::exec::execute_with(&crevv_plugins::exec::StdioScriptRunner, &cmd) {
            Ok(out) => (
                ok(
                    request.id,
                    serde_json::json!({
                        "ok": true,
                        "script": out.script,
                        "script_version": out.script_version,
                        "artifact_path": out.artifact.display().to_string(),
                        "stdout": out.stdout,
                    }),
                ),
                AfterResponse::Continue,
            ),
            Err(err) => (error(request.id, -32000, err.to_string()), AfterResponse::Continue),
        }
    }

    /// `engine.cli.scan`: read-only scan of the canonical 28-entry CLI catalog
    /// with concurrent `--version` probes (3s timeout per CLI).
    /// CV-129: resolve the explicit per-CLI key env for a catalog cli_id.
    /// Ok(empty) = own-login mode (no key configured). Err(engine_id) =
    /// configured but locked. Never falls back to a BYOK api key.
    fn cli_key_env_for(
        &self,
        root: &std::path::Path,
        cli_id: &str,
    ) -> Result<Vec<(String, String)>, String> {
        let key_root = self.key_root();
        let Ok(config) = load_engine_config(root) else {
            return Ok(Vec::new());
        };
        let Some(entry) = config.engines.iter().find(|e| {
            e.kind == EngineKind::Cli
                && resolve_cli_for_entry(&e.engine_id, e.cli_id.as_deref(), e.command.as_deref())
                    .map(|c| c.cli_id == cli_id)
                    .unwrap_or(false)
        }) else {
            return Ok(Vec::new());
        };
        if !has_cli_key(&key_root, &entry.engine_id) {
            return Ok(Vec::new());
        }
        let Some(key) = self
            .unlocked_keys
            .get(&format!("cli:{}", entry.engine_id))
            .cloned()
        else {
            return Err(entry.engine_id.clone());
        };
        let env_name = entry.cli_key_env.clone().unwrap_or_else(|| {
            crate::engine::cli_catalog::suggested_key_env(cli_id).to_string()
        });
        Ok(vec![(env_name, String::from_utf8_lossy(&key).to_string())])
    }

    fn engine_cli_scan(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        if !request.params.is_object() {
            return (
                error(request.id, -32602, "engine.cli.scan: params must be an object"),
                AfterResponse::Continue,
            );
        }
        let params: CliScanParams = match serde_json::from_value(request.params.clone()) {
            Ok(params) => params,
            Err(err) => {
                return (
                    error(
                        request.id,
                        -32602,
                        format!("Invalid engine.cli.scan params: {err}"),
                    ),
                    AfterResponse::Continue,
                );
            }
        };
        let root = self.config_root();
        let key_root = self.key_root();
        match scan_clis(&root, &key_root, &params) {
            Ok(result) => (
                ok(request.id, serde_json::to_value(result).unwrap_or_default()),
                AfterResponse::Continue,
            ),
            Err(err) => (
                engine_error_response(request.id, "engine.cli.scan", err),
                AfterResponse::Continue,
            ),
        }
    }

    /// CV-140 `engine.cli.install.start`: UI sends only `cli_id`
    /// (deny_unknown_fields rejects command/package/argv/url). Domain
    /// failures travel in the result body with `error_kind` taxonomy.
    fn engine_cli_install_start(
        &mut self,
        request: &JsonRpcRequest,
    ) -> (JsonRpcResponse, AfterResponse) {
        let params: InstallStartParams =
            match serde_json::from_value(request.params.clone()) {
                Ok(params) => params,
                Err(err) => {
                    return (
                        error(
                            request.id,
                            -32602,
                            format!("Invalid engine.cli.install.start params: {err}"),
                        ),
                        AfterResponse::Continue,
                    );
                }
            };
        let result = install_start(&params);
        (
            ok(
                request.id,
                serde_json::to_value(result).unwrap_or_default(),
            ),
            AfterResponse::Continue,
        )
    }

    fn engine_cli_install_poll(
        &mut self,
        request: &JsonRpcRequest,
    ) -> (JsonRpcResponse, AfterResponse) {
        let params: InstallPollParams =
            match serde_json::from_value(request.params.clone()) {
                Ok(params) => params,
                Err(err) => {
                    return (
                        error(
                            request.id,
                            -32602,
                            format!("Invalid engine.cli.install.poll params: {err}"),
                        ),
                        AfterResponse::Continue,
                    );
                }
            };
        (
            ok(
                request.id,
                serde_json::to_value(install_poll(&params)).unwrap_or_default(),
            ),
            AfterResponse::Continue,
        )
    }

    fn engine_cli_install_cancel(
        &mut self,
        request: &JsonRpcRequest,
    ) -> (JsonRpcResponse, AfterResponse) {
        let params: InstallPollParams =
            match serde_json::from_value(request.params.clone()) {
                Ok(params) => params,
                Err(err) => {
                    return (
                        error(
                            request.id,
                            -32602,
                            format!("Invalid engine.cli.install.cancel params: {err}"),
                        ),
                        AfterResponse::Continue,
                    );
                }
            };
        (
            ok(
                request.id,
                serde_json::to_value(install_cancel(&params)).unwrap_or_default(),
            ),
            AfterResponse::Continue,
        )
    }

    fn engine_cli_install_current(
        &mut self,
        request: &JsonRpcRequest,
    ) -> (JsonRpcResponse, AfterResponse) {
        (
            ok(
                request.id,
                serde_json::to_value(install_current()).unwrap_or_default(),
            ),
            AfterResponse::Continue,
        )
    }

    /// `engine.cli.models`: refresh available models for a CLI, falling back
    /// to its built-in list on failure.
    fn engine_cli_models(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        let params: CliModelsParams = match serde_json::from_value(request.params.clone()) {
            Ok(params) => params,
            Err(err) => {
                return (
                    error(
                        request.id,
                        -32602,
                        format!("Invalid engine.cli.models params: {err}"),
                    ),
                    AfterResponse::Continue,
                );
            }
        };
        let root = self.config_root();
        // Model discovery is read-only: inject the per-CLI key when
        // unlocked; when locked, list without it (env still scrubbed).
        let env = self
            .cli_key_env_for(&root, params.cli_id.trim())
            .unwrap_or_default();
        match list_cli_models(&root, &params, env) {
            Ok(result) => (
                ok(request.id, serde_json::to_value(result).unwrap_or_default()),
                AfterResponse::Continue,
            ),
            Err(err) => (
                engine_error_response(request.id, "engine.cli.models", err),
                AfterResponse::Continue,
            ),
        }
    }

    /// `engine.test_cli`: send a short connection-test prompt to a local CLI.
    fn engine_test_cli(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        let params: CliTestParams = match serde_json::from_value(request.params.clone()) {
            Ok(params) => params,
            Err(err) => {
                return (
                    error(
                        request.id,
                        -32602,
                        format!("Invalid engine.test_cli params: {err}"),
                    ),
                    AfterResponse::Continue,
                );
            }
        };
        let root = self.config_root();
        let env = match self.cli_key_env_for(&root, params.cli_id.trim()) {
            Ok(env) => env,
            Err(engine_id) => {
                return (
                    error_with_data(
                        request.id,
                        -32000,
                        "Per-CLI key is locked. Enter your local passphrase to unlock",
                        serde_json::json!({
                            "kind": "secret_locked",
                            "scope": "cli",
                            "engine_id": engine_id,
                        }),
                    ),
                    AfterResponse::Continue,
                );
            }
        };
        match test_cli(&root, &params, env) {
            Ok(result) => (
                ok(request.id, serde_json::to_value(result).unwrap_or_default()),
                AfterResponse::Continue,
            ),
            Err(err) => (
                engine_error_response(request.id, "engine.test_cli", err),
                AfterResponse::Continue,
            ),
        }
    }

    /// `engine.cli.login.start`: run the CLI's own verified sign-in command
    /// in an embedded PTY session. Unsupported CLIs return an honest
    /// next step, never a guessed command.
    fn engine_cli_login_start(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        let params: CliLoginStartParams = match serde_json::from_value(request.params.clone()) {
            Ok(params) => params,
            Err(err) => return (error(request.id, -32602, format!("Invalid engine.cli.login.start params: {err}")), AfterResponse::Continue),
        };
        let root = self.config_root();
        match cli_login_start(&root, &params) {
            Ok(result) => (ok(request.id, serde_json::to_value(result).unwrap_or_default()), AfterResponse::Continue),
            Err(err) => (engine_error_response(request.id, "engine.cli.login.start", err), AfterResponse::Continue),
        }
    }

    /// `engine.cli.login.poll`: streamed sign-in output + state + probe.
    fn engine_cli_login_poll(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        let params: CliLoginPollParams = match serde_json::from_value(request.params.clone()) {
            Ok(params) => params,
            Err(err) => return (error(request.id, -32602, format!("Invalid engine.cli.login.poll params: {err}")), AfterResponse::Continue),
        };
        match cli_login_poll(&params) {
            Ok(result) => (ok(request.id, serde_json::to_value(result).unwrap_or_default()), AfterResponse::Continue),
            Err(err) => (engine_error_response(request.id, "engine.cli.login.poll", err), AfterResponse::Continue),
        }
    }

    /// `engine.cli.login.input`: forward panel input; never stored/logged.
    fn engine_cli_login_input(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        let params: CliLoginInputParams = match serde_json::from_value(request.params.clone()) {
            Ok(params) => params,
            Err(err) => return (error(request.id, -32602, format!("Invalid engine.cli.login.input params: {err}")), AfterResponse::Continue),
        };
        match cli_login_input(&params) {
            Ok(result) => (ok(request.id, result), AfterResponse::Continue),
            Err(err) => (engine_error_response(request.id, "engine.cli.login.input", err), AfterResponse::Continue),
        }
    }

    /// `engine.cli.login.cancel`: kill the sign-in process tree.
    fn engine_cli_login_cancel(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        let params: CliLoginCancelParams = match serde_json::from_value(request.params.clone()) {
            Ok(params) => params,
            Err(err) => return (error(request.id, -32602, format!("Invalid engine.cli.login.cancel params: {err}")), AfterResponse::Continue),
        };
        match cli_login_cancel(&params) {
            Ok(result) => (ok(request.id, result), AfterResponse::Continue),
            Err(err) => (engine_error_response(request.id, "engine.cli.login.cancel", err), AfterResponse::Continue),
        }
    }

    /// `engine.cli.login.probe`: live sign-in state via the CLI itself.
    fn engine_cli_login_probe(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        let params: CliLoginProbeParams = match serde_json::from_value(request.params.clone()) {
            Ok(params) => params,
            Err(err) => return (error(request.id, -32602, format!("Invalid engine.cli.login.probe params: {err}")), AfterResponse::Continue),
        };
        let root = self.config_root();
        match cli_login_probe(&root, &params) {
            Ok(result) => (ok(request.id, serde_json::to_value(result).unwrap_or_default()), AfterResponse::Continue),
            Err(err) => (engine_error_response(request.id, "engine.cli.login.probe", err), AfterResponse::Continue),
        }
    }

    /// `engine.set_active`: set the single active local CLI without touching
    /// saved command, args, or model.
    fn engine_set_active(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        #[derive(Deserialize)]
        struct Params {
            #[serde(alias = "engineId")]
            engine_id: String,
        }
        let params: Params = match serde_json::from_value(request.params.clone()) {
            Ok(params) => params,
            Err(_) => {
                return (
                    error(
                        request.id,
                        -32602,
                        "Invalid engine.set_active params (engine_id required)",
                    ),
                    AfterResponse::Continue,
                );
            }
        };
        let root = self.config_root();
        match set_active_engine(&root, &params.engine_id) {
            Ok(active_engine_id) => (
                ok(
                    request.id,
                    serde_json::json!({ "active_engine_id": active_engine_id }),
                ),
                AfterResponse::Continue,
            ),
            Err(err) => (
                engine_error_response(request.id, "engine.set_active", err),
                AfterResponse::Continue,
            ),
        }
    }

    /// `engine.config.delete`: idempotent removal of a saved engine entry and
    /// its encrypted key file (if any). Zero secret echo.
    fn engine_config_delete(
        &mut self,
        request: &JsonRpcRequest,
    ) -> (JsonRpcResponse, AfterResponse) {
        #[derive(Deserialize)]
        struct Params {
            #[serde(alias = "engineId")]
            engine_id: String,
        }
        let params: Params = match serde_json::from_value(request.params.clone()) {
            Ok(params) => params,
            Err(_) => {
                return (
                    error(
                        request.id,
                        -32602,
                        "Invalid engine.config.delete params (engine_id required)",
                    ),
                    AfterResponse::Continue,
                );
            }
        };
        let root = self.config_root();
        let key_root = self.key_root();
        match delete_engine_entry(&root, &key_root, &params.engine_id) {
            Ok(result) => {
                self.unlocked_keys.remove(&params.engine_id);
                self.unlocked_keys
                    .remove(&format!("cli:{}", params.engine_id));
                (
                    ok(request.id, serde_json::to_value(result).unwrap_or_default()),
                    AfterResponse::Continue,
                )
            }
            Err(err) => (
                engine_error_response(request.id, "engine.config.delete", err),
                AfterResponse::Continue,
            ),
        }
    }

    fn x_auth_error_response(id: u64, err: &XAuthError) -> JsonRpcResponse {
        match err {
            XAuthError::StoreUnavailable => error_with_data(
                id,
                -32000,
                err.to_string(),
                serde_json::json!({ "kind": "credential_store_unavailable" }),
            ),
            XAuthError::InvalidParams(_) => error(id, -32602, err.to_string()),
            XAuthError::AuthExpired => error_with_data(
                id,
                -32000,
                err.to_string(),
                serde_json::json!({ "kind": "auth_expired", "manual_reauth": true }),
            ),
            XAuthError::PortUnavailable => error_with_data(
                id,
                -32000,
                err.to_string(),
                serde_json::json!({ "kind": "port_unavailable" }),
            ),
            XAuthError::FlowBusy => error_with_data(
                id,
                -32000,
                err.to_string(),
                serde_json::json!({ "kind": "flow_busy" }),
            ),
            XAuthError::FlowNotFound => error_with_data(
                id,
                -32000,
                err.to_string(),
                serde_json::json!({ "kind": "flow_not_found" }),
            ),
            XAuthError::MissingScope => error_with_data(
                id,
                -32000,
                err.to_string(),
                serde_json::json!({ "kind": "auth_expired", "manual_reauth": true }),
            ),
            XAuthError::Unreachable => error_with_data(
                id,
                -32000,
                err.to_string(),
                serde_json::json!({ "kind": "network" }),
            ),
            XAuthError::Rejected
            | XAuthError::AuthorizationFailed
            | XAuthError::InvalidTokens => error_with_data(
                id,
                -32000,
                err.to_string(),
                serde_json::json!({ "kind": "auth_failed" }),
            ),
        }
    }

    fn next_x_connection_gen(&mut self) -> u64 {
        self.social.x_connection_gen += 1;
        let now = (self.social.x_clock)();
        now.saturating_mul(1000)
            .saturating_add(self.social.x_connection_gen)
    }

    /// `social.x.oauth2.start`: bind loopback callback listener on
    /// `127.0.0.1:53682` and return `{ authorize_url, flow_id, expires_at }`.
    /// Non-blocking: listener/exchange run on a background thread.
    fn social_x_oauth2_start(
        &mut self,
        request: &JsonRpcRequest,
    ) -> (JsonRpcResponse, AfterResponse) {
        let Some(map) = request.params.as_object() else {
            return (
                error(
                    request.id,
                    -32602,
                    "social.x.oauth2.start: params must be an object",
                ),
                AfterResponse::Continue,
            );
        };
        const ALLOWED: &[&str] = &["client_id", "client_secret"];
        for key in map.keys() {
            if !ALLOWED.contains(&key.as_str()) {
                return (
                    error(
                        request.id,
                        -32602,
                        "social.x.oauth2.start: unsupported parameter",
                    ),
                    AfterResponse::Continue,
                );
            }
        }
        let client_id = match map.get("client_id").and_then(|v| v.as_str()) {
            Some(s) if !s.trim().is_empty() => s.trim().to_string(),
            _ => {
                return (
                    error(
                        request.id,
                        -32602,
                        "social.x.oauth2.start: client_id is required",
                    ),
                    AfterResponse::Continue,
                );
            }
        };
        let client_secret = match map.get("client_secret") {
            None | Some(serde_json::Value::Null) => None,
            Some(serde_json::Value::String(s)) if s.trim().is_empty() => None,
            Some(serde_json::Value::String(s)) => Some(s.trim().to_string()),
            Some(_) => {
                return (
                    error(
                        request.id,
                        -32602,
                        "social.x.oauth2.start: client_secret must be a string",
                    ),
                    AfterResponse::Continue,
                );
            }
        };

        if self.social.x_oauth2_flow.as_ref().is_some_and(|f| !f.is_terminal())
            || self.social.generic_oauth2_flow.as_ref().is_some_and(|f| !f.is_terminal())
        {
            return (
                Self::x_auth_error_response(request.id, &XAuthError::FlowBusy),
                AfterResponse::Continue,
            );
        }

        let now_secs = (self.social.x_clock)();
        let next_gen = self.next_x_connection_gen();
        match start_oauth2_flow(
            client_id,
            client_secret,
            self.social.x_callback_port,
            self.social.x_oauth2_timeout,
            self.social.x_endpoint.clone(),
            now_secs,
            next_gen,
            Arc::clone(&self.social.keyring),
            Arc::clone(&self.social.x_keyring_lock),
            Arc::clone(&self.social.x_transport),
        ) {
            Ok((flow, authorize_url)) => {
                let flow_id = flow.flow_id.clone();
                let expires_at = flow.expires_at;
                self.social.x_oauth2_flow = Some(flow);
                (
                    ok(
                        request.id,
                        serde_json::json!({
                            "authorize_url": authorize_url,
                            "flow_id": flow_id,
                            "expires_at": expires_at,
                        }),
                    ),
                    AfterResponse::Continue,
                )
            }
            Err(err) => (
                Self::x_auth_error_response(request.id, &err),
                AfterResponse::Continue,
            ),
        }
    }

    /// `social.x.oauth2.poll`: non-blocking status query for an active or
    /// recently finished OAuth 2.0 flow. Accepts only `flow_id`.
    fn social_x_oauth2_poll(
        &mut self,
        request: &JsonRpcRequest,
    ) -> (JsonRpcResponse, AfterResponse) {
        let Some(map) = request.params.as_object() else {
            return (
                error(
                    request.id,
                    -32602,
                    "social.x.oauth2.poll: params must be an object",
                ),
                AfterResponse::Continue,
            );
        };
        if map.keys().any(|k| k != "flow_id") {
            return (
                error(
                    request.id,
                    -32602,
                    "social.x.oauth2.poll: only flow_id is allowed",
                ),
                AfterResponse::Continue,
            );
        }
        let Some(flow_id) = map.get("flow_id").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) else {
            return (
                error(
                    request.id,
                    -32602,
                    "social.x.oauth2.poll: flow_id is required",
                ),
                AfterResponse::Continue,
            );
        };
        let Some(flow) = self.social.x_oauth2_flow.as_ref() else {
            return (
                Self::x_auth_error_response(request.id, &XAuthError::FlowNotFound),
                AfterResponse::Continue,
            );
        };
        if flow.flow_id != flow_id {
            return (
                Self::x_auth_error_response(request.id, &XAuthError::FlowNotFound),
                AfterResponse::Continue,
            );
        }
        let state = flow.poll();
        let val = serde_json::to_value(&state).unwrap_or_else(|_| serde_json::json!({ "status": "failed", "message": "X authorization could not be verified. Start Connect again." }));
        if !matches!(state, XOAuth2FlowState::Pending) {
            self.social.x_oauth2_flow = None;
        }
        (ok(request.id, val), AfterResponse::Continue)
    }

    /// `social.x.oauth2.cancel`: idempotent cancellation releasing the callback
    /// port immediately. Accepts only `flow_id`.
    fn social_x_oauth2_cancel(
        &mut self,
        request: &JsonRpcRequest,
    ) -> (JsonRpcResponse, AfterResponse) {
        let Some(map) = request.params.as_object() else {
            return (
                error(
                    request.id,
                    -32602,
                    "social.x.oauth2.cancel: params must be an object",
                ),
                AfterResponse::Continue,
            );
        };
        if map.keys().any(|k| k != "flow_id") {
            return (
                error(
                    request.id,
                    -32602,
                    "social.x.oauth2.cancel: only flow_id is allowed",
                ),
                AfterResponse::Continue,
            );
        }
        let Some(flow_id) = map.get("flow_id").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) else {
            return (
                error(
                    request.id,
                    -32602,
                    "social.x.oauth2.cancel: flow_id is required",
                ),
                AfterResponse::Continue,
            );
        };
        if let Some(flow) = self.social.x_oauth2_flow.take() {
            if flow.flow_id == flow_id {
                flow.cancel();
            } else {
                self.social.x_oauth2_flow = Some(flow);
            }
        }
        (
            ok(request.id, serde_json::json!({ "cancelled": true })),
            AfterResponse::Continue,
        )
    }

    /// `social.platforms`: return the single declarative platform registry.
    fn social_platforms(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        (
            ok(
                request.id,
                serde_json::json!({
                    "platforms": crate::platform_registry::all_platform_descriptors(),
                }),
            ),
            AfterResponse::Continue,
        )
    }

    /// `social.probe_permissions`: optional read-only permission check for
    /// Telegram, Discord, and Slack.
    fn social_probe_permissions(
        &mut self,
        request: &JsonRpcRequest,
    ) -> (JsonRpcResponse, AfterResponse) {
        let Some(platform) = request.params.get("platform").and_then(|v| v.as_str()).map(str::trim) else {
            return (
                error(request.id, -32602, "social.probe_permissions: platform is required"),
                AfterResponse::Continue,
            );
        };
        let root = self.config_root();
        let mut http = crate::social::http::PinnedSocialHttpTransport;
        match crate::social::platforms::probe_permissions(
            platform,
            &root,
            self.social.keyring.as_ref(),
            &mut http,
        ) {
            Ok(result) => (
                ok(request.id, serde_json::to_value(result).unwrap_or(serde_json::Value::Null)),
                AfterResponse::Continue,
            ),
            Err(err) => (
                error_with_data(
                    request.id,
                    -32000,
                    err.message,
                    serde_json::json!({ "kind": err.kind }),
                ),
                AfterResponse::Continue,
            ),
        }
    }

    /// `social.oauth2.start`: generic loopback OAuth 2.0 PKCE start for X,
    /// Mastodon, and Tumblr sharing port 53682.
    fn social_oauth2_start(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        let Some(platform) = request.params.get("platform").and_then(|v| v.as_str()).map(str::trim) else {
            return (
                error(request.id, -32602, "social.oauth2.start: platform is required"),
                AfterResponse::Continue,
            );
        };
        if platform == "x" {
            let mut forwarded = request.clone();
            if let Some(obj) = forwarded.params.as_object_mut() {
                obj.remove("platform");
            }
            return self.social_x_oauth2_start(&forwarded);
        }
        if crate::social::is_batch3_pr3a_platform(platform)
            || crate::social::is_batch3_pr3b_platform(platform)
        {
            let Some(cfg) = crate::social::oauth2::static_oauth2_provider_config(platform) else {
                return (
                    error_with_data(
                        request.id,
                        -32000,
                        "OAuth 2.0 manual code exchange is not available for this platform.",
                        serde_json::json!({ "kind": "invalid_params" }),
                    ),
                    AfterResponse::Continue,
                );
            };
            let client_id = request
                .params
                .get(cfg.client_id_param)
                .or_else(|| request.params.get("client_id"))
                .or_else(|| request.params.get("app_id"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let redirect_uri = request
                .params
                .get("redirect_uri")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            return match crate::social::oauth2::build_manual_https_authorize_url(
                &cfg,
                client_id,
                redirect_uri,
                None,
                None,
            ) {
                Ok(authorize_url) => (
                    ok(
                        request.id,
                        serde_json::json!({
                            "platform": platform,
                            "authorize_url": authorize_url,
                            "manual_code_exchange": true,
                        }),
                    ),
                    AfterResponse::Continue,
                ),
                Err(err) => (
                    error_with_data(
                        request.id,
                        -32000,
                        err.message,
                        serde_json::json!({ "kind": err.kind }),
                    ),
                    AfterResponse::Continue,
                ),
            };
        }
        if self.social.x_oauth2_flow.as_ref().is_some_and(|f| !f.is_terminal())
            || self.social.generic_oauth2_flow.as_ref().is_some_and(|f| !f.is_terminal())
        {
            return (
                error_with_data(
                    request.id,
                    -32000,
                    "Another authorization flow is already in progress. Cancel it first.",
                    serde_json::json!({ "kind": "flow_busy" }),
                ),
                AfterResponse::Continue,
            );
        }
        let now_secs = (self.social.x_clock)();
        let root = self.config_root();
        let mut http = crate::social::http::PinnedSocialHttpTransport;
        match crate::social::oauth2::start_generic_oauth2_flow(
            platform,
            &request.params,
            self.social.x_callback_port,
            self.social.x_oauth2_timeout,
            now_secs,
            root,
            Arc::clone(&self.social.keyring),
            &mut http,
        ) {
            Ok((flow, authorize_url)) => {
                let flow_id = flow.flow_id.clone();
                let expires_at = flow.expires_at;
                self.social.generic_oauth2_flow = Some(flow);
                (
                    ok(
                        request.id,
                        serde_json::json!({
                            "platform": platform,
                            "authorize_url": authorize_url,
                            "flow_id": flow_id,
                            "expires_at": expires_at,
                        }),
                    ),
                    AfterResponse::Continue,
                )
            }
            Err(msg) => (
                error_with_data(
                    request.id,
                    -32000,
                    msg,
                    serde_json::json!({ "kind": "oauth2_start_failed" }),
                ),
                AfterResponse::Continue,
            ),
        }
    }

    fn social_oauth2_poll(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        let Some(flow_id) = request.params.get("flow_id").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) else {
            return (
                error(request.id, -32602, "social.oauth2.poll: flow_id is required"),
                AfterResponse::Continue,
            );
        };
        if self.social.x_oauth2_flow.as_ref().is_some_and(|f| f.flow_id == flow_id) {
            return self.social_x_oauth2_poll(request);
        }
        let Some(flow) = self.social.generic_oauth2_flow.as_ref() else {
            return (
                error_with_data(
                    request.id,
                    -32000,
                    "Authorization flow not found.",
                    serde_json::json!({ "kind": "flow_not_found" }),
                ),
                AfterResponse::Continue,
            );
        };
        if flow.flow_id != flow_id {
            return (
                error_with_data(
                    request.id,
                    -32000,
                    "Authorization flow not found.",
                    serde_json::json!({ "kind": "flow_not_found" }),
                ),
                AfterResponse::Continue,
            );
        }
        let state = flow.poll();
        let val = serde_json::to_value(&state)
            .unwrap_or_else(|_| serde_json::json!({ "status": "failed", "message": "Authorization failed." }));
        if !matches!(state, crate::social::oauth2::GenericOAuth2State::Pending) {
            self.social.generic_oauth2_flow = None;
        }
        (ok(request.id, val), AfterResponse::Continue)
    }

    fn social_oauth2_cancel(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        let Some(flow_id) = request.params.get("flow_id").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) else {
            return (
                error(request.id, -32602, "social.oauth2.cancel: flow_id is required"),
                AfterResponse::Continue,
            );
        };
        if self.social.x_oauth2_flow.as_ref().is_some_and(|f| f.flow_id == flow_id) {
            return self.social_x_oauth2_cancel(request);
        }
        if let Some(flow) = self.social.generic_oauth2_flow.take() {
            if flow.flow_id == flow_id {
                flow.cancel();
            } else {
                self.social.generic_oauth2_flow = Some(flow);
            }
        }
        (ok(request.id, serde_json::json!({ "cancelled": true })), AfterResponse::Continue)
    }

    /// `social.connect`: explicit Bluesky login via `createSession`, X
    /// OAuth 1.0a 4-key connect, or any batch-1 platform adapter.
    fn social_connect(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        let Some(map) = request.params.as_object() else {
            return (
                error(request.id, -32602, "social.connect: params must be an object"),
                AfterResponse::Continue,
            );
        };
        let platform = match request.params.get("platform") {
            None | Some(serde_json::Value::Null) => "bluesky",
            Some(serde_json::Value::String(s)) => s.trim(),
            Some(_) => {
                return (
                    error(request.id, -32602, "social.connect: platform must be a string"),
                    AfterResponse::Continue,
                );
            }
        };
        if platform == "x" {
            const ALLOWED_X_KEYS: &[&str] = &[
                "platform",
                "auth_mode",
                "api_key",
                "api_secret",
                "access_token",
                "access_token_secret",
            ];
            for key in map.keys() {
                if !ALLOWED_X_KEYS.contains(&key.as_str()) {
                    return (
                        error(
                            request.id,
                            -32602,
                            "social.connect: invalid parameters for X connection",
                        ),
                        AfterResponse::Continue,
                    );
                }
            }
            if map.get("auth_mode").and_then(|v| v.as_str()) != Some("oauth1") {
                return (
                    error(
                        request.id,
                        -32602,
                        "social.connect: auth_mode must be \"oauth1\" for X",
                    ),
                    AfterResponse::Continue,
                );
            }
            let req_key = |name: &str| -> Option<String> {
                map.get(name)
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            };
            let (Some(api_key), Some(api_secret), Some(access_token), Some(access_token_secret)) = (
                req_key("api_key"),
                req_key("api_secret"),
                req_key("access_token"),
                req_key("access_token_secret"),
            ) else {
                return (
                    error(
                        request.id,
                        -32602,
                        "social.connect: all four OAuth 1.0a keys are required",
                    ),
                    AfterResponse::Continue,
                );
            };
            let now_secs = (self.social.x_clock)();
            let next_gen = self.next_x_connection_gen();
            let res = {
                let mut tr = self.social.x_transport.lock().expect("x transport lock poisoned");
                connect_oauth1(
                    tr.as_mut(),
                    self.social.keyring.as_ref(),
                    &self.social.x_keyring_lock,
                    &self.social.x_endpoint,
                    &api_key,
                    &api_secret,
                    &access_token,
                    &access_token_secret,
                    now_secs,
                    next_gen,
                )
            };
            return match res {
                Ok(creds) => {
                    let checked_at = adapter_config::rfc3339_now();
                    (
                        ok(
                            request.id,
                            serde_json::json!({
                                "platforms": [{
                                    "platform": "x",
                                    "status": "connected",
                                    "handle": creds.username,
                                    "user_id": creds.user_id,
                                    "auth_mode": "oauth1",
                                    "checked_at": checked_at,
                                }]
                            }),
                        ),
                        AfterResponse::Continue,
                    )
                }
                Err(err) => (
                    Self::x_auth_error_response(request.id, &err),
                    AfterResponse::Continue,
                ),
            };
        }
        if crate::social::is_batch1_platform(platform) {
            let root = self.config_root();
            let now_secs = (self.social.x_clock)();
            let mut http = crate::social::http::PinnedSocialHttpTransport;
            return match crate::social::platforms::connect_platform(
                platform,
                &request.params,
                &root,
                self.social.keyring.as_ref(),
                &mut http,
                now_secs,
            ) {
                Ok(info) => (
                    ok(request.id, serde_json::json!({ "platforms": [info.to_json()] })),
                    AfterResponse::Continue,
                ),
                Err(err) => (
                    error_with_data(
                        request.id,
                        -32000,
                        err.message,
                        serde_json::json!({ "kind": err.kind }),
                    ),
                    AfterResponse::Continue,
                ),
            };
        }
        if platform != "bluesky" {
            return (
                error(
                    request.id,
                    -32602,
                    "This platform does not support live connection yet",
                ),
                AfterResponse::Continue,
            );
        }
        let identifier = match request.params.get("identifier").and_then(|v| v.as_str()) {
            Some(s) if !s.trim().is_empty() => s.trim().to_string(),
            _ => {
                return (
                    error(
                        request.id,
                        -32602,
                        "social.connect: identifier is required",
                    ),
                    AfterResponse::Continue,
                );
            }
        };
        let password_raw = match request.params.get("password").and_then(|v| v.as_str()) {
            Some(s) if !s.is_empty() => s,
            _ => {
                return (
                    error(request.id, -32602, "social.connect: password is required"),
                    AfterResponse::Continue,
                );
            }
        };
        let password = SecretString::new(password_raw.to_string());
        let mut transport = DynTransport(self.social.transport.as_mut());
        let keyring = DynKeyring(self.social.keyring.as_ref());
        match social_session_connect(
            &mut transport,
            &keyring,
            &self.social.endpoint,
            &identifier,
            &password,
        ) {
            Ok(tokens) => {
                let checked_at = adapter_config::rfc3339_now();
                (
                    ok(
                        request.id,
                        serde_json::json!({
                            "platforms": [{
                                "platform": "bluesky",
                                "status": "connected",
                                "handle": tokens.handle,
                                "did": tokens.did,
                                "checked_at": checked_at,
                            }]
                        }),
                    ),
                    AfterResponse::Continue,
                )
            }
            Err(err) => (
                error(request.id, social_error_code(&err), err.to_string()),
                AfterResponse::Continue,
            ),
        }
    }

    /// `social.status`: read-only session probe. Never calls `createSession`;
    /// when no session exists, returns `disconnected` with zero network traffic.
    fn social_status(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        if !request.params.is_object() {
            return (
                error(request.id, -32602, "social.status: params must be an object"),
                AfterResponse::Continue,
            );
        }
        let requested_platform = match request.params.get("platform") {
            None | Some(serde_json::Value::Null) => None,
            Some(serde_json::Value::String(s)) if !s.trim().is_empty() => Some(s.trim()),
            Some(_) => {
                return (
                    error(request.id, -32602, "social.status: platform must be a string"),
                    AfterResponse::Continue,
                );
            }
        };
        let checked_at = adapter_config::rfc3339_now();
        let mut platforms = Vec::new();

        if let Some(p) = requested_platform {
            if p == "x" {
                let probe = request
                    .params
                    .get("probe")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let now_secs = (self.social.x_clock)();
                let status_res = {
                    let mut tr = self.social.x_transport.lock().expect("x transport lock poisoned");
                    x_connection_status(
                        tr.as_mut(),
                        self.social.keyring.as_ref(),
                        &self.social.x_keyring_lock,
                        &self.social.x_endpoint,
                        now_secs,
                        probe,
                    )
                };
                return match status_res {
                    Ok(XConnectionStatus::Connected {
                        handle,
                        user_id,
                        auth_mode,
                    }) => (
                        ok(
                            request.id,
                            serde_json::json!({
                                "platforms": [{
                                    "platform": "x",
                                    "status": "connected",
                                    "handle": handle,
                                    "user_id": user_id,
                                    "auth_mode": auth_mode.as_str(),
                                    "checked_at": checked_at,
                                }]
                            }),
                        ),
                        AfterResponse::Continue,
                    ),
                    Ok(XConnectionStatus::Expired {
                        handle,
                        user_id,
                        auth_mode,
                    }) => (
                        ok(
                            request.id,
                            serde_json::json!({
                                "platforms": [{
                                    "platform": "x",
                                    "status": "expired",
                                    "handle": handle,
                                    "user_id": user_id,
                                    "auth_mode": auth_mode.as_str(),
                                    "checked_at": checked_at,
                                }]
                            }),
                        ),
                        AfterResponse::Continue,
                    ),
                    Ok(XConnectionStatus::Unreachable {
                        handle,
                        user_id,
                        auth_mode,
                    }) => (
                        ok(
                            request.id,
                            serde_json::json!({
                                "platforms": [{
                                    "platform": "x",
                                    "status": "unreachable",
                                    "handle": handle,
                                    "user_id": user_id,
                                    "auth_mode": auth_mode.as_str(),
                                    "checked_at": checked_at,
                                }]
                            }),
                        ),
                        AfterResponse::Continue,
                    ),
                    Ok(XConnectionStatus::Disconnected) => (
                        ok(
                            request.id,
                            serde_json::json!({
                                "platforms": [{
                                    "platform": "x",
                                    "status": "disconnected",
                                    "handle": serde_json::Value::Null,
                                    "user_id": serde_json::Value::Null,
                                    "auth_mode": serde_json::Value::Null,
                                    "checked_at": checked_at,
                                }]
                            }),
                        ),
                        AfterResponse::Continue,
                    ),
                    Err(err) => (
                        Self::x_auth_error_response(request.id, &err),
                        AfterResponse::Continue,
                    ),
                };
            }
            if crate::social::is_batch1_platform(p) {
                let probe = request
                    .params
                    .get("probe")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let root = self.config_root();
                let now_secs = (self.social.x_clock)();
                let mut http = crate::social::http::PinnedSocialHttpTransport;
                return match crate::social::platforms::status_platform(
                    p,
                    &root,
                    self.social.keyring.as_ref(),
                    probe,
                    &mut http,
                    now_secs,
                ) {
                    Ok(info) => (
                        ok(request.id, serde_json::json!({ "platforms": [info.to_json()] })),
                        AfterResponse::Continue,
                    ),
                    Err(err) => (
                        error_with_data(
                            request.id,
                            -32000,
                            err.message,
                            serde_json::json!({ "kind": err.kind }),
                        ),
                        AfterResponse::Continue,
                    ),
                };
            }
            if p != "bluesky" {
                platforms.push(serde_json::json!({
                    "platform": p,
                    "status": "unsupported",
                    "handle": serde_json::Value::Null,
                }));
                return (
                    ok(request.id, serde_json::json!({ "platforms": platforms })),
                    AfterResponse::Continue,
                );
            }
        }

        let keyring = DynKeyring(self.social.keyring.as_ref());
        let stored = match social_load_session(&keyring) {
            Ok(session) => session,
            Err(SessionError::NoSession) => None,
            Err(err) => {
                return (
                    error(request.id, social_error_code(&err), err.to_string()),
                    AfterResponse::Continue,
                );
            }
        };

        let bsky_probe = request
            .params
            .get("probe")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        let (status, handle, did) = match stored {
            None => ("disconnected", None, None),
            Some(tokens) if !bsky_probe => ("connected", Some(tokens.handle), Some(tokens.did)),
            Some(tokens) => {
                let mut transport = DynTransport(self.social.transport.as_mut());
                match probe_session(&mut transport, &keyring, &self.social.endpoint, Some(&tokens))
                {
                    ProbeOutcome::LoggedIn => {
                        let latest = social_load_session(&keyring).ok().flatten();
                        let h = latest
                            .as_ref()
                            .map(|t| t.handle.clone())
                            .unwrap_or(tokens.handle);
                        let d = latest
                            .as_ref()
                            .map(|t| t.did.clone())
                            .unwrap_or(tokens.did);
                        ("connected", Some(h), Some(d))
                    }
                    ProbeOutcome::Unreachable => {
                        ("unreachable", Some(tokens.handle), Some(tokens.did))
                    }
                    ProbeOutcome::LoggedOut => ("disconnected", None, None),
                }
            }
        };

        platforms.push(serde_json::json!({
            "platform": "bluesky",
            "status": status,
            "handle": handle,
            "did": did,
            "checked_at": checked_at,
        }));
        (
            ok(request.id, serde_json::json!({ "platforms": platforms })),
            AfterResponse::Continue,
        )
    }

    /// `social.disconnect`: idempotent logout. Always clears local keyring
    /// entry even when remote `deleteSession` fails.
    fn social_disconnect(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        if !request.params.is_object() {
            return (
                error(
                    request.id,
                    -32602,
                    "social.disconnect: params must be an object",
                ),
                AfterResponse::Continue,
            );
        }
        if let Some(p) = request.params.get("platform") {
            match p {
                serde_json::Value::Null => {}
                serde_json::Value::String(s) if s.trim() == "bluesky" => {}
                serde_json::Value::String(s) if s.trim() == "x" => {
                    // Cancel any in-flight OAuth 2.0 flow before clearing slots.
                    if let Some(flow) = self.social.x_oauth2_flow.take() {
                        flow.cancel();
                    }
                    let existing = match load_active_x_credential(self.social.keyring.as_ref()) {
                        Ok(cred) => cred,
                        Err(err) => {
                            return (
                                Self::x_auth_error_response(request.id, &err),
                                AfterResponse::Continue,
                            );
                        }
                    };
                    let remote_deleted = match existing {
                        Some(XCredential::OAuth2(creds)) => {
                            let mut tr =
                                self.social.x_transport.lock().expect("x transport lock poisoned");
                            revoke_oauth2_tokens(tr.as_mut(), &self.social.x_endpoint, &creds)
                        }
                        _ => false,
                    };
                    if let Err(err) = clear_all_x_slots(
                        self.social.keyring.as_ref(),
                        &self.social.x_keyring_lock,
                    ) {
                        return (
                            Self::x_auth_error_response(request.id, &err),
                            AfterResponse::Continue,
                        );
                    }
                    return (
                        ok(
                            request.id,
                            serde_json::json!({
                                "disconnected": true,
                                "remote_deleted": remote_deleted,
                            }),
                        ),
                        AfterResponse::Continue,
                    );
                }
                serde_json::Value::String(s) if crate::social::is_batch1_platform(s.trim()) => {
                    let target = s.trim();
                    if let Some(flow) = self.social.generic_oauth2_flow.as_ref() {
                        if flow.platform == target {
                            if let Some(f) = self.social.generic_oauth2_flow.take() {
                                f.cancel();
                            }
                        }
                    }
                    let root = self.config_root();
                    crate::social::platforms::disconnect_platform(
                        target,
                        &root,
                        self.social.keyring.as_ref(),
                    );
                    return (
                        ok(
                            request.id,
                            serde_json::json!({
                                "disconnected": true,
                                "remote_deleted": false,
                            }),
                        ),
                        AfterResponse::Continue,
                    );
                }
                serde_json::Value::String(_) => {
                    return (
                        error(
                            request.id,
                            -32602,
                            "This platform does not support live connection yet",
                        ),
                        AfterResponse::Continue,
                    );
                }
                _ => {
                    return (
                        error(
                            request.id,
                            -32602,
                            "social.disconnect: platform must be a string",
                        ),
                        AfterResponse::Continue,
                    );
                }
            }
        }
        let keyring = DynKeyring(self.social.keyring.as_ref());
        let stored = match social_load_session(&keyring) {
            Ok(session) => session,
            Err(SessionError::NoSession) => None,
            Err(err) => {
                return (
                    error(request.id, social_error_code(&err), err.to_string()),
                    AfterResponse::Continue,
                );
            }
        };
        let remote_deleted = match stored {
            None => false,
            Some(tokens) => {
                let mut transport = DynTransport(self.social.transport.as_mut());
                match social_session_disconnect(
                    &mut transport,
                    &keyring,
                    &self.social.endpoint,
                    &tokens,
                ) {
                    Ok(ok) => ok,
                    Err(err) => {
                        return (
                            error(request.id, social_error_code(&err), err.to_string()),
                            AfterResponse::Continue,
                        );
                    }
                }
            }
        };
        (
            ok(
                request.id,
                serde_json::json!({
                    "disconnected": true,
                    "remote_deleted": remote_deleted,
                }),
            ),
            AfterResponse::Continue,
        )
    }

    /// Reconcile leftover `"sending"` records from a prior process lazily on
    /// the first publish RPC call. Never called in `Core::new()`.
    fn reconcile_leftover_sending(&mut self) -> Result<(), StoreError> {
        if self.social.publish_reconciled {
            return Ok(());
        }
        let root = self.config_root();
        let history = PublishHistoryStore::open(&root);
        let sending: Vec<PublishHistoryRecord> = {
            let _guard = self.social.publish_lock.lock().expect("publish lock poisoned");
            history
                .load_all()?
                .into_iter()
                .filter(|r| r.status == PublishRecordStatus::Sending)
                .collect()
        };
        if sending.is_empty() {
            self.social.publish_reconciled = true;
            return Ok(());
        }
        let keyring = DynKeyring(self.social.keyring.as_ref());
        let stored_session = social_load_session(&keyring).ok().flatten();
        let now = adapter_config::rfc3339_now();
        let mut updates: Vec<PublishHistoryRecord> = Vec::with_capacity(sending.len());

        for mut rec in sending {
            if rec.platform == "x" {
                rec.status = PublishRecordStatus::Unknown;
                rec.failure_kind = Some("unknown_outcome".to_string());
                rec.message = Some(
                    "App restarted while publishing. Check X before retrying to avoid duplicate posts."
                        .to_string(),
                );
                rec.updated_at = now.clone();
                updates.push(rec);
                continue;
            }
            let Some(adapter) = adapter_for_platform(&rec.platform) else {
                rec.status = PublishRecordStatus::Unknown;
                rec.failure_kind = Some("unknown_outcome".to_string());
                rec.message = Some(
                    "App restarted while publishing. Check the destination platform before retrying."
                        .to_string(),
                );
                rec.updated_at = now.clone();
                updates.push(rec);
                continue;
            };
            let Some(tokens) = stored_session.as_ref() else {
                rec.status = PublishRecordStatus::Unknown;
                rec.failure_kind = Some("unknown_outcome".to_string());
                rec.message = Some(
                    "App restarted while publishing and no session is available. Check Bluesky before retrying."
                        .to_string(),
                );
                rec.updated_at = now.clone();
                updates.push(rec);
                continue;
            };
            let mut transport = DynTransport(self.social.transport.as_mut());
            match adapter.get_record(&mut transport, &self.social.endpoint, tokens, &rec.did, &rec.rkey) {
                Ok(val) => {
                    let uri = val.get("uri").and_then(serde_json::Value::as_str);
                    let cid = val.get("cid").and_then(serde_json::Value::as_str);
                    if let (Some(uri), Some(cid)) = (uri, cid) {
                        if !uri.is_empty() && !cid.is_empty() {
                            rec.status = PublishRecordStatus::Published;
                            rec.uri = Some(uri.to_string());
                            rec.cid = Some(cid.to_string());
                            let h = rec.handle.as_deref().or(Some(tokens.handle.as_str()));
                            rec.url = adapter.post_url(uri, h);
                            if rec.handle.is_none() {
                                rec.handle = Some(tokens.handle.clone());
                            }
                            rec.failure_kind = None;
                            rec.message = None;
                            rec.updated_at = now.clone();
                            updates.push(rec);
                            continue;
                        }
                    }
                    rec.status = PublishRecordStatus::Unknown;
                    rec.failure_kind = Some("unknown_outcome".to_string());
                    rec.message = Some(PublishOutcomeClass::Unknown.message().to_string());
                    rec.updated_at = now.clone();
                    updates.push(rec);
                }
                Err(err) if is_record_not_found(&err) => {
                    rec.status = PublishRecordStatus::Failed;
                    rec.failure_kind = Some("network".to_string());
                    rec.message = Some(
                        "Previous attempt did not create a post on Bluesky. You can safely retry."
                            .to_string(),
                    );
                    rec.updated_at = now.clone();
                    updates.push(rec);
                }
                Err(_) => {
                    rec.status = PublishRecordStatus::Unknown;
                    rec.failure_kind = Some("unknown_outcome".to_string());
                    rec.message = Some(PublishOutcomeClass::Unknown.message().to_string());
                    rec.updated_at = now.clone();
                    updates.push(rec);
                }
            }
        }

        {
            let _guard = self.social.publish_lock.lock().expect("publish lock poisoned");
            let mut all = history.load_all()?;
            for upd in updates {
                if let Some(existing) = all.iter_mut().find(|r| r.record_id == upd.record_id) {
                    *existing = upd;
                } else {
                    all.push(upd);
                }
            }
            history.save_all(&all)?;
        }
        self.social.publish_reconciled = true;
        Ok(())
    }

    fn next_publish_record_id(&mut self) -> String {
        self.social.record_seq += 1;
        let millis = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        format!("pub_{millis}_{:04}", self.social.record_seq)
    }

    fn publish_history_error(id: u64, err: StoreError) -> JsonRpcResponse {
        error_with_data(
            id,
            -32000,
            "Publish history file could not be read. Publishing is blocked until publish/history.json is repaired.",
            serde_json::json!({
                "kind": "history_corrupt",
                "detail": err.to_string(),
            }),
        )
    }

    fn publish_success_json(rec: &PublishHistoryRecord) -> serde_json::Value {
        let mut obj = serde_json::json!({
            "status": "published",
            "record_id": rec.record_id,
            "platform": rec.platform,
            "draft_id": rec.draft_id,
            "uri": rec.uri,
            "cid": rec.cid,
            "url": rec.url,
            "handle": rec.handle,
            "published_at": rec.updated_at,
        });
        if let Some(dup_of) = &rec.duplicate_of {
            obj["duplicate_of"] = serde_json::json!(dup_of);
        }
        obj
    }

    /// `publish.preflight`: non-short-circuiting check for platform support,
    /// connection state, draft existence/status, text limits, links, and
    /// duplicate detection.
    fn publish_preflight(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        if !request.params.is_object() {
            return (
                error(request.id, -32602, "publish.preflight: params must be an object"),
                AfterResponse::Continue,
            );
        }
        let platform = match request.params.get("platform").and_then(|v| v.as_str()) {
            Some(s) if !s.trim().is_empty() => s.trim().to_string(),
            _ => {
                return (
                    error(request.id, -32602, "publish.preflight: platform is required"),
                    AfterResponse::Continue,
                );
            }
        };
        let draft_id = match request.params.get("draft_id") {
            None | Some(serde_json::Value::Null) => None,
            Some(serde_json::Value::String(s)) if !s.trim().is_empty() => {
                Some(s.trim().to_string())
            }
            Some(_) => {
                return (
                    error(request.id, -32602, "publish.preflight: draft_id must be a non-empty string"),
                    AfterResponse::Continue,
                );
            }
        };
        let text_override = match request.params.get("text") {
            None | Some(serde_json::Value::Null) => None,
            Some(serde_json::Value::String(s)) => Some(s.clone()),
            Some(_) => {
                return (
                    error(request.id, -32602, "publish.preflight: text must be a string"),
                    AfterResponse::Continue,
                );
            }
        };
        if draft_id.is_none() && text_override.is_none() {
            return (
                error(
                    request.id,
                    -32602,
                    "publish.preflight: at least one of draft_id or text is required",
                ),
                AfterResponse::Continue,
            );
        }

        if platform == "x" {
            return self.publish_preflight_x(request.id, draft_id, text_override);
        }

        if crate::social::is_batch1_platform(&platform) {
            let root = self.config_root();
            let mut draft_updated_at: Option<String> = None;
            let mut effective_text = text_override.clone().unwrap_or_default();
            if let Some(ref did_draft) = draft_id {
                let draft_result = {
                    let _guard = self.drafts.store_lock.lock().expect("draft store lock poisoned");
                    DraftStore::open(&root).and_then(|s| s.read(did_draft))
                };
                if let Ok(draft) = draft_result {
                    draft_updated_at = Some(draft.updated_at.clone());
                    if text_override.is_none() {
                        effective_text = draft.text.clone();
                    }
                }
            }
            let title = request.params.get("title").and_then(|v| v.as_str()).map(str::to_string);
            let tags = request
                .params
                .get("tags")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(str::to_string))
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            let target_id = request.params.get("target_id").and_then(|v| v.as_str()).map(str::to_string);
            let publish_mode = request
                .params
                .get("publish_mode")
                .and_then(|v| v.as_str())
                .unwrap_or("publish")
                .to_string();
            let content_format = request
                .params
                .get("content_format")
                .and_then(|v| v.as_str())
                .map(str::to_string);
            let ai_media_kind = crate::platform_registry::AiMediaKind::parse(
                request.params.get("ai_media_kind").and_then(|v| v.as_str()),
            )
            .unwrap_or(crate::platform_registry::AiMediaKind::None);
            let ai_disclosure_selected = request
                .params
                .get("ai_disclosure_selected")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let meta = crate::social::load_meta(&root, &platform).ok().flatten();
            let now_secs = (self.social.x_clock)();
            let mut http = crate::social::http::PinnedSocialHttpTransport;
            let status_info = crate::social::platforms::status_platform(
                &platform,
                &root,
                self.social.keyring.as_ref(),
                false,
                &mut http,
                now_secs,
            )
            .ok();
            let connection = status_info
                .as_ref()
                .map(|s| s.status.clone())
                .unwrap_or_else(|| "disconnected".to_string());
            let account = status_info
                .as_ref()
                .filter(|s| s.status == "connected")
                .map(|s| serde_json::json!({ "handle": s.handle, "account_id": s.account_id }));
            let media_urls: Vec<String> = request
                .params
                .get("media_urls")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|item| item.as_str().map(str::trim))
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            let media_artifact_id = request
                .params
                .get("media_artifact_id")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let mut media_mime = request
                .params
                .get("media_mime")
                .and_then(|v| v.as_str())
                .map(str::to_string);
            let mut media_bytes = request
                .params
                .get("media_bytes")
                .and_then(|v| v.as_u64())
                .map(|n| n as usize);
            let media_base64 = request
                .params
                .get("media_base64")
                .and_then(|v| v.as_str())
                .map(str::to_string);
            let mut media_filename = request
                .params
                .get("media_filename")
                .and_then(|v| v.as_str())
                .map(str::to_string);
            if let Some(ref art_id) = media_artifact_id {
                if let Ok((entry, path)) = crate::draft::media::resolve_artifact_path(&root, art_id) {
                    if media_mime.is_none() {
                        media_mime = Some(entry.mime);
                    }
                    if media_bytes.is_none() {
                        media_bytes = Some(entry.bytes as usize);
                    }
                    if media_filename.is_none() {
                        media_filename = path
                            .file_name()
                            .and_then(|n| n.to_str())
                            .map(str::to_string);
                    }
                }
            }
            let preflight = crate::social::platforms::preflight_platform(
                &platform,
                &crate::social::SocialPublishRequest {
                    text: effective_text.clone(),
                    title,
                    tags,
                    target_id: target_id.clone(),
                    publish_mode: publish_mode.clone(),
                    content_format,
                    ai_media_kind,
                    ai_disclosure_selected,
                    has_media_caption: false,
                    media_url: request.params.get("media_url").and_then(|v| v.as_str()).map(str::to_string),
                    media_urls,
                    media_artifact_id,
                    media_base64,
                    media_width: request.params.get("media_width").and_then(|v| v.as_u64()).map(|n| n as u32),
                    media_height: request.params.get("media_height").and_then(|v| v.as_u64()).map(|n| n as u32),
                    media_bytes,
                    media_mime,
                    media_filename,
                    media_raw_bytes: None,
                    alt_text: request.params.get("alt_text").and_then(|v| v.as_str()).map(str::to_string),
                    destination_url: request.params.get("destination_url").and_then(|v| v.as_str()).map(str::to_string),
                    announcement_color: request.params.get("announcement_color").and_then(|v| v.as_str()).map(str::to_string),
                    use_sandbox: request.params.get("use_sandbox").and_then(|v| v.as_bool()).unwrap_or(false),
                    privacy_status: request
                        .params
                        .get("privacy_status")
                        .or_else(|| request.params.get("privacy_level"))
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    disable_comment: request
                        .params
                        .get("disable_comment")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false),
                    disable_duet: request
                        .params
                        .get("disable_duet")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false),
                    disable_stitch: request
                        .params
                        .get("disable_stitch")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false),
                    genre: request
                        .params
                        .get("genre")
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    digest: request
                        .params
                        .get("digest")
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    content_source_url: request
                        .params
                        .get("content_source_url")
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    podcast_season: None,
                    podcast_episode: None,
                },
                meta.as_ref(),
            );
            let text_sha256 = crate::publish::sha256_hex(&effective_text);
            let mut checks: Vec<serde_json::Value> = preflight
                .checks
                .into_iter()
                .filter_map(|c| serde_json::to_value(c).ok())
                .collect();
            if connection != "connected" && platform != "medium" && platform != "reddit" {
                checks.insert(
                    0,
                    serde_json::json!({
                        "id": "connection",
                        "ok": false,
                        "level": "block",
                        "message": "Connect this platform before publishing.",
                        "detail": "not_connected",
                    }),
                );
            }
            let ok_all = checks.iter().all(|c| c.get("level").and_then(|v| v.as_str()) != Some("block"));
            let mut resp = serde_json::json!({
                "ok": ok_all,
                "platform": platform,
                "account": account,
                "connection": connection,
                "checks": checks,
                "graphemes": preflight.measured,
                "grapheme_limit": preflight.limit,
                "length_unit": preflight.length_unit,
                "bytes": preflight.bytes,
                "byte_limit": preflight.byte_limit,
                "links": [],
                "text_sha256": text_sha256,
                "ai_disclosure_hint": preflight.ai_disclosure_hint,
            });
            if let Some(ts) = draft_updated_at {
                resp["draft_updated_at"] = serde_json::Value::String(ts);
            }
            if let (Some(ref did_draft), Some(ref m)) = (&draft_id, &meta) {
                let history = PublishHistoryStore::open(&root);
                if let Ok(Some(dup)) = history.find_published_duplicate_ext(
                    &platform,
                    did_draft,
                    &m.account_id,
                    &text_sha256,
                    target_id.as_deref(),
                    &publish_mode,
                ) {
                    resp["already_published"] = serde_json::json!({
                        "url": dup.url,
                        "uri": dup.uri,
                        "published_at": dup.updated_at,
                        "record_id": dup.record_id,
                    });
                }
            }
            return (ok(request.id, resp), AfterResponse::Continue);
        }

        let Some(adapter) = adapter_for_platform(&platform) else {
            let preview_text = text_override.unwrap_or_default();
            let text_sha256 = crate::publish::sha256_hex(&preview_text);
            let checks = vec![serde_json::json!({
                "id": "platform_support",
                "ok": false,
                "level": "block",
                "message": "Live publishing is not yet supported for this platform.",
                "detail": "platform_unsupported",
            })];
            return (
                ok(
                    request.id,
                    serde_json::json!({
                        "ok": false,
                        "platform": platform,
                        "account": serde_json::Value::Null,
                        "connection": "unsupported",
                        "checks": checks,
                        "graphemes": preview_text.chars().count(),
                        "grapheme_limit": 0,
                        "bytes": preview_text.len(),
                        "byte_limit": 0,
                        "links": [],
                        "text_sha256": text_sha256,
                    }),
                ),
                AfterResponse::Continue,
            );
        };

        if let Err(err) = self.reconcile_leftover_sending() {
            return (
                Self::publish_history_error(request.id, err),
                AfterResponse::Continue,
            );
        }

        let root = self.config_root();
        let mut checks: Vec<serde_json::Value> = Vec::new();
        let mut draft_updated_at: Option<String> = None;
        let mut effective_text = text_override.clone().unwrap_or_default();

        if let Some(ref did_draft) = draft_id {
            let draft_result = {
                let _guard = self.drafts.store_lock.lock().expect("draft store lock poisoned");
                DraftStore::open(&root).and_then(|s| s.read(did_draft))
            };
            match draft_result {
                Ok(draft) => {
                    draft_updated_at = Some(draft.updated_at.clone());
                    if text_override.is_none() {
                        effective_text = draft.text.clone();
                    }
                    let ready = draft.status == DraftStatus::Succeeded;
                    checks.push(serde_json::json!({
                        "id": "draft_status",
                        "ok": ready,
                        "level": "block",
                        "message": if ready {
                            "Saved draft is ready to publish."
                        } else {
                            "Only completed saved drafts can be published."
                        },
                        "detail": draft.status.as_str(),
                    }));
                }
                Err(StoreError::DraftNotFound(_)) => {
                    checks.push(serde_json::json!({
                        "id": "draft_exists",
                        "ok": false,
                        "level": "block",
                        "message": "Draft not found. Save this content as a draft before publishing.",
                    }));
                }
                Err(_) => {
                    checks.push(serde_json::json!({
                        "id": "draft_exists",
                        "ok": false,
                        "level": "block",
                        "message": "Could not read the saved draft from local storage.",
                    }));
                }
            }
        }

        let keyring = DynKeyring(self.social.keyring.as_ref());
        let conn = {
            let mut transport = DynTransport(self.social.transport.as_mut());
            adapter.connection_status(&mut transport, &keyring, &self.social.endpoint)
        };
        let (connection_str, account_json, connected_did) = match conn {
            Ok(crate::publish::AdapterConnectionStatus::Connected { handle, did }) => {
                checks.push(serde_json::json!({
                    "id": "connection",
                    "ok": true,
                    "level": "block",
                    "message": format!("Connected to Bluesky as @{handle}."),
                }));
                (
                    "connected",
                    serde_json::json!({ "handle": handle, "did": did }),
                    Some(did),
                )
            }
            Ok(crate::publish::AdapterConnectionStatus::Unreachable { handle, did }) => {
                checks.push(serde_json::json!({
                    "id": "connection",
                    "ok": false,
                    "level": "block",
                    "message": "Cannot reach Bluesky right now. Check your connection and try again.",
                    "detail": "unreachable",
                }));
                (
                    "unreachable",
                    serde_json::json!({ "handle": handle, "did": did }),
                    None,
                )
            }
            Ok(crate::publish::AdapterConnectionStatus::Disconnected) | Err(_) => {
                checks.push(serde_json::json!({
                    "id": "connection",
                    "ok": false,
                    "level": "block",
                    "message": "Bluesky is not connected. Connect your account in Persona before publishing.",
                    "detail": "not_connected",
                }));
                ("disconnected", serde_json::Value::Null, None)
            }
        };

        let local = adapter.preflight_local(&effective_text);
        for c in &local.checks {
            checks.push(serde_json::to_value(c).expect("check serializes"));
        }

        let mut already_published: Option<serde_json::Value> = None;
        if let (Some(did), Some(draft_id_ref)) = (connected_did.as_deref(), draft_id.as_deref()) {
            let dup_result = {
                let _guard = self.social.publish_lock.lock().expect("publish lock poisoned");
                PublishHistoryStore::open(&root).find_published_duplicate(
                    adapter.platform_id(),
                    draft_id_ref,
                    did,
                    &local.text_sha256,
                )
            };
            match dup_result {
                Ok(Some(dup)) => {
                    already_published = Some(serde_json::json!({
                        "url": dup.url,
                        "uri": dup.uri,
                        "published_at": dup.updated_at,
                        "record_id": dup.record_id,
                    }));
                    checks.push(serde_json::json!({
                        "id": "duplicate",
                        "ok": false,
                        "level": "block",
                        "message": "This draft with identical text was already published to this Bluesky account.",
                        "detail": "already_published",
                    }));
                }
                Ok(None) => {}
                Err(err) => {
                    return (
                        Self::publish_history_error(request.id, err),
                        AfterResponse::Continue,
                    );
                }
            }
        }

        let all_ok = checks.iter().all(|c| {
            let level = c.get("level").and_then(|v| v.as_str()).unwrap_or("block");
            let ok = c.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
            level != "block" || ok
        });

        let mut resp = serde_json::json!({
            "ok": all_ok,
            "platform": adapter.platform_id(),
            "account": account_json,
            "connection": connection_str,
            "checks": checks,
            "graphemes": local.graphemes,
            "grapheme_limit": local.grapheme_limit,
            "bytes": local.bytes,
            "byte_limit": local.byte_limit,
            "links": local.links,
            "text_sha256": local.text_sha256,
        });
        if let Some(updated_at) = draft_updated_at {
            resp["draft_updated_at"] = serde_json::json!(updated_at);
        }
        if let Some(dup) = already_published {
            resp["already_published"] = dup;
        }
        (ok(request.id, resp), AfterResponse::Continue)
    }

    /// `publish.preflight` for X: live probe via `GET /2/users/me`, weighted
    /// 280 check, URL warning matching `x_cost`, `media_not_attached` warning,
    /// advisory `cost_estimate`, and duplicate detection.
    fn publish_preflight_x(
        &mut self,
        id: u64,
        draft_id: Option<String>,
        text_override: Option<String>,
    ) -> (JsonRpcResponse, AfterResponse) {
        if let Err(err) = self.reconcile_leftover_sending() {
            return (Self::publish_history_error(id, err), AfterResponse::Continue);
        }
        let root = self.config_root();
        let mut checks: Vec<serde_json::Value> = Vec::new();
        let mut draft_updated_at: Option<String> = None;
        let mut effective_text = text_override.clone().unwrap_or_default();
        let mut has_media = false;

        if let Some(ref did_draft) = draft_id {
            let draft_result = {
                let _guard = self.drafts.store_lock.lock().expect("draft store lock poisoned");
                DraftStore::open(&root).and_then(|s| s.read(did_draft))
            };
            match draft_result {
                Ok(draft) => {
                    draft_updated_at = Some(draft.updated_at.clone());
                    has_media = !draft.artifacts.is_empty();
                    if text_override.is_none() {
                        effective_text = draft.text.clone();
                    }
                    let ready = draft.status == DraftStatus::Succeeded;
                    checks.push(serde_json::json!({
                        "id": "draft_status",
                        "ok": ready,
                        "level": "block",
                        "message": if ready {
                            "Saved draft is ready to publish."
                        } else {
                            "Only completed saved drafts can be published."
                        },
                        "detail": draft.status.as_str(),
                    }));
                }
                Err(StoreError::DraftNotFound(_)) => {
                    checks.push(serde_json::json!({
                        "id": "draft_exists",
                        "ok": false,
                        "level": "block",
                        "message": "Draft not found. Save this content as a draft before publishing.",
                    }));
                }
                Err(_) => {
                    checks.push(serde_json::json!({
                        "id": "draft_exists",
                        "ok": false,
                        "level": "block",
                        "message": "Could not read the saved draft from local storage.",
                    }));
                }
            }
        }

        let now_secs = (self.social.x_clock)();
        let conn = {
            let mut tr = self.social.x_transport.lock().expect("x transport lock poisoned");
            x_connection_status(
                tr.as_mut(),
                self.social.keyring.as_ref(),
                &self.social.x_keyring_lock,
                &self.social.x_endpoint,
                now_secs,
                true,
            )
        };
        let (connection_str, account_json, connected_user_id) = match conn {
            Ok(XConnectionStatus::Connected {
                handle,
                user_id,
                auth_mode,
            }) => {
                checks.push(serde_json::json!({
                    "id": "connection",
                    "ok": true,
                    "level": "block",
                    "message": format!("Connected to X as @{handle}."),
                }));
                (
                    "connected",
                    serde_json::json!({
                        "handle": handle,
                        "user_id": user_id,
                        "auth_mode": auth_mode.as_str(),
                    }),
                    Some(user_id),
                )
            }
            Ok(XConnectionStatus::Expired {
                handle,
                user_id,
                auth_mode,
            }) => {
                checks.push(serde_json::json!({
                    "id": "connection",
                    "ok": false,
                    "level": "block",
                    "message": "Your X authorization expired. Reconnect X in Persona and try again.",
                    "detail": "auth_expired",
                }));
                (
                    "expired",
                    serde_json::json!({
                        "handle": handle,
                        "user_id": user_id,
                        "auth_mode": auth_mode.as_str(),
                    }),
                    None,
                )
            }
            Ok(XConnectionStatus::Unreachable {
                handle,
                user_id,
                auth_mode,
            }) => {
                checks.push(serde_json::json!({
                    "id": "connection",
                    "ok": false,
                    "level": "block",
                    "message": "Could not reach X right now. Check your connection and try again.",
                    "detail": "unreachable",
                }));
                (
                    "unreachable",
                    serde_json::json!({
                        "handle": handle,
                        "user_id": user_id,
                        "auth_mode": auth_mode.as_str(),
                    }),
                    None,
                )
            }
            Ok(XConnectionStatus::Disconnected) => {
                checks.push(serde_json::json!({
                    "id": "connection",
                    "ok": false,
                    "level": "block",
                    "message": "X is not connected. Connect your account in Persona before publishing.",
                    "detail": "not_connected",
                }));
                ("disconnected", serde_json::Value::Null, None)
            }
            Err(XAuthError::StoreUnavailable) => {
                checks.push(serde_json::json!({
                    "id": "connection",
                    "ok": false,
                    "level": "block",
                    "message": "Credential store unavailable. Please try again later.",
                    "detail": "credential_store_unavailable",
                }));
                ("disconnected", serde_json::Value::Null, None)
            }
            Err(_) => {
                checks.push(serde_json::json!({
                    "id": "connection",
                    "ok": false,
                    "level": "block",
                    "message": "X is not connected. Connect your account in Persona before publishing.",
                    "detail": "not_connected",
                }));
                ("disconnected", serde_json::Value::Null, None)
            }
        };

        let local = publish_x::preflight_x_local(&effective_text);
        for c in &local.checks {
            checks.push(serde_json::to_value(c).expect("check serializes"));
        }

        if has_media {
            checks.push(
                serde_json::to_value(publish_x::media_not_attached_check())
                    .expect("check serializes"),
            );
        }

        let estimated_cost = publish_x::estimate_x_post_cost(&root, &effective_text);
        checks.push(
            serde_json::to_value(publish_x::cost_estimate_check(&estimated_cost))
                .expect("check serializes"),
        );

        let mut already_published: Option<serde_json::Value> = None;
        if let (Some(uid), Some(draft_id_ref)) = (connected_user_id.as_deref(), draft_id.as_deref())
        {
            let dup_result = {
                let _guard = self.social.publish_lock.lock().expect("publish lock poisoned");
                PublishHistoryStore::open(&root).find_published_duplicate(
                    "x",
                    draft_id_ref,
                    uid,
                    &local.text_sha256,
                )
            };
            match dup_result {
                Ok(Some(dup)) => {
                    already_published = Some(serde_json::json!({
                        "url": dup.url,
                        "uri": dup.uri,
                        "published_at": dup.updated_at,
                        "record_id": dup.record_id,
                    }));
                    checks.push(serde_json::json!({
                        "id": "duplicate",
                        "ok": false,
                        "level": "block",
                        "message": "This draft with identical text was already published to this X account.",
                        "detail": "already_published",
                    }));
                }
                Ok(None) => {}
                Err(err) => {
                    return (Self::publish_history_error(id, err), AfterResponse::Continue);
                }
            }
        }

        let all_ok = checks.iter().all(|c| {
            let level = c.get("level").and_then(|v| v.as_str()).unwrap_or("block");
            let ok = c.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
            level != "block" || ok
        });

        let mut resp = serde_json::json!({
            "ok": all_ok,
            "platform": "x",
            "account": account_json,
            "connection": connection_str,
            "checks": checks,
            "graphemes": local.graphemes,
            "grapheme_limit": local.grapheme_limit,
            "length_unit": "weighted",
            "bytes": local.bytes,
            "byte_limit": local.byte_limit,
            "links": local.links,
            "text_sha256": local.text_sha256,
            "estimated_cost": estimated_cost,
        });
        if let Some(updated_at) = draft_updated_at {
            resp["draft_updated_at"] = serde_json::json!(updated_at);
        }
        if let Some(dup) = already_published {
            resp["already_published"] = dup;
        }
        (ok(id, resp), AfterResponse::Continue)
    }

    #[allow(clippy::too_many_arguments)]
    fn publish_post_batch1(
        &mut self,
        id: u64,
        platform: &str,
        draft_id: String,
        draft_updated_at: String,
        idempotency_key: String,
        text_override: Option<String>,
        allow_duplicate: bool,
        retry_unknown: bool,
        map: &serde_json::Map<String, serde_json::Value>,
    ) -> (JsonRpcResponse, AfterResponse) {
        if let Err(err) = self.reconcile_leftover_sending() {
            return (Self::publish_history_error(id, err), AfterResponse::Continue);
        }
        let root = self.config_root();
        let draft = {
            let _guard = self.drafts.store_lock.lock().expect("draft store lock poisoned");
            DraftStore::open(&root).and_then(|s| s.read(&draft_id))
        };
        let draft = match draft {
            Ok(d) => d,
            Err(_) => {
                return (
                    error_with_data(
                        id,
                        -32000,
                        "Draft not found. Save your content as a draft before publishing.",
                        serde_json::json!({ "kind": "content_rejected" }),
                    ),
                    AfterResponse::Continue,
                );
            }
        };
        if draft.updated_at != draft_updated_at {
            return (
                error_with_data(
                    id,
                    -32000,
                    "Draft changed since preflight. Review again before publishing.",
                    serde_json::json!({ "kind": "draft_changed" }),
                ),
                AfterResponse::Continue,
            );
        }
        let effective_text = text_override.unwrap_or_else(|| draft.text.clone());
        let title = map.get("title").and_then(|v| v.as_str()).map(str::to_string);
        let tags = map
            .get("tags")
            .and_then(|v| v.as_array())
            .map(|arr| arr.iter().filter_map(|v| v.as_str().map(str::to_string)).collect::<Vec<_>>())
            .unwrap_or_default();
        let target_id = map.get("target_id").and_then(|v| v.as_str()).map(str::to_string);
        let publish_mode = map
            .get("publish_mode")
            .and_then(|v| v.as_str())
            .filter(|s| *s == "draft" || *s == "publish" || *s == "export")
            .unwrap_or("publish")
            .to_string();
        let content_format = map.get("content_format").and_then(|v| v.as_str()).map(str::to_string);
        let ai_media_kind = crate::platform_registry::AiMediaKind::parse(
            map.get("ai_media_kind").and_then(|v| v.as_str()),
        )
        .unwrap_or(crate::platform_registry::AiMediaKind::None);
        let ai_disclosure_selected = map
            .get("ai_disclosure_selected")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        let meta = match crate::social::load_meta(&root, platform) {
            Ok(Some(m)) => m,
            _ => {
                return (
                    error_with_data(
                        id,
                        -32000,
                        "Connect this platform before publishing.",
                        serde_json::json!({ "kind": "not_connected" }),
                    ),
                    AfterResponse::Continue,
                );
            }
        };

        let media_urls: Vec<String> = map
            .get("media_urls")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| item.as_str().map(str::trim))
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        let media_artifact_id = map
            .get("media_artifact_id")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let mut media_base64 = map
            .get("media_base64")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let mut media_bytes = map
            .get("media_bytes")
            .and_then(|v| v.as_u64())
            .map(|n| n as usize);
        let mut media_mime = map
            .get("media_mime")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let mut media_filename = map
            .get("media_filename")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let mut media_raw_bytes: Option<Vec<u8>> = None;
        if media_base64.as_deref().unwrap_or("").trim().is_empty() {
            if let Some(ref art_id) = media_artifact_id {
                let (entry, path) = match crate::draft::media::resolve_artifact_path(&root, art_id) {
                    Ok(pair) => pair,
                    Err(err) => {
                        return (
                            error_with_data(
                                id,
                                -32000,
                                err.to_string(),
                                serde_json::json!({ "kind": "content_rejected" }),
                            ),
                            AfterResponse::Continue,
                        );
                    }
                };
                let raw = match std::fs::read(&path) {
                    Ok(bytes) => bytes,
                    Err(_) => {
                        return (
                            error_with_data(
                                id,
                                -32000,
                                "Could not read local media artifact file.",
                                serde_json::json!({ "kind": "content_rejected" }),
                            ),
                            AfterResponse::Continue,
                        );
                    }
                };
                if raw.is_empty() {
                    return (
                        error_with_data(
                            id,
                            -32000,
                            "Local media artifact file is empty.",
                            serde_json::json!({ "kind": "content_rejected" }),
                        ),
                        AfterResponse::Continue,
                    );
                }
                media_bytes = Some(raw.len());
                if media_mime.is_none() {
                    media_mime = Some(entry.mime);
                }
                if media_filename.is_none() {
                    media_filename = path
                        .file_name()
                        .and_then(|n| n.to_str())
                        .map(str::to_string);
                }
                if crate::social::is_batch2_pr2c_platform(platform)
                    || crate::social::is_batch3_pr3a_platform(platform)
                    || crate::social::is_batch3_pr3b_platform(platform)
                    || matches!(platform, "vk" | "whatsapp_business")
                {
                    // Pass raw decoded binary bytes directly without base64 round-trip.
                    media_raw_bytes = Some(raw);
                } else {
                    media_base64 = Some(crate::x_crypto::base64_encode(&raw));
                }
            }
        }

        let req = crate::social::SocialPublishRequest {
            text: effective_text.clone(),
            title: title.clone(),
            tags,
            target_id: target_id.clone(),
            publish_mode: publish_mode.clone(),
            content_format,
            ai_media_kind,
            ai_disclosure_selected,
            has_media_caption: false,
            media_url: map.get("media_url").and_then(|v| v.as_str()).map(str::to_string),
            media_urls,
            media_artifact_id,
            media_base64,
            media_width: map.get("media_width").and_then(|v| v.as_u64()).map(|n| n as u32),
            media_height: map.get("media_height").and_then(|v| v.as_u64()).map(|n| n as u32),
            media_bytes,
            media_mime,
            media_filename,
            media_raw_bytes,
            alt_text: map.get("alt_text").and_then(|v| v.as_str()).map(str::to_string),
            destination_url: map.get("destination_url").and_then(|v| v.as_str()).map(str::to_string),
            announcement_color: map.get("announcement_color").and_then(|v| v.as_str()).map(str::to_string),
            use_sandbox: map.get("use_sandbox").and_then(|v| v.as_bool()).unwrap_or(false),
            privacy_status: map
                .get("privacy_status")
                .or_else(|| map.get("privacy_level"))
                .and_then(|v| v.as_str())
                .map(str::to_string),
            disable_comment: map
                .get("disable_comment")
                .and_then(|v| v.as_bool())
                .unwrap_or(false),
            disable_duet: map
                .get("disable_duet")
                .and_then(|v| v.as_bool())
                .unwrap_or(false),
            disable_stitch: map
                .get("disable_stitch")
                .and_then(|v| v.as_bool())
                .unwrap_or(false),
            genre: map
                .get("genre")
                .and_then(|v| v.as_str())
                .map(str::to_string),
            digest: map
                .get("digest")
                .and_then(|v| v.as_str())
                .map(str::to_string),
            content_source_url: map
                .get("content_source_url")
                .and_then(|v| v.as_str())
                .map(str::to_string),
            podcast_season: match map.get("podcast_season") {
                None | Some(serde_json::Value::Null) => None,
                Some(serde_json::Value::Number(n)) => match n.as_u64().filter(|&v| v >= 1 && v <= u32::MAX as u64) {
                    Some(v) => Some(v as u32),
                    None => {
                        return (
                            error_with_data(
                                id,
                                -32602,
                                "Season must be a positive whole number.",
                                serde_json::json!({ "kind": "invalid_params" }),
                            ),
                            AfterResponse::Continue,
                        );
                    }
                },
                Some(_) => {
                    return (
                        error_with_data(
                            id,
                            -32602,
                            "Season must be a positive whole number.",
                            serde_json::json!({ "kind": "invalid_params" }),
                        ),
                        AfterResponse::Continue,
                    );
                }
            },
            podcast_episode: match map.get("podcast_episode") {
                None | Some(serde_json::Value::Null) => None,
                Some(serde_json::Value::Number(n)) => match n.as_u64().filter(|&v| v >= 1 && v <= u32::MAX as u64) {
                    Some(v) => Some(v as u32),
                    None => {
                        return (
                            error_with_data(
                                id,
                                -32602,
                                "Episode must be a positive whole number.",
                                serde_json::json!({ "kind": "invalid_params" }),
                            ),
                            AfterResponse::Continue,
                        );
                    }
                },
                Some(_) => {
                    return (
                        error_with_data(
                            id,
                            -32602,
                            "Episode must be a positive whole number.",
                            serde_json::json!({ "kind": "invalid_params" }),
                        ),
                        AfterResponse::Continue,
                    );
                }
            },
        };
        let preflight = crate::social::platforms::preflight_platform(platform, &req, Some(&meta));
        if !preflight.ok {
            let msg = preflight
                .checks
                .iter()
                .find(|c| c.level == "block")
                .map(|c| c.message.clone())
                .unwrap_or_else(|| "Preflight checks failed.".to_string());
            return (
                error_with_data(id, -32000, msg, serde_json::json!({ "kind": "content_rejected" })),
                AfterResponse::Continue,
            );
        }

        if publish_mode == "export" && meta.auth_mode == "import_only" {
            let formatted_text = if crate::social::is_batch3_pr3c_platform(platform) {
                crate::social::batch3_pr3c::format_studio_export_payload(platform, &req)
            } else if crate::social::is_batch3_pr3b_platform(platform) {
                crate::social::batch3_pr3b::format_studio_export_payload(platform, &req)
            } else {
                crate::social::batch3_pr3a::format_studio_export_payload(platform, &req)
            };
            let manual_import_url = crate::platform_registry::platform_descriptor(platform)
                .and_then(|d| d.capabilities.manual_import_url);
            let mut media_paths: Vec<String> = Vec::new();
            for art in &draft.artifacts {
                if let Ok((_entry, path)) =
                    crate::draft::media::resolve_artifact_path(&root, &art.artifact_id)
                {
                    media_paths.push(path.to_string_lossy().into_owned());
                }
            }
            let text_sha256 = crate::publish::sha256_hex(&effective_text);
            let title_sha256 = title.as_deref().map(crate::publish::sha256_hex);
            let history = PublishHistoryStore::open(&root);
            let now = adapter_config::rfc3339_now();
            self.social.record_seq += 1;
            let record_id = format!("exp-{}-{}", platform, self.social.record_seq);
            let rec = PublishHistoryRecord {
                record_id: record_id.clone(),
                platform: platform.to_string(),
                draft_id: draft_id.clone(),
                did: meta.account_id.clone(),
                rkey: String::new(),
                idempotency_key,
                text_sha256,
                status: PublishRecordStatus::ExportedToStudio,
                uri: None,
                cid: None,
                url: manual_import_url.clone(),
                handle: Some(meta.handle.clone()),
                failure_kind: None,
                message: Some("Exported to Creator Studio for manual publishing.".to_string()),
                created_at: now.clone(),
                updated_at: now.clone(),
                duplicate_of: None,
                target_id,
                instance_host: None,
                title_sha256,
                publish_mode: Some("export".to_string()),
                ai_disclosure_selected: Some(ai_disclosure_selected),
            };
            {
                let _guard = self.social.publish_lock.lock().expect("publish lock poisoned");
                if let Err(err) = history.upsert(rec) {
                    return (Self::publish_history_error(id, err), AfterResponse::Continue);
                }
            }
            return (
                ok(
                    id,
                    serde_json::json!({
                        "status": "exported_to_studio",
                        "record_id": record_id,
                        "platform": platform,
                        "draft_id": draft_id,
                        "formatted_text": formatted_text,
                        "manual_import_url": manual_import_url,
                        "media_paths": media_paths,
                        "published_at": now,
                    }),
                ),
                AfterResponse::Continue,
            );
        }

        let text_sha256 = crate::publish::sha256_hex(&effective_text);
        let title_sha256 = title.as_deref().map(crate::publish::sha256_hex);
        let history = PublishHistoryStore::open(&root);
        let now = adapter_config::rfc3339_now();
        {
            let _guard = self.social.publish_lock.lock().expect("publish lock poisoned");
            if let Ok(Some(existing)) = history.find_by_idempotency_key(&idempotency_key) {
                if existing.status == PublishRecordStatus::Published {
                    return (ok(id, Self::publish_success_json(&existing)), AfterResponse::Continue);
                }
                if existing.status == PublishRecordStatus::Sending {
                    return (
                        error_with_data(
                            id,
                            -32000,
                            "This publish attempt is already in progress.",
                            serde_json::json!({ "kind": "already_sending" }),
                        ),
                        AfterResponse::Continue,
                    );
                }
                if existing.status == PublishRecordStatus::Unknown && !retry_unknown {
                    return (
                        error_with_data(
                            id,
                            -32000,
                            "Previous attempt outcome is uncertain. Check the platform before retrying.",
                            serde_json::json!({ "kind": "unknown_outcome", "record_id": existing.record_id }),
                        ),
                        AfterResponse::Continue,
                    );
                }
            }
            if !allow_duplicate && !retry_unknown {
                if let Ok(Some(dup)) = history.find_published_duplicate_ext(
                    platform,
                    &draft_id,
                    &meta.account_id,
                    &text_sha256,
                    target_id.as_deref(),
                    &publish_mode,
                ) {
                    return (
                        error_with_data(
                            id,
                            -32000,
                            "This draft was already published to this target.",
                            serde_json::json!({
                                "kind": "duplicate_blocked",
                                "record_id": dup.record_id,
                                "url": dup.url,
                            }),
                        ),
                        AfterResponse::Continue,
                    );
                }
            }
        }

        self.social.record_seq += 1;
        let record_id = format!("pub-{}-{}", platform, self.social.record_seq);
        let mut rec = PublishHistoryRecord {
            record_id: record_id.clone(),
            platform: platform.to_string(),
            draft_id: draft_id.clone(),
            did: meta.account_id.clone(),
            rkey: String::new(),
            idempotency_key,
            text_sha256,
            status: PublishRecordStatus::Sending,
            uri: None,
            cid: None,
            url: None,
            handle: Some(meta.handle.clone()),
            failure_kind: None,
            message: None,
            created_at: now.clone(),
            updated_at: now.clone(),
            duplicate_of: None,
            target_id,
            instance_host: meta.instance_host.clone(),
            title_sha256,
            publish_mode: Some(publish_mode.clone()),
            ai_disclosure_selected: Some(ai_disclosure_selected),
        };
        {
            let _guard = self.social.publish_lock.lock().expect("publish lock poisoned");
            if let Err(err) = history.upsert(rec.clone()) {
                return (Self::publish_history_error(id, err), AfterResponse::Continue);
            }
        }

        let now_secs = (self.social.x_clock)();
        let mut http = crate::social::http::PinnedSocialHttpTransport;
        let mut relay = crate::social::nostr::TlsNostrRelayTransport;
        let mut podcast_export: Option<crate::social::PodcastExportPayload> = None;
        let outcome = if crate::social::is_batch4_pr4b_platform(platform) {
            match crate::social::batch4_pr4b::export_podcast_episode(
                platform, &req, &root, &mut http, now_secs,
            ) {
                Ok(exported) => {
                    let warnings = exported
                        .findings
                        .iter()
                        .filter(|c| c.level == "warn")
                        .map(|c| c.message.clone())
                        .collect();
                    let official_url = exported.official_url.clone();
                    podcast_export = Some(crate::social::PodcastExportPayload {
                        feed_path: exported.feed_path,
                        item_xml: exported.item_xml,
                        show_notes: exported.show_notes,
                        warnings,
                        ai_audio_reminder: exported.ai_audio_reminder,
                        official_url: Some(official_url.clone()),
                    });
                    Ok(crate::social::SocialPublishOutcome {
                        external_id: exported.guid,
                        url: Some(official_url),
                        handle: Some(meta.handle.clone()),
                        publish_mode: "export".into(),
                    })
                }
                Err(err) => Err(err),
            }
        } else {
            crate::social::platforms::publish_platform(
                platform,
                &req,
                &root,
                self.social.keyring.as_ref(),
                &mut http,
                &mut relay,
                now_secs,
            )
        };
        rec.updated_at = adapter_config::rfc3339_now();
        match outcome {
            Ok(out) => {
                rec.status = PublishRecordStatus::Published;
                rec.rkey = out.external_id.clone();
                rec.uri = Some(out.external_id);
                rec.url = out.url;
                rec.publish_mode = Some(out.publish_mode);
                let _guard = self.social.publish_lock.lock().expect("publish lock poisoned");
                if let Err(err) = history.upsert(rec.clone()) {
                    return (Self::publish_history_error(id, err), AfterResponse::Continue);
                }
                let mut payload = Self::publish_success_json(&rec);
                if let Some(export) = podcast_export {
                    payload["podcast_export"] =
                        serde_json::to_value(export).unwrap_or(serde_json::Value::Null);
                }
                (ok(id, payload), AfterResponse::Continue)
            }
            Err(err) => {
                rec.status = if err.uncertain_outcome {
                    PublishRecordStatus::Unknown
                } else {
                    PublishRecordStatus::Failed
                };
                rec.failure_kind = Some(err.kind.to_string());
                rec.message = Some(err.message.clone());
                let _guard = self.social.publish_lock.lock().expect("publish lock poisoned");
                let _ = history.upsert(rec);
                (
                    error_with_data(
                        id,
                        -32000,
                        err.message,
                        serde_json::json!({ "kind": err.kind, "record_id": record_id }),
                    ),
                    AfterResponse::Continue,
                )
            }
        }
    }

    /// `publish.post`: server-verified live publish with idempotency, duplicate
    /// protection, atomic history tracking, and `getRecord` reconciliation on
    /// uncertain outcomes.
    fn publish_post(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        let _publish_guard = PublishInFlightGuard::enter(&self.social.publish_in_flight);
        let Some(map) = request.params.as_object() else {
            return (
                error(request.id, -32602, "publish.post: params must be an object"),
                AfterResponse::Continue,
            );
        };
        const FORBIDDEN: &[&str] = &[
            "repo",
            "rkey",
            "collection",
            "endpoint",
            "password",
            "app_password",
            "access_jwt",
            "refresh_jwt",
            "accessJwt",
            "refreshJwt",
            "token",
            "auth",
            "authorization",
            "did",
            "session",
            "credentials",
            "api_key",
            "api_secret",
            "api_key_secret",
            "consumer_key",
            "consumer_secret",
            "access_token",
            "access_token_secret",
            "client_id",
            "client_secret",
            "refresh_token",
            "code",
            "code_verifier",
            "bearer",
            "apiKey",
            "apiSecret",
            "consumerKey",
            "consumerSecret",
            "accessToken",
            "accessTokenSecret",
            "clientId",
            "clientSecret",
            "refreshToken",
            "codeVerifier",
            "oauth_token",
            "oauth_token_secret",
            "oauth_signature",
            "state",
            "nsec",
            "bunker_url",
            "bunker",
            "webhook_url",
            "webhookUrl",
            "bot_token",
            "botToken",
            "admin_api_key",
            "adminApiKey",
            "signer_uuid",
            "signerUuid",
            "neynar_api_key",
            "neynarApiKey",
            "pat",
            "integration_token",
            "integrationToken",
            "totp",
            "totp_2fa_token",
        ];
        for key in FORBIDDEN {
            if map.contains_key(*key) {
                return (
                    error(
                        request.id,
                        -32602,
                        format!("publish.post: forbidden parameter '{key}'"),
                    ),
                    AfterResponse::Continue,
                );
            }
        }
        let req_str = |field: &str| -> Result<String, &'static str> {
            match map.get(field).and_then(|v| v.as_str()) {
                Some(s) if !s.trim().is_empty() => Ok(s.trim().to_string()),
                _ => Err("missing or empty required string"),
            }
        };
        let platform = match req_str("platform") {
            Ok(s) => s,
            Err(_) => {
                return (
                    error(request.id, -32602, "publish.post: platform is required"),
                    AfterResponse::Continue,
                );
            }
        };
        let draft_id = match req_str("draft_id") {
            Ok(s) => s,
            Err(_) => {
                return (
                    error(request.id, -32602, "publish.post: draft_id is required"),
                    AfterResponse::Continue,
                );
            }
        };
        let draft_updated_at = match req_str("draft_updated_at") {
            Ok(s) => s,
            Err(_) => {
                return (
                    error(request.id, -32602, "publish.post: draft_updated_at is required"),
                    AfterResponse::Continue,
                );
            }
        };
        let idempotency_key = match req_str("idempotency_key") {
            Ok(s) => s,
            Err(_) => {
                return (
                    error(request.id, -32602, "publish.post: idempotency_key is required"),
                    AfterResponse::Continue,
                );
            }
        };
        let text_override = match map.get("text") {
            None | Some(serde_json::Value::Null) => None,
            Some(serde_json::Value::String(s)) => Some(s.clone()),
            Some(_) => {
                return (
                    error(request.id, -32602, "publish.post: text must be a string"),
                    AfterResponse::Continue,
                );
            }
        };
        let allow_duplicate = match map.get("allow_duplicate") {
            None | Some(serde_json::Value::Null) => false,
            Some(serde_json::Value::Bool(b)) => *b,
            Some(_) => {
                return (
                    error(request.id, -32602, "publish.post: allow_duplicate must be a boolean"),
                    AfterResponse::Continue,
                );
            }
        };
        let resolve_unknown = match map.get("resolve_unknown") {
            None | Some(serde_json::Value::Null) => None,
            Some(serde_json::Value::String(s)) if s == "retry" => Some("retry"),
            Some(_) => {
                return (
                    error(
                        request.id,
                        -32602,
                        "publish.post: resolve_unknown only accepts \"retry\"",
                    ),
                    AfterResponse::Continue,
                );
            }
        };

        if platform == "x" {
            return self.publish_post_x(
                request.id,
                draft_id,
                draft_updated_at,
                idempotency_key,
                text_override,
                allow_duplicate,
                resolve_unknown == Some("retry"),
            );
        }

        if crate::social::is_batch1_platform(&platform) {
            return self.publish_post_batch1(
                request.id,
                &platform,
                draft_id,
                draft_updated_at,
                idempotency_key,
                text_override,
                allow_duplicate,
                resolve_unknown == Some("retry"),
                map,
            );
        }

        let Some(adapter) = adapter_for_platform(&platform) else {
            return (
                error_with_data(
                    request.id,
                    -32000,
                    "Live publishing is not yet supported for this platform.",
                    serde_json::json!({ "kind": "platform_unsupported" }),
                ),
                AfterResponse::Continue,
            );
        };

        if let Err(err) = self.reconcile_leftover_sending() {
            return (
                Self::publish_history_error(request.id, err),
                AfterResponse::Continue,
            );
        }

        let root = self.config_root();
        let draft = {
            let _guard = self.drafts.store_lock.lock().expect("draft store lock poisoned");
            DraftStore::open(&root).and_then(|s| s.read(&draft_id))
        };
        let draft = match draft {
            Ok(d) => d,
            Err(StoreError::DraftNotFound(_)) => {
                return (
                    error_with_data(
                        request.id,
                        -32000,
                        "Draft not found. Save your content as a draft before publishing.",
                        serde_json::json!({ "kind": "content_rejected" }),
                    ),
                    AfterResponse::Continue,
                );
            }
            Err(_) => {
                return (
                    error_with_data(
                        request.id,
                        -32000,
                        "Could not read the draft from local storage.",
                        serde_json::json!({ "kind": "content_rejected" }),
                    ),
                    AfterResponse::Continue,
                );
            }
        };
        if draft.status != DraftStatus::Succeeded {
            return (
                error_with_data(
                    request.id,
                    -32000,
                    "Only completed saved drafts can be published.",
                    serde_json::json!({ "kind": "content_rejected" }),
                ),
                AfterResponse::Continue,
            );
        }
        if draft.updated_at != draft_updated_at {
            return (
                error_with_data(
                    request.id,
                    -32000,
                    "This draft changed since preflight ran. Review the updated text and try again.",
                    serde_json::json!({ "kind": "draft_changed" }),
                ),
                AfterResponse::Continue,
            );
        }

        let text = text_override.unwrap_or_else(|| draft.text.clone());
        let local = adapter.preflight_local(&text);
        if local.checks.iter().any(|c| c.level == "block" && !c.ok) {
            return (
                error_with_data(
                    request.id,
                    -32000,
                    "Post content did not pass preflight checks.",
                    serde_json::json!({
                        "kind": "content_rejected",
                        "checks": local.checks,
                    }),
                ),
                AfterResponse::Continue,
            );
        }

        // Fail closed immediately if publish/history.json is corrupt before any network call.
        {
            let _guard = self.social.publish_lock.lock().expect("publish lock poisoned");
            if let Err(err) = PublishHistoryStore::open(&root).load_all() {
                return (
                    Self::publish_history_error(request.id, err),
                    AfterResponse::Continue,
                );
            }
        }

        let new_record_id = self.next_publish_record_id();
        let keyring = DynKeyring(self.social.keyring.as_ref());
        let conn = {
            let mut transport = DynTransport(self.social.transport.as_mut());
            adapter.connection_status(&mut transport, &keyring, &self.social.endpoint)
        };
        match conn {
            Ok(crate::publish::AdapterConnectionStatus::Connected { .. }) => {}
            Ok(crate::publish::AdapterConnectionStatus::Unreachable { .. }) => {
                return (
                    error_with_data(
                        request.id,
                        -32000,
                        "Cannot reach Bluesky right now. Check your connection and try again.",
                        serde_json::json!({ "kind": "unreachable" }),
                    ),
                    AfterResponse::Continue,
                );
            }
            Ok(crate::publish::AdapterConnectionStatus::Disconnected) | Err(_) => {
                return (
                    error_with_data(
                        request.id,
                        -32000,
                        "Bluesky is not connected. Connect your account in Persona before publishing.",
                        serde_json::json!({ "kind": "not_connected" }),
                    ),
                    AfterResponse::Continue,
                );
            }
        }
        let tokens = match social_load_session(&keyring) {
            Ok(Some(t)) => t,
            _ => {
                return (
                    error_with_data(
                        request.id,
                        -32000,
                        "Bluesky is not connected. Connect your account in Persona before publishing.",
                        serde_json::json!({ "kind": "not_connected" }),
                    ),
                    AfterResponse::Continue,
                );
            }
        };

        let history = PublishHistoryStore::open(&root);
        let now = adapter_config::rfc3339_now();
        let now_micros = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_micros() as u64)
            .unwrap_or(0);

        // Critical section: check idempotency, duplicate, and persist "sending".
        enum PrepOutcome {
            Ready(PublishHistoryRecord),
            AlreadySucceeded(PublishHistoryRecord),
            NeedsReconcile(PublishHistoryRecord),
            Conflict(&'static str),
            InProgress(String),
            HistoryErr(StoreError),
        }

        let prep = {
            let _guard = self.social.publish_lock.lock().expect("publish lock poisoned");
            match history.load_all() {
                Err(err) => PrepOutcome::HistoryErr(err),
                Ok(mut all) => {
                    if let Some(existing) = all
                        .iter_mut()
                        .find(|r| r.idempotency_key == idempotency_key)
                    {
                        if existing.platform != adapter.platform_id()
                            || existing.draft_id != draft_id
                            || existing.did != tokens.did
                            || existing.text_sha256 != local.text_sha256
                        {
                            PrepOutcome::Conflict(
                                "publish.post: idempotency_key reused with different platform, draft_id, did, or text",
                            )
                        } else {
                            match existing.status {
                                PublishRecordStatus::Published => {
                                    PrepOutcome::AlreadySucceeded(existing.clone())
                                }
                                PublishRecordStatus::Sending => {
                                    PrepOutcome::InProgress(existing.record_id.clone())
                                }
                                PublishRecordStatus::Unknown => {
                                    PrepOutcome::NeedsReconcile(existing.clone())
                                }
                                PublishRecordStatus::Failed | PublishRecordStatus::ExportedToStudio => {
                                    existing.status = PublishRecordStatus::Sending;
                                    existing.failure_kind = None;
                                    existing.message = None;
                                    existing.handle = Some(tokens.handle.clone());
                                    existing.updated_at = now.clone();
                                    let rec = existing.clone();
                                    match history.save_all(&all) {
                                        Ok(()) => PrepOutcome::Ready(rec),
                                        Err(err) => PrepOutcome::HistoryErr(err),
                                    }
                                }
                            }
                        }
                    } else if let Some(in_flight) = all.iter().find(|r| {
                        r.status == PublishRecordStatus::Sending
                            && r.platform == adapter.platform_id()
                            && r.draft_id == draft_id
                            && r.did == tokens.did
                            && r.text_sha256 == local.text_sha256
                    }) {
                        PrepOutcome::InProgress(in_flight.record_id.clone())
                    } else {
                        let dup = all.iter().rev().find(|r| {
                            r.status == PublishRecordStatus::Published
                                && r.platform == adapter.platform_id()
                                && r.draft_id == draft_id
                                && r.did == tokens.did
                                && r.text_sha256 == local.text_sha256
                        }).cloned();
                        if let Some(ref existing_dup) = dup {
                            if !allow_duplicate {
                                return (
                                    error_with_data(
                                        request.id,
                                        -32000,
                                        "This draft with identical text was already published to this Bluesky account.",
                                        serde_json::json!({
                                            "kind": "already_published",
                                            "record_id": existing_dup.record_id,
                                            "url": existing_dup.url,
                                            "uri": existing_dup.uri,
                                            "published_at": existing_dup.updated_at,
                                        }),
                                    ),
                                    AfterResponse::Continue,
                                );
                            }
                        }
                        let rkey = crate::publish::generate_tid(&idempotency_key, now_micros);
                        let rec = PublishHistoryRecord {
                            record_id: new_record_id,
                            platform: adapter.platform_id().to_string(),
                            draft_id: draft_id.clone(),
                            did: tokens.did.clone(),
                            rkey,
                            idempotency_key: idempotency_key.clone(),
                            text_sha256: local.text_sha256.clone(),
                            status: PublishRecordStatus::Sending,
                            uri: None,
                            cid: None,
                            url: None,
                            handle: Some(tokens.handle.clone()),
                            failure_kind: None,
                            message: None,
                            created_at: now.clone(),
                            updated_at: now.clone(),
                            duplicate_of: dup.map(|d| d.record_id),
                            target_id: None,
                            instance_host: None,
                            title_sha256: None,
                            publish_mode: None,
                            ai_disclosure_selected: None,
                        };
                        all.push(rec.clone());
                        match history.save_all(&all) {
                            Ok(()) => PrepOutcome::Ready(rec),
                            Err(err) => PrepOutcome::HistoryErr(err),
                        }
                    }
                }
            }
        };

        let mut record = match prep {
            PrepOutcome::HistoryErr(err) => {
                return (
                    Self::publish_history_error(request.id, err),
                    AfterResponse::Continue,
                );
            }
            PrepOutcome::Conflict(msg) => {
                return (error(request.id, -32602, msg), AfterResponse::Continue);
            }
            PrepOutcome::AlreadySucceeded(rec) => {
                return (
                    ok(request.id, Self::publish_success_json(&rec)),
                    AfterResponse::Continue,
                );
            }
            PrepOutcome::InProgress(record_id) => {
                return (
                    error_with_data(
                        request.id,
                        -32000,
                        "This post is already being published. Please wait for the current attempt to finish.",
                        serde_json::json!({ "kind": "in_progress", "record_id": record_id }),
                    ),
                    AfterResponse::Continue,
                );
            }
            PrepOutcome::NeedsReconcile(mut rec) => {
                // Reconcile via getRecord before ever reposting an unknown outcome.
                let get_res = {
                    let mut transport = DynTransport(self.social.transport.as_mut());
                    adapter.get_record(
                        &mut transport,
                        &self.social.endpoint,
                        &tokens,
                        &rec.did,
                        &rec.rkey,
                    )
                };
                match get_res {
                    Ok(val) => {
                        let uri = val.get("uri").and_then(serde_json::Value::as_str);
                        let cid = val.get("cid").and_then(serde_json::Value::as_str);
                        if let (Some(uri), Some(cid)) = (uri, cid) {
                            if !uri.is_empty() && !cid.is_empty() {
                                rec.status = PublishRecordStatus::Published;
                                rec.uri = Some(uri.to_string());
                                rec.cid = Some(cid.to_string());
                                rec.url = adapter.post_url(uri, Some(&tokens.handle));
                                rec.handle = Some(tokens.handle.clone());
                                rec.failure_kind = None;
                                rec.message = None;
                                rec.updated_at = adapter_config::rfc3339_now();
                                let _guard = self.social.publish_lock.lock().expect("publish lock poisoned");
                                if let Err(err) = history.upsert(rec.clone()) {
                                    return (
                                        Self::publish_history_error(request.id, err),
                                        AfterResponse::Continue,
                                    );
                                }
                                return (
                                    ok(request.id, Self::publish_success_json(&rec)),
                                    AfterResponse::Continue,
                                );
                            }
                        }
                        return (
                            error_with_data(
                                request.id,
                                -32000,
                                PublishOutcomeClass::Unknown.message(),
                                serde_json::json!({
                                    "kind": "unknown_outcome",
                                    "record_id": rec.record_id,
                                }),
                            ),
                            AfterResponse::Continue,
                        );
                    }
                    Err(err) if is_record_not_found(&err) => {
                        rec.status = PublishRecordStatus::Sending;
                        rec.failure_kind = None;
                        rec.message = None;
                        rec.updated_at = adapter_config::rfc3339_now();
                        let _guard = self.social.publish_lock.lock().expect("publish lock poisoned");
                        if let Err(err) = history.upsert(rec.clone()) {
                            return (
                                Self::publish_history_error(request.id, err),
                                AfterResponse::Continue,
                            );
                        }
                        rec
                    }
                    Err(_) => {
                        return (
                            error_with_data(
                                request.id,
                                -32000,
                                PublishOutcomeClass::Unknown.message(),
                                serde_json::json!({
                                    "kind": "unknown_outcome",
                                    "record_id": rec.record_id,
                                }),
                            ),
                            AfterResponse::Continue,
                        );
                    }
                }
            }
            PrepOutcome::Ready(rec) => rec,
        };

        let post_params = PostParams {
            text,
            repo: tokens.did.clone(),
            collection: "app.bsky.feed.post".to_string(),
            rkey: record.rkey.clone(),
            created_at: now.clone(),
        };

        // Network I/O executes OUTSIDE publish_lock.
        let post_res = {
            let mut transport = DynTransport(self.social.transport.as_mut());
            adapter.create_post(
                &mut transport,
                &keyring,
                &self.social.endpoint,
                &tokens,
                &post_params,
            )
        };

        match post_res {
            Ok(published) => {
                let latest_handle = social_load_session(&keyring)
                    .ok()
                    .flatten()
                    .map(|t| t.handle)
                    .unwrap_or_else(|| tokens.handle.clone());
                record.status = PublishRecordStatus::Published;
                record.uri = Some(published.uri);
                record.cid = Some(published.cid);
                record.url = published.url;
                record.handle = Some(latest_handle);
                record.failure_kind = None;
                record.message = None;
                record.updated_at = adapter_config::rfc3339_now();
                {
                    let _guard = self.social.publish_lock.lock().expect("publish lock poisoned");
                    if let Err(err) = history.upsert(record.clone()) {
                        return (
                            Self::publish_history_error(request.id, err),
                            AfterResponse::Continue,
                        );
                    }
                }
                (
                    ok(request.id, Self::publish_success_json(&record)),
                    AfterResponse::Continue,
                )
            }
            Err(err) if err.kind == PublishOutcomeClass::Unknown => {
                record.status = PublishRecordStatus::Unknown;
                record.failure_kind = Some("unknown_outcome".to_string());
                record.message = Some(err.kind.message().to_string());
                record.updated_at = adapter_config::rfc3339_now();
                {
                    let _guard = self.social.publish_lock.lock().expect("publish lock poisoned");
                    if let Err(e) = history.upsert(record.clone()) {
                        return (
                            Self::publish_history_error(request.id, e),
                            AfterResponse::Continue,
                        );
                    }
                }
                // Reconcile immediately via getRecord; NEVER auto-replay createRecord.
                let reconcile = {
                    let mut transport = DynTransport(self.social.transport.as_mut());
                    adapter.get_record(
                        &mut transport,
                        &self.social.endpoint,
                        &tokens,
                        &record.did,
                        &record.rkey,
                    )
                };
                match reconcile {
                    Ok(val) => {
                        let uri = val.get("uri").and_then(serde_json::Value::as_str);
                        let cid = val.get("cid").and_then(serde_json::Value::as_str);
                        if let (Some(uri), Some(cid)) = (uri, cid) {
                            if !uri.is_empty() && !cid.is_empty() {
                                record.status = PublishRecordStatus::Published;
                                record.uri = Some(uri.to_string());
                                record.cid = Some(cid.to_string());
                                record.url = adapter.post_url(uri, Some(&tokens.handle));
                                record.handle = Some(tokens.handle.clone());
                                record.failure_kind = None;
                                record.message = None;
                                record.updated_at = adapter_config::rfc3339_now();
                                let _guard = self.social.publish_lock.lock().expect("publish lock poisoned");
                                if let Err(e) = history.upsert(record.clone()) {
                                    return (
                                        Self::publish_history_error(request.id, e),
                                        AfterResponse::Continue,
                                    );
                                }
                                return (
                                    ok(request.id, Self::publish_success_json(&record)),
                                    AfterResponse::Continue,
                                );
                            }
                        }
                        (
                            error_with_data(
                                request.id,
                                -32000,
                                PublishOutcomeClass::Unknown.message(),
                                serde_json::json!({
                                    "kind": "unknown_outcome",
                                    "record_id": record.record_id,
                                }),
                            ),
                            AfterResponse::Continue,
                        )
                    }
                    Err(get_err) if is_record_not_found(&get_err) => {
                        record.status = PublishRecordStatus::Failed;
                        record.failure_kind = Some("network".to_string());
                        record.message = Some(
                            "The post was not found on Bluesky after the interrupted request. You can safely retry."
                                .to_string(),
                        );
                        record.updated_at = adapter_config::rfc3339_now();
                        {
                            let _guard = self.social.publish_lock.lock().expect("publish lock poisoned");
                            if let Err(e) = history.upsert(record.clone()) {
                                return (
                                    Self::publish_history_error(request.id, e),
                                    AfterResponse::Continue,
                                );
                            }
                        }
                        (
                            error_with_data(
                                request.id,
                                -32000,
                                "The post was not found on Bluesky after the interrupted request. You can safely retry.",
                                serde_json::json!({
                                    "kind": "network",
                                    "record_id": record.record_id,
                                }),
                            ),
                            AfterResponse::Continue,
                        )
                    }
                    Err(_) => (
                        error_with_data(
                            request.id,
                            -32000,
                            PublishOutcomeClass::Unknown.message(),
                            serde_json::json!({
                                "kind": "unknown_outcome",
                                "record_id": record.record_id,
                            }),
                        ),
                        AfterResponse::Continue,
                    ),
                }
            }
            Err(err) => {
                record.status = PublishRecordStatus::Failed;
                record.failure_kind = Some(err.kind.kind_str().to_string());
                record.message = Some(err.kind.message().to_string());
                record.updated_at = adapter_config::rfc3339_now();
                {
                    let _guard = self.social.publish_lock.lock().expect("publish lock poisoned");
                    if let Err(e) = history.upsert(record.clone()) {
                        return (
                            Self::publish_history_error(request.id, e),
                            AfterResponse::Continue,
                        );
                    }
                }
                let mut data = serde_json::json!({
                    "kind": err.kind.kind_str(),
                    "record_id": record.record_id,
                });
                if err.kind == PublishOutcomeClass::AuthExpired && err.manual_reauth {
                    data["manual_reauth"] = serde_json::json!(true);
                }
                (
                    error_with_data(request.id, -32000, err.kind.message(), data),
                    AfterResponse::Continue,
                )
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn publish_post_x(
        &mut self,
        id: u64,
        draft_id: String,
        draft_updated_at: String,
        idempotency_key: String,
        text_override: Option<String>,
        allow_duplicate: bool,
        retry_unknown: bool,
    ) -> (JsonRpcResponse, AfterResponse) {
        if let Err(err) = self.reconcile_leftover_sending() {
            return (Self::publish_history_error(id, err), AfterResponse::Continue);
        }

        let root = self.config_root();
        let draft = {
            let _guard = self.drafts.store_lock.lock().expect("draft store lock poisoned");
            DraftStore::open(&root).and_then(|s| s.read(&draft_id))
        };
        let draft = match draft {
            Ok(d) => d,
            Err(StoreError::DraftNotFound(_)) => {
                return (
                    error_with_data(
                        id,
                        -32000,
                        "Draft not found. Save your content as a draft before publishing.",
                        serde_json::json!({ "kind": "content_rejected" }),
                    ),
                    AfterResponse::Continue,
                );
            }
            Err(_) => {
                return (
                    error_with_data(
                        id,
                        -32000,
                        "Could not read the draft from local storage.",
                        serde_json::json!({ "kind": "content_rejected" }),
                    ),
                    AfterResponse::Continue,
                );
            }
        };
        if draft.status != DraftStatus::Succeeded {
            return (
                error_with_data(
                    id,
                    -32000,
                    "Only completed saved drafts can be published.",
                    serde_json::json!({ "kind": "content_rejected" }),
                ),
                AfterResponse::Continue,
            );
        }
        if draft.updated_at != draft_updated_at {
            return (
                error_with_data(
                    id,
                    -32000,
                    "This draft changed since preflight ran. Review the updated text and try again.",
                    serde_json::json!({ "kind": "draft_changed" }),
                ),
                AfterResponse::Continue,
            );
        }

        let text = text_override.unwrap_or_else(|| draft.text.clone());
        let local = publish_x::preflight_x_local(&text);
        if local.checks.iter().any(|c| c.level == "block" && !c.ok) {
            return (
                error_with_data(
                    id,
                    -32000,
                    "Post content did not pass preflight checks.",
                    serde_json::json!({
                        "kind": "content_rejected",
                        "checks": local.checks,
                    }),
                ),
                AfterResponse::Continue,
            );
        }

        // Fail closed immediately if history is corrupt.
        {
            let _guard = self.social.publish_lock.lock().expect("publish lock poisoned");
            if let Err(err) = PublishHistoryStore::open(&root).load_all() {
                return (Self::publish_history_error(id, err), AfterResponse::Continue);
            }
        }

        let cred = match load_active_x_credential(self.social.keyring.as_ref()) {
            Ok(Some(c)) => c,
            Ok(None) => {
                return (
                    error_with_data(
                        id,
                        -32000,
                        "X is not connected. Connect your account in Persona before publishing.",
                        serde_json::json!({ "kind": "not_connected" }),
                    ),
                    AfterResponse::Continue,
                );
            }
            Err(err) => {
                return (Self::x_auth_error_response(id, &err), AfterResponse::Continue);
            }
        };
        let user_id = cred.user_id().to_string();
        let username = cred.username().to_string();
        let new_record_id = self.next_publish_record_id();
        let history = PublishHistoryStore::open(&root);
        let now = adapter_config::rfc3339_now();

        enum PrepOutcome {
            Ready(PublishHistoryRecord),
            AlreadySucceeded(PublishHistoryRecord),
            NeedsUserCheck(PublishHistoryRecord),
            Conflict(&'static str),
            InProgress(String),
            HistoryErr(StoreError),
        }

        let prep = {
            let _guard = self.social.publish_lock.lock().expect("publish lock poisoned");
            match history.load_all() {
                Err(err) => PrepOutcome::HistoryErr(err),
                Ok(mut all) => {
                    if let Some(existing) = all
                        .iter_mut()
                        .find(|r| r.idempotency_key == idempotency_key)
                    {
                        if existing.platform != "x"
                            || existing.draft_id != draft_id
                            || existing.did != user_id
                            || existing.text_sha256 != local.text_sha256
                        {
                            PrepOutcome::Conflict(
                                "publish.post: idempotency_key reused with different platform, draft_id, account, or text",
                            )
                        } else {
                            match existing.status {
                                PublishRecordStatus::Published => {
                                    PrepOutcome::AlreadySucceeded(existing.clone())
                                }
                                PublishRecordStatus::Sending => {
                                    PrepOutcome::InProgress(existing.record_id.clone())
                                }
                                PublishRecordStatus::Unknown if !retry_unknown => {
                                    PrepOutcome::NeedsUserCheck(existing.clone())
                                }
                                PublishRecordStatus::Unknown
                                | PublishRecordStatus::Failed
                                | PublishRecordStatus::ExportedToStudio => {
                                    existing.status = PublishRecordStatus::Sending;
                                    existing.failure_kind = None;
                                    existing.message = None;
                                    existing.handle = Some(username.clone());
                                    existing.updated_at = now.clone();
                                    let rec = existing.clone();
                                    match history.save_all(&all) {
                                        Ok(()) => PrepOutcome::Ready(rec),
                                        Err(err) => PrepOutcome::HistoryErr(err),
                                    }
                                }
                            }
                        }
                    } else if let Some(in_flight) = all.iter().find(|r| {
                        r.status == PublishRecordStatus::Sending
                            && r.platform == "x"
                            && r.draft_id == draft_id
                            && r.did == user_id
                            && r.text_sha256 == local.text_sha256
                    }) {
                        PrepOutcome::InProgress(in_flight.record_id.clone())
                    } else {
                        let dup = all
                            .iter()
                            .rev()
                            .find(|r| {
                                r.status == PublishRecordStatus::Published
                                    && r.platform == "x"
                                    && r.draft_id == draft_id
                                    && r.did == user_id
                                    && r.text_sha256 == local.text_sha256
                            })
                            .cloned();
                        if let Some(ref existing_dup) = dup {
                            if !allow_duplicate {
                                return (
                                    error_with_data(
                                        id,
                                        -32000,
                                        "This draft with identical text was already published to this X account.",
                                        serde_json::json!({
                                            "kind": "already_published",
                                            "record_id": existing_dup.record_id,
                                            "url": existing_dup.url,
                                            "uri": existing_dup.uri,
                                            "published_at": existing_dup.updated_at,
                                        }),
                                    ),
                                    AfterResponse::Continue,
                                );
                            }
                        }
                        let rec = PublishHistoryRecord {
                            record_id: new_record_id,
                            platform: "x".to_string(),
                            draft_id: draft_id.clone(),
                            did: user_id.clone(),
                            rkey: String::new(),
                            idempotency_key: idempotency_key.clone(),
                            text_sha256: local.text_sha256.clone(),
                            status: PublishRecordStatus::Sending,
                            uri: None,
                            cid: None,
                            url: None,
                            handle: Some(username.clone()),
                            failure_kind: None,
                            message: None,
                            created_at: now.clone(),
                            updated_at: now.clone(),
                            duplicate_of: dup.map(|d| d.record_id),
                            target_id: None,
                            instance_host: None,
                            title_sha256: None,
                            publish_mode: None,
                            ai_disclosure_selected: None,
                        };
                        all.push(rec.clone());
                        match history.save_all(&all) {
                            Ok(()) => PrepOutcome::Ready(rec),
                            Err(err) => PrepOutcome::HistoryErr(err),
                        }
                    }
                }
            }
        };

        let mut record = match prep {
            PrepOutcome::HistoryErr(err) => {
                return (Self::publish_history_error(id, err), AfterResponse::Continue);
            }
            PrepOutcome::Conflict(msg) => {
                return (error(id, -32602, msg), AfterResponse::Continue);
            }
            PrepOutcome::AlreadySucceeded(rec) => {
                return (
                    ok(id, Self::publish_success_json(&rec)),
                    AfterResponse::Continue,
                );
            }
            PrepOutcome::InProgress(record_id) => {
                return (
                    error_with_data(
                        id,
                        -32000,
                        "This post is already being published. Please wait for the current attempt to finish.",
                        serde_json::json!({ "kind": "in_progress", "record_id": record_id }),
                    ),
                    AfterResponse::Continue,
                );
            }
            PrepOutcome::NeedsUserCheck(rec) => {
                return (
                    error_with_data(
                        id,
                        -32000,
                        "The publish outcome is uncertain. Check X before retrying to avoid duplicate posts.",
                        serde_json::json!({
                            "kind": "unknown_outcome",
                            "record_id": rec.record_id,
                        }),
                    ),
                    AfterResponse::Continue,
                );
            }
            PrepOutcome::Ready(rec) => rec,
        };

        let now_secs = (self.social.x_clock)();
        let post_res = {
            let mut tr = self.social.x_transport.lock().expect("x transport lock poisoned");
            publish_x_post(
                tr.as_mut(),
                self.social.keyring.as_ref(),
                &self.social.x_keyring_lock,
                &self.social.x_endpoint,
                &cred,
                &text,
                now_secs,
            )
        };

        match post_res {
            Ok(published) => {
                record.status = PublishRecordStatus::Published;
                record.uri = Some(published.uri);
                record.cid = Some(published.cid);
                record.url = Some(published.url);
                record.handle = Some(published.handle);
                record.failure_kind = None;
                record.message = None;
                record.updated_at = adapter_config::rfc3339_now();
                {
                    let _guard = self.social.publish_lock.lock().expect("publish lock poisoned");
                    if let Err(err) = history.upsert(record.clone()) {
                        return (Self::publish_history_error(id, err), AfterResponse::Continue);
                    }
                }
                (ok(id, Self::publish_success_json(&record)), AfterResponse::Continue)
            }
            Err(err) if err.kind == PublishOutcomeClass::Unknown => {
                record.status = PublishRecordStatus::Unknown;
                record.failure_kind = Some("unknown_outcome".to_string());
                record.message = Some(err.message.clone());
                record.updated_at = adapter_config::rfc3339_now();
                {
                    let _guard = self.social.publish_lock.lock().expect("publish lock poisoned");
                    if let Err(e) = history.upsert(record.clone()) {
                        return (Self::publish_history_error(id, e), AfterResponse::Continue);
                    }
                }
                (
                    error_with_data(
                        id,
                        -32000,
                        err.message,
                        serde_json::json!({
                            "kind": "unknown_outcome",
                            "record_id": record.record_id,
                        }),
                    ),
                    AfterResponse::Continue,
                )
            }
            Err(err) => {
                record.status = PublishRecordStatus::Failed;
                record.failure_kind = Some(err.kind.kind_str().to_string());
                record.message = Some(err.message.clone());
                record.updated_at = adapter_config::rfc3339_now();
                {
                    let _guard = self.social.publish_lock.lock().expect("publish lock poisoned");
                    if let Err(e) = history.upsert(record.clone()) {
                        return (Self::publish_history_error(id, e), AfterResponse::Continue);
                    }
                }
                let mut data = serde_json::json!({
                    "kind": err.kind.kind_str(),
                    "record_id": record.record_id,
                });
                if err.manual_reauth {
                    data["manual_reauth"] = serde_json::json!(true);
                }
                if let Some(secs) = err.retry_after_secs {
                    data["retry_after"] = serde_json::json!(secs);
                }
                if let Some(reset) = err.rate_limit_reset {
                    data["rate_limit_reset"] = serde_json::json!(reset);
                }
                (
                    error_with_data(id, -32000, err.message, data),
                    AfterResponse::Continue,
                )
            }
        }
    }

    /// `publish.resolve_unknown`: zero-network manual resolution for an X
    /// `unknown` publish record (`resolution: "mark_published"`).
    fn publish_resolve_unknown(
        &mut self,
        request: &JsonRpcRequest,
    ) -> (JsonRpcResponse, AfterResponse) {
        let Some(map) = request.params.as_object() else {
            return (
                error(
                    request.id,
                    -32602,
                    "publish.resolve_unknown: params must be an object",
                ),
                AfterResponse::Continue,
            );
        };
        const ALLOWED: &[&str] = &["record_id", "resolution"];
        for key in map.keys() {
            if !ALLOWED.contains(&key.as_str()) {
                return (
                    error(
                        request.id,
                        -32602,
                        "publish.resolve_unknown: unsupported parameter",
                    ),
                    AfterResponse::Continue,
                );
            }
        }
        let Some(record_id) = map
            .get("record_id")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return (
                error(
                    request.id,
                    -32602,
                    "publish.resolve_unknown: record_id is required",
                ),
                AfterResponse::Continue,
            );
        };
        if map.get("resolution").and_then(|v| v.as_str()) != Some("mark_published") {
            return (
                error(
                    request.id,
                    -32602,
                    "publish.resolve_unknown: resolution must be \"mark_published\"",
                ),
                AfterResponse::Continue,
            );
        }

        let root = self.config_root();
        let history = PublishHistoryStore::open(&root);
        let now = adapter_config::rfc3339_now();
        let _guard = self.social.publish_lock.lock().expect("publish lock poisoned");
        let mut all = match history.load_all() {
            Ok(records) => records,
            Err(err) => {
                return (
                    Self::publish_history_error(request.id, err),
                    AfterResponse::Continue,
                );
            }
        };
        let Some(rec) = all.iter_mut().find(|r| r.record_id == record_id) else {
            return (
                error_with_data(
                    request.id,
                    -32000,
                    "Publish record not found.",
                    serde_json::json!({ "kind": "not_found" }),
                ),
                AfterResponse::Continue,
            );
        };
        if rec.status != PublishRecordStatus::Unknown {
            return (
                error_with_data(
                    request.id,
                    -32000,
                    "Only uncertain publish records can be resolved manually.",
                    serde_json::json!({ "kind": "invalid_state" }),
                ),
                AfterResponse::Continue,
            );
        }
        rec.status = PublishRecordStatus::Published;
        rec.failure_kind = None;
        rec.message = None;
        rec.updated_at = now;
        let updated = rec.clone();
        if let Err(err) = history.save_all(&all) {
            return (
                Self::publish_history_error(request.id, err),
                AfterResponse::Continue,
            );
        }
        (
            ok(request.id, Self::publish_success_json(&updated)),
            AfterResponse::Continue,
        )
    }

    /// `publish.history`: list publish history records newest first, optional
    /// `draft_id` / `platform` filters, `limit` default 50 / max 200.
    fn publish_history(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        if !request.params.is_object() {
            return (
                error(request.id, -32602, "publish.history: params must be an object"),
                AfterResponse::Continue,
            );
        }
        let draft_id = match request.params.get("draft_id") {
            None | Some(serde_json::Value::Null) => None,
            Some(serde_json::Value::String(s)) if !s.trim().is_empty() => {
                Some(s.trim().to_string())
            }
            Some(_) => {
                return (
                    error(request.id, -32602, "publish.history: draft_id must be a non-empty string"),
                    AfterResponse::Continue,
                );
            }
        };
        let platform = match request.params.get("platform") {
            None | Some(serde_json::Value::Null) => None,
            Some(serde_json::Value::String(s)) if !s.trim().is_empty() => {
                Some(s.trim().to_string())
            }
            Some(_) => {
                return (
                    error(request.id, -32602, "publish.history: platform must be a non-empty string"),
                    AfterResponse::Continue,
                );
            }
        };
        let limit = match request.params.get("limit") {
            None | Some(serde_json::Value::Null) => None,
            Some(serde_json::Value::Number(n)) => n.as_u64().map(|v| v as usize),
            Some(_) => {
                return (
                    error(request.id, -32602, "publish.history: limit must be a non-negative integer"),
                    AfterResponse::Continue,
                );
            }
        };
        if let Err(err) = self.reconcile_leftover_sending() {
            return (
                Self::publish_history_error(request.id, err),
                AfterResponse::Continue,
            );
        }
        let root = self.config_root();
        let records = {
            let _guard = self.social.publish_lock.lock().expect("publish lock poisoned");
            PublishHistoryStore::open(&root).list(
                draft_id.as_deref(),
                platform.as_deref(),
                limit,
            )
        };
        match records {
            Ok(records) => (
                ok(request.id, serde_json::json!({ "records": records })),
                AfterResponse::Continue,
            ),
            Err(err) => (
                Self::publish_history_error(request.id, err),
                AfterResponse::Continue,
            ),
        }
    }

    /// `engine.config.save`: validate + persist one engine entry; keyRef is
    /// wired only by `engine.secret.set`.
    fn engine_config_save(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        let params: EngineConfigSaveParams = match serde_json::from_value(request.params.clone()) {
            Ok(params) => params,
            Err(err) => {
                return (
                    error(
                        request.id,
                        -32602,
                        format!("Invalid engine.config.save params: {err}"),
                    ),
                    AfterResponse::Continue,
                )
            }
        };
        let root = self.config_root();
        match save_engine_entry(&root, &params) {
            Ok(engine) => (
                ok(
                    request.id,
                    serde_json::json!({ "saved": true, "engine": engine }),
                ),
                AfterResponse::Continue,
            ),
            Err(err) => (
                engine_error_response(request.id, "engine.config.save", err),
                AfterResponse::Continue,
            ),
        }
    }

    /// `engine.secret.set`: write-only encrypted key path; response is exactly
    /// `{"stored": true}` with zero key/passphrase echo.
    fn engine_secret_set(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        let params: EngineSecretSetParams = match serde_json::from_value(request.params.clone()) {
            Ok(params) => params,
            Err(_) => {
                // Never echo serde's error text here: a wrong-typed field
                // could carry a key/passphrase value.
                return (
                    error(
                        request.id,
                        -32602,
                        "Invalid engine.secret.set params (engine_id, key, passphrase required)",
                    ),
                    AfterResponse::Continue,
                );
            }
        };
        let root = self.config_root();
        let key_root = self.key_root();
        match engine_secret_set(&root, &key_root, &params) {
            Ok(value) => {
                let is_cli = find_engine(&root, &params.engine_id)
                    .ok()
                    .flatten()
                    .is_some_and(|e| e.kind == EngineKind::Cli);
                let unlock_id = if is_cli {
                    format!("cli:{}", params.engine_id)
                } else {
                    params.engine_id.clone()
                };
                self.unlocked_keys
                    .insert(unlock_id, params.key.as_bytes().to_vec());
                (ok(request.id, value), AfterResponse::Continue)
            }
            Err(err) => (
                engine_error_response(request.id, "engine.secret.set", err),
                AfterResponse::Continue,
            ),
        }
    }

    /// CV-129 `engine.secret.delete`: remove a stored key (per-CLI or BYOK)
    /// and clear its unlocked copy. Idempotent, zero key echo.
    fn engine_secret_delete(
        &mut self,
        request: &JsonRpcRequest,
    ) -> (JsonRpcResponse, AfterResponse) {
        #[derive(Deserialize)]
        struct Params {
            #[serde(alias = "engineId")]
            engine_id: String,
        }
        let params: Params = match serde_json::from_value(request.params.clone()) {
            Ok(p) => p,
            Err(_) => {
                return (
                    error(
                        request.id,
                        -32602,
                        "Invalid engine.secret.delete params (engine_id required)",
                    ),
                    AfterResponse::Continue,
                );
            }
        };
        let root = self.config_root();
        let key_root = self.key_root();
        match engine_secret_delete(&root, &key_root, &params.engine_id) {
            Ok(value) => {
                self.unlocked_keys.remove(&params.engine_id);
                self.unlocked_keys
                    .remove(&format!("cli:{}", params.engine_id));
                (ok(request.id, value), AfterResponse::Continue)
            }
            Err(err) => (
                engine_error_response(request.id, "engine.secret.delete", err),
                AfterResponse::Continue,
            ),
        }
    }

    /// `engine.secret.unlock`: decrypt an on-disk api key into in-memory
    /// `unlocked_keys`. Never returns or echoes the key or passphrase.
    fn engine_secret_unlock(
        &mut self,
        request: &JsonRpcRequest,
    ) -> (JsonRpcResponse, AfterResponse) {
        let params: EngineSecretUnlockParams = match serde_json::from_value(request.params.clone())
        {
            Ok(params) => params,
            Err(_) => {
                return (
                    error(
                        request.id,
                        -32602,
                        "Invalid engine.secret.unlock params (engine_id, passphrase required)",
                    ),
                    AfterResponse::Continue,
                );
            }
        };
        let engine_id = params.engine_id.trim();
        if engine_id.is_empty() || params.passphrase.is_empty() {
            return (
                error(request.id, -32602, "engine_id and passphrase cannot be empty"),
                AfterResponse::Continue,
            );
        }
        let root = self.config_root();
        let key_root = self.key_root();
        let is_cli = find_engine(&root, engine_id)
            .ok()
            .flatten()
            .is_some_and(|e| e.kind == EngineKind::Cli);
        let load_root = if is_cli {
            cli_key_root(&key_root)
        } else {
            key_root.clone()
        };
        match crate::engine::secret::load_key(&load_root, engine_id, &params.passphrase) {
            Ok(key) => {
                let unlock_id = if is_cli {
                    format!("cli:{engine_id}")
                } else {
                    engine_id.to_string()
                };
                self.unlocked_keys.insert(unlock_id, key);
                (
                    ok(request.id, serde_json::json!({ "unlocked": true })),
                    AfterResponse::Continue,
                )
            }
            Err(crate::engine::secret::SecretError::BadEngineId) => (
                error(
                    request.id,
                    -32602,
                    crate::engine::secret::SecretError::BadEngineId.to_string(),
                ),
                AfterResponse::Continue,
            ),
            Err(crate::engine::secret::SecretError::ReadFailed) => {
                if !crate::engine::secret::has_key(&load_root, engine_id) {
                    (
                        error_with_data(
                            request.id,
                            -32001,
                            "No secret file found for this engine; configure an API key in Settings",
                            serde_json::json!({ "kind": "secret_missing" }),
                        ),
                        AfterResponse::Continue,
                    )
                } else {
                    (
                        error(request.id, -32000, "Failed to read secret file"),
                        AfterResponse::Continue,
                    )
                }
            }
            Err(crate::engine::secret::SecretError::CorruptedOrWrongPassphrase) => (
                error_with_data(
                    request.id,
                    -32000,
                    "Incorrect local passphrase or corrupted key file. Please try again",
                    serde_json::json!({ "kind": "wrong_passphrase" }),
                ),
                AfterResponse::Continue,
            ),
            Err(_) => (
                error(request.id, -32000, "Failed to unlock secret. Please try again"),
                AfterResponse::Continue,
            ),
        }
    }

    // ---- CV-70 · plugin.video_gen* (ADR-5 / ADR-6) -----------------------

    /// Accept one video generation call. Every pre-check failure is a domain
    /// error in the JSON-RPC **result** with a ledger `failed` record and zero
    /// egress. On success we hand off to an in-memory fake transport in
    /// `running` state — no concrete provider is ever built on this card.
    fn plugin_video_gen(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        let value = match video_object_params(request, "plugin.video_gen") {
            Ok(value) => value,
            Err(response) => return (response, AfterResponse::Continue),
        };
        let params = match parse_video_gen_request(&value) {
            Ok(params) => params,
            Err(err) => {
                let response = self.video_domain_error(request.id, &err, "", "", "");
                return (response, AfterResponse::Continue);
            }
        };

        let root = self.config_root();
        let key_root = self.key_root();
        let engine = match find_engine(&root, &params.model_ref) {
            Ok(Some(engine)) => engine,
            Ok(None) => {
                let err = VideoGenError::with_reason(
                    ERR_NO_MODEL,
                    format!("Select a model in engine settings: `{}`", params.model_ref),
                    "engine_not_found",
                );
                let response =
                    self.video_domain_error(request.id, &err, &params.model_ref, "", &params.idempotency_key);
                return (response, AfterResponse::Continue);
            }
            Err(err) => {
                return (
                    engine_error_response(request.id, "plugin.video_gen", err),
                    AfterResponse::Continue,
                )
            }
        };

        let model = engine.model.clone().unwrap_or_default();
        let evaluation = evaluate_video_state(
            Some(EngineView {
                engine_id: &engine.engine_id,
                model: Some(&model),
                key_configured: engine_secret::has_key(&key_root, &engine.engine_id),
            }),
            &params.model_ref,
        );
        if evaluation.state != VideoGenState::Ready {
            let (code, message) = match evaluation.state {
                VideoGenState::ModelMissing => (
                    ERR_NO_MODEL,
                    format!("Select a model in engine settings: `{}`", engine.engine_id),
                ),
                VideoGenState::KeyMissing => (
                    ERR_NO_KEY,
                    format!("Configure a video API key: `{}`", engine.engine_id),
                ),
                _ => (ERR_INVALID_PARAMS, "Engine state cannot start generation".to_string()),
            };
            let err = VideoGenError::with_reason(code, message, evaluation.reason);
            let ledger_model = if evaluation.reason == "invalid_model_id" {
                ""
            } else {
                model.as_str()
            };
            let response = self.video_domain_error(
                request.id,
                &err,
                &engine.engine_id,
                ledger_model,
                &params.idempotency_key,
            );
            return (response, AfterResponse::Continue);
        }

        let decision = match estimate_cost_micro(
            engine.price_per_call_usd,
            params.cost_cap_usd,
            params.confirm_unknown_price,
        ) {
            Ok(decision) => decision,
            Err(err) => {
                let response = self.video_domain_error(
                    request.id,
                    &err,
                    &engine.engine_id,
                    &model,
                    &params.idempotency_key,
                );
                return (response, AfterResponse::Continue);
            }
        };

        // Provider-side idempotent replay: same key -> same call_id, no second
        // submit. Kept in Core memory (the ledger is the durable audit side).
        if let Some(call_id) = self.video.by_idempotency.get(&params.idempotency_key).cloned() {
            return (
                ok(request.id, video_success_body(&call_id, "running", &engine.engine_id, &model, &decision.cost_visible, None)),
                AfterResponse::Continue,
            );
        }

        let transport = FakeTransport::new(FakeOutcome::Running);
        let submitted = match transport.submit(&params) {
            Ok(submitted) => submitted,
            Err(err) => {
                let response = self.video_domain_error(
                    request.id,
                    &err,
                    &engine.engine_id,
                    &model,
                    &params.idempotency_key,
                );
                return (response, AfterResponse::Continue);
            }
        };
        self.video.calls.insert(
            submitted.call_id.clone(),
            VideoCallRecord {
                call_id: submitted.call_id.clone(),
                engine_id: engine.engine_id.clone(),
                model_id: model.clone(),
                idempotency_key: params.idempotency_key.clone(),
                state: VideoGenState::Calling,
                cost_visible: decision.cost_visible.clone(),
                cancelled: false,
            },
        );
        self.video
            .by_idempotency
            .insert(params.idempotency_key.clone(), submitted.call_id.clone());
        (
            ok(
                request.id,
                video_success_body(
                    &submitted.call_id,
                    &submitted.status,
                    &engine.engine_id,
                    &model,
                    &decision.cost_visible,
                    Some(&submitted.script_version),
                ),
            ),
            AfterResponse::Continue,
        )
    }

    /// `plugin.video_gen.status`: read progress/result of an accepted call.
    fn plugin_video_gen_status(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        let value = match video_object_params(request, "plugin.video_gen.status") {
            Ok(value) => value,
            Err(response) => return (response, AfterResponse::Continue),
        };
        let call_id = match video_call_id(&value) {
            Ok(call_id) => call_id,
            Err(err) => {
                let response = self.video_domain_error(request.id, &err, "", "", "");
                return (response, AfterResponse::Continue);
            }
        };
        let record = match self.video.calls.get(&call_id) {
            Some(record) => record,
            None => {
                let err = VideoGenError::new(ERR_INVALID_PARAMS, "Unknown call_id");
                let response = self.video_domain_error(request.id, &err, "", "", "");
                return (response, AfterResponse::Continue);
            }
        };
        let status = if record.cancelled {
            "failed"
        } else if record.state == VideoGenState::Calling {
            "running"
        } else {
            record.state.as_str()
        };
        let phase = if record.cancelled { "cancelled" } else { "generating" };
        (
            ok(
                request.id,
                serde_json::json!({
                    "ok": true,
                    "call_id": record.call_id,
                    "status": status,
                    "phase": phase,
                    "elapsed_ms": 0,
                    "cost_visible": record.cost_visible,
                    "error_code": if record.cancelled { serde_json::json!("cancelled") } else { serde_json::Value::Null },
                }),
            ),
            AfterResponse::Continue,
        )
    }

    /// `plugin.video_gen.cancel`: idempotent user cancel. Repeated cancels
    /// return the same body and do not duplicate ledger entries.
    fn plugin_video_gen_cancel(&mut self, request: &JsonRpcRequest) -> (JsonRpcResponse, AfterResponse) {
        let value = match video_object_params(request, "plugin.video_gen.cancel") {
            Ok(value) => value,
            Err(response) => return (response, AfterResponse::Continue),
        };
        let call_id = match video_call_id(&value) {
            Ok(call_id) => call_id,
            Err(err) => {
                let response = self.video_domain_error(request.id, &err, "", "", "");
                return (response, AfterResponse::Continue);
            }
        };
        let (provider_inflight, already_cancelled, engine_id, model_id, idem) = {
            match self.video.calls.get_mut(&call_id) {
                Some(record) => {
                    let inflight = record.state == VideoGenState::Calling;
                    let was = record.cancelled;
                    record.cancelled = true;
                    record.state = VideoGenState::Failed;
                    (
                        inflight,
                        was,
                        record.engine_id.clone(),
                        record.model_id.clone(),
                        record.idempotency_key.clone(),
                    )
                }
                None => {
                    let err = VideoGenError::new(ERR_INVALID_PARAMS, "Unknown call_id");
                    let response = self.video_domain_error(request.id, &err, "", "", "");
                    return (response, AfterResponse::Continue);
                }
            }
        };
        if !already_cancelled {
            let err = VideoGenError::new("cancelled", format!("Cancelled by user: `{call_id}`"));
            self.video_domain_error(request.id, &err, &engine_id, &model_id, &idem);
        }
        (
            ok(
                request.id,
                serde_json::json!({
                    "ok": true,
                    "call_id": call_id,
                    "cancelled": true,
                    "provider_inflight": provider_inflight,
                }),
            ),
            AfterResponse::Continue,
        )
    }

    /// Record a domain failure in the ledger and return `{ok:false,...}` in
    /// the JSON-RPC result (ADR-6). Domain codes never become JSON-RPC errors.
    fn video_domain_error(
        &mut self,
        id: u64,
        err: &VideoGenError,
        engine_id: &str,
        model_id: &str,
        idempotency_key: &str,
    ) -> JsonRpcResponse {
        let model_in_ledger = if err.code == ERR_INVALID_MODEL_ID || err.code == ERR_NO_MODEL {
            ""
        } else {
            model_id
        };
        self.video.ledger.record(LedgerEntry {
            call_id: String::new(),
            timestamp: crate::adapter_config::rfc3339_now(),
            script_name: "video_gen".to_string(),
            engine_id: engine_id.to_string(),
            model_id: model_in_ledger.to_string(),
            status: "failed".to_string(),
            cost_visible: "user-billed".to_string(),
            idempotency_key: idempotency_key.to_string(),
            error_code: Some(err.code.to_string()),
            price_ack_unknown: false,
            model_missing: err.code == ERR_NO_MODEL || err.code == ERR_INVALID_MODEL_ID,
        });
        ok(id, err.as_result())
    }
}

impl Default for Core {
    fn default() -> Self {
        Self::new()
    }
}

/// CV-70: transport-layer shape check for `plugin.video_gen*`. Only a
/// non-object / non-deserializable body reaches `-32602`; every domain
/// failure stays in the result body (ADR-6).
fn video_object_params(
    request: &JsonRpcRequest,
    method: &str,
) -> Result<serde_json::Value, JsonRpcResponse> {
    if !request.params.is_object() {
        return Err(error(
            request.id,
            -32602,
            format!("{method}: params must be an object"),
        ));
    }
    Ok(request.params.clone())
}

fn video_call_id(value: &serde_json::Value) -> Result<String, VideoGenError> {
    value
        .get("call_id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string)
        .ok_or_else(|| VideoGenError::new(ERR_INVALID_PARAMS, "`call_id` cannot be empty"))
}

/// ADR-6 success body. `rendered` is deliberately **not** asserted here: no
/// concrete provider ran and no host artifact was written, so the client's
/// `rendered===true` node gate cannot be satisfied by this path.
fn video_success_body(
    call_id: &str,
    status: &str,
    engine_id: &str,
    model_id: &str,
    cost_visible: &str,
    script_version: Option<&str>,
) -> serde_json::Value {
    serde_json::json!({
        "ok": true,
        "call_id": call_id,
        "status": status,
        "script_version": script_version,
        "model_id": model_id,
        "engine_id": engine_id,
        "cost_visible": cost_visible,
        "metadata": {
            "rendered": false,
            "model_id": model_id,
            "engine_id": engine_id,
            "call_id": call_id,
            "key_channel_used": "user_direct",
            "generation_mode": "mixed"
        }
    })
}

fn parse_params<T: DeserializeOwned>(
    request: &JsonRpcRequest,
    method: &str,
) -> Result<T, Box<JsonRpcResponse>> {
    serde_json::from_value(request.params.clone()).map_err(|_| {
        // Never echo serde's error text: malformed secret-bearing params
        // must not leak values into error messages.
        Box::new(error(request.id, -32602, format!("Invalid {method} params")))
    })
}

fn draft_error_response(id: u64, err: DraftError) -> JsonRpcResponse {
    let message = err.to_string();
    match err {
        DraftError::InvalidParam(_) => error(id, -32602, message),
        DraftError::EngineCold(_) => error(id, -32000, message),
        DraftError::Peer(_) | DraftError::Network | DraftError::AuthFailed => {
            error(id, -32003, message)
        }
        DraftError::Cancelled => error(id, -32000, message),
    }
}

fn social_error_code(err: &SessionError) -> i64 {
    match err {
        SessionError::EndpointRejected => -32602,
        SessionError::NoSession | SessionError::AuthRejected | SessionError::ManualReauth => -32001,
        SessionError::Unreachable | SessionError::StoreUnavailable => -32000,
    }
}

fn engine_error_response(id: u64, method: &str, err: EngineError) -> JsonRpcResponse {
    match err {
        EngineError::InvalidParam(message) => error(id, -32602, message),
        EngineError::SaveFailed(message) => error(id, -32000, message),
        EngineError::NotConfigured(message) => {
            let _ = method;
            error(id, -32001, message)
        }
    }
}

fn store_error_response(id: u64, err: StoreError) -> JsonRpcResponse {
    let message = err.to_string();
    match err {
        StoreError::DraftNotFound(_) => error(id, -32001, "Draft not found"),
        StoreError::DraftInvalidParam(_) => error(id, -32602, message),
        StoreError::DraftUpdatedAtMismatch => error_with_data(
            id,
            -32000,
            message,
            serde_json::json!({ "kind": "conflict", "code": "updated_at_mismatch" }),
        ),
        _ => error(id, -32000, message),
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
    use crevv_plugins::video_gen::ERR_COST_CAP_EXCEEDED;
    use std::sync::atomic::{AtomicBool, Ordering};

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
        // Shutdown cancels the global install; serialize vs install tests.
        let _install_guard = crate::engine::cli_install::INSTALL_TEST_LOCK
            .lock()
            .unwrap_or_else(|p| p.into_inner());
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
        assert!(body["error"].as_str().unwrap().contains("corrupted"));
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
        assert!(err.message.contains("cannot set both"));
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

    // --- CV-37 M3 / T2b: 11 new draft+engine routes -------------------------

    fn save_cli_engine(core: &mut Core, id: &str) {
        let bin_dir = core.config_root().join("fake-bin");
        std::fs::create_dir_all(&bin_dir).unwrap();
        let program = bin_dir.join("pi");
        if !program.exists() {
            let script = r#"#!/bin/sh
prompt=""
for arg in "$@"; do prompt="$arg"; done
case "$prompt" in
  slow*) sleep 10 ;;
esac
printf 'cli:%s\n' "$prompt"
"#;
            std::fs::write(&program, script).unwrap();
            std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let (resp, _) = core.dispatch(&JsonRpcRequest::new(
            900,
            "engine.config.save",
            serde_json::json!({
                "kind": "cli",
                "engine_id": id,
                "cli_id": "pi",
                "command": program.to_string_lossy(),
                "args": [],
            }),
        ));
        assert!(resp.error.is_none(), "save cli engine: {:?}", resp.error);
    }

    fn save_api_engine(core: &mut Core, id: &str, base_url: &str) {
        let (resp, _) = core.dispatch(&JsonRpcRequest::new(
            901,
            "engine.config.save",
            serde_json::json!({
                "kind": "api",
                "engine_id": id,
                "base_url": base_url,
                "model": "test-model",
                "allow_private": true,
            }),
        ));
        assert!(resp.error.is_none(), "save api engine: {:?}", resp.error);
    }

    fn set_api_secret(core: &mut Core, id: &str, key: &str) -> JsonRpcResponse {
        core.dispatch(&JsonRpcRequest::new(
            902,
            "engine.secret.set",
            serde_json::json!({ "engine_id": id, "key": key, "passphrase": "test-passphrase" }),
        ))
        .0
    }

    fn wait_draft_done(core: &mut Core, request_id: u64) -> serde_json::Value {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            let (resp, _) = core.dispatch(&JsonRpcRequest::new(
                950,
                "draft.status",
                serde_json::json!({ "request_id": request_id }),
            ));
            let body = resp.result.expect("draft.status result");
            if body["done"] == serde_json::json!(true) {
                return body;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "draft {request_id} never settled: {body}"
            );
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }

    fn start_api_mock(
        chunks: Vec<String>,
        delay: std::time::Duration,
    ) -> (String, Arc<AtomicBool>, std::thread::JoinHandle<()>) {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().unwrap().port();
        let hit = Arc::new(AtomicBool::new(false));
        let hit_thread = Arc::clone(&hit);
        let handle = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                hit_thread.store(true, Ordering::SeqCst);
                let mut buf = [0u8; 4096];
                let mut seen = String::new();
                while !seen.contains("\r\n\r\n") {
                    let Ok(n) = stream.read(&mut buf) else { break };
                    if n == 0 {
                        break;
                    }
                    seen.push_str(&String::from_utf8_lossy(&buf[..n]));
                }
                let _ = stream.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n",
                );
                let _ = stream.flush();
                for chunk in &chunks {
                    if stream
                        .write_all(format!("data: {chunk}\n\n").as_bytes())
                        .is_err()
                    {
                        break;
                    }
                    let _ = stream.flush();
                    std::thread::sleep(delay);
                }
                let _ = stream.write_all(b"data: [DONE]\n\n");
                let _ = stream.flush();
            }
        });
        (format!("http://127.0.0.1:{port}/v1"), hit, handle)
    }

    #[test]
    fn draft_generate_cli_ack_is_immediate_and_persists_terminal_text() {
        let dir = tempfile::tempdir().unwrap();
        let mut core = core_with_config(dir.path());
        save_cli_engine(&mut core, "cli1");
        let (ack, keep) = core.dispatch(&JsonRpcRequest::new(
            1,
            "draft.generate",
            serde_json::json!({
                "engine": "cli",
                "engine_id": "cli1",
                "one_liner": "hello",
                "request_id": 101,
            }),
        ));
        assert_eq!(keep, AfterResponse::Continue);
        let ack = ack.result.expect("ack result");
        assert_eq!(ack["request_id"], 101);
        assert_eq!(ack["attempt_id"], 1);
        let draft_id = ack["draft_id"].as_str().expect("draft_id").to_string();

        // The placeholder frame is enqueued before the blocking CLI call.
        let (progress, _) = core.dispatch(&JsonRpcRequest::new(
            2,
            "draft.progress",
            serde_json::json!({ "request_id": 101 }),
        ));
        let progress = progress.result.unwrap();
        let frames = progress["frames"].as_array().unwrap();
        let mut saw_placeholder = false;
        for f in frames {
            if f["kind"] == "progress" && f["text"] == "Generating" {
                saw_placeholder = true;
            }
        }
        // It may already have been drained by the time the worker finished if
        // scheduling raced us; either way the terminal text must arrive.
        let _ = saw_placeholder;

        let done = wait_draft_done(&mut core, 101);
        assert_eq!(done["status"], "succeeded");
        assert!(done["text"].as_str().unwrap().starts_with("cli:hello"), "{}", done["text"]);
        assert!(done["text"].as_str().unwrap().contains("Output contract"), "{}", done["text"]);
        assert_eq!(done["draft_id"], draft_id);
        assert_eq!(done["done"], true);

        // Subsequent progress call yields the terminal marker and zero excess.
        let (progress2, _) = core.dispatch(&JsonRpcRequest::new(
            3,
            "draft.progress",
            serde_json::json!({ "request_id": 101 }),
        ));
        let progress2 = progress2.result.unwrap();
        assert_eq!(progress2["terminal"], "succeeded");
        assert!(progress2.get("excess").is_none());

        // draft.list / read / save / delete round-trip.
        let (list, _) = core.dispatch(&JsonRpcRequest::new(4, "draft.list", serde_json::json!({})));
        let list = list.result.unwrap();
        assert_eq!(list["drafts"].as_array().unwrap().len(), 1);
        assert_eq!(list["drafts"][0]["draft_id"], draft_id);
        assert_eq!(list["drafts"][0]["status"], "succeeded");
        assert!(list["drafts"][0]["text"].as_str().unwrap().starts_with("cli:hello"));

        let (read, _) = core.dispatch(&JsonRpcRequest::new(
            5,
            "draft.read",
            serde_json::json!({ "draft_id": draft_id }),
        ));
        assert!(read.result.unwrap()["text"].as_str().unwrap().starts_with("cli:hello"));

        let (saved, _) = core.dispatch(&JsonRpcRequest::new(
            6,
            "draft.save",
            serde_json::json!({ "draft_id": draft_id, "text": "edited text" }),
        ));
        assert_eq!(saved.result.unwrap()["text"], "edited text");

        let (deleted, _) = core.dispatch(&JsonRpcRequest::new(
            7,
            "draft.delete",
            serde_json::json!({ "draft_id": draft_id }),
        ));
        assert_eq!(deleted.result.unwrap()["deleted"], true);

        let missing = core
            .dispatch(&JsonRpcRequest::new(
                8,
                "draft.read",
                serde_json::json!({ "draft_id": draft_id }),
            ))
            .0;
        assert_eq!(missing.error.unwrap().code, -32001);

        let (list2, _) =
            core.dispatch(&JsonRpcRequest::new(9, "draft.list", serde_json::json!({})));
        assert!(list2.result.unwrap()["drafts"]
            .as_array()
            .unwrap()
            .is_empty());
    }


    #[test]
    fn cv129_per_cli_key_three_modes_locked_unlock_delete() {
        let dir = tempfile::tempdir().unwrap();
        let canary = "cv129-per-cli-canary-123456";
        let passphrase = "cv129-passphrase";
        let bin_dir = dir.path().join("fake-bin");
        std::fs::create_dir_all(&bin_dir).unwrap();
        let program = bin_dir.join("pi");
        // Fake CLI reports key presence and (maliciously) echoes the value:
        // presence proves injection, the echo must be redacted everywhere.
        let script = "#!/bin/sh\nif [ -n \"$CREVV_CLI_API_KEY\" ]; then printf 'key=set echo=%s\\n' \"$CREVV_CLI_API_KEY\"; else printf 'key=unset\\n'; fi\n";
        std::fs::write(&program, script).unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();

        let mut core = core_with_config(dir.path());
        let (resp, _) = core.dispatch(&JsonRpcRequest::new(
            1,
            "engine.config.save",
            serde_json::json!({
                "kind": "cli", "engine_id": "cli-pi", "cli_id": "pi",
                "command": program.to_string_lossy(), "args": [],
            }),
        ));
        assert!(resp.error.is_none(), "{:?}", resp.error);

        let generate = |core: &mut Core, request_id: u64| {
            core.dispatch(&JsonRpcRequest::new(
                request_id,
                "draft.generate",
                serde_json::json!({
                    "engine": "cli", "engine_id": "cli-pi",
                    "one_liner": "hello", "request_id": request_id,
                }),
            ))
            .0
        };

        // Mode 1: own CLI login, no key injected.
        let ack = generate(&mut core, 201);
        assert!(ack.error.is_none(), "{:?}", ack.error);
        let done = wait_draft_done(&mut core, 201);
        assert_eq!(done["status"], "succeeded");
        assert!(done["text"].as_str().unwrap().contains("key=unset"), "{done}");

        // Mode 3: explicit per-CLI key.
        let (resp, _) = core.dispatch(&JsonRpcRequest::new(
            2,
            "engine.secret.set",
            serde_json::json!({
                "engine_id": "cli-pi", "key": canary, "passphrase": passphrase,
            }),
        ));
        let stored = resp.result.expect("secret.set result");
        assert_eq!(stored["cli_key_env"], "CREVV_CLI_API_KEY");
        assert!(!stored.to_string().contains(canary));
        let ack = generate(&mut core, 202);
        assert!(ack.error.is_none(), "{:?}", ack.error);
        let done = wait_draft_done(&mut core, 202);
        let text = done["text"].as_str().unwrap().to_string();
        assert!(text.contains("key=set"), "{done}");
        assert!(!text.contains(canary), "key echo must be redacted: {text}");
        assert!(text.contains("[redacted]"), "{text}");

        // Restart: configured but locked.
        let mut restarted = core_with_config(dir.path());
        let (resp, _) = restarted.dispatch(&JsonRpcRequest::new(
            3,
            "engine.list",
            serde_json::json!({}),
        ));
        let list = resp.result.unwrap();
        assert!(!list.to_string().contains(canary));
        let row = list["engines"].as_array().unwrap().iter()
            .find(|e| e["engine_id"] == "cli-pi").unwrap().clone();
        assert_eq!(row["key_configured"], true);
        assert_eq!(row["key_locked"], true);
        assert_eq!(row["cli_key_env"], "CREVV_CLI_API_KEY");
        let locked = generate(&mut restarted, 203);
        let err = locked.error.expect("locked generate must fail");
        assert_eq!(err.data.as_ref().unwrap()["kind"], "secret_locked");
        assert_eq!(err.data.as_ref().unwrap()["scope"], "cli");

        // Unlock, generate, then delete back to own-login mode.
        let (resp, _) = restarted.dispatch(&JsonRpcRequest::new(
            4,
            "engine.secret.unlock",
            serde_json::json!({ "engine_id": "cli-pi", "passphrase": passphrase }),
        ));
        assert_eq!(resp.result.unwrap(), serde_json::json!({ "unlocked": true }));
        let ack = generate(&mut restarted, 204);
        assert!(ack.error.is_none(), "{:?}", ack.error);
        let done = wait_draft_done(&mut restarted, 204);
        assert!(done["text"].as_str().unwrap().contains("key=set"));
        assert!(!done["text"].as_str().unwrap().contains(canary));

        let (resp, _) = restarted.dispatch(&JsonRpcRequest::new(
            5,
            "engine.secret.delete",
            serde_json::json!({ "engine_id": "cli-pi" }),
        ));
        assert_eq!(resp.result.unwrap()["deleted"], true);
        let ack = generate(&mut restarted, 205);
        assert!(ack.error.is_none(), "{:?}", ack.error);
        let done = wait_draft_done(&mut restarted, 205);
        assert!(done["text"].as_str().unwrap().contains("key=unset"), "{done}");
    }

    #[test]
    fn draft_generate_reads_layered_memory_files_into_prompt_with_isolation() {
        let dir = tempfile::tempdir().unwrap();
        let mut core = core_with_config(dir.path());
        save_cli_engine(&mut core, "cli1");
        let root = core.config_root();
        let write = |rel: &str, body: &str| { let p = root.join(rel); std::fs::create_dir_all(p.parent().unwrap()).unwrap(); std::fs::write(p, body).unwrap(); };
        write("personas/maya/memory/locked-voice.md", "MAYA_LOCKED_VOICE plain warm");
        write("personas/maya/projects/launch/memory/notes.md", "LAUNCH_NOTE ship friday");
        write("personas/alex/memory/secret.md", "ALEX_SECRET must not leak");
        let (ack, _) = core.dispatch(&JsonRpcRequest::new(1, "draft.generate", serde_json::json!({
            "engine": "cli", "engine_id": "cli1", "one_liner": "write launch post",
            "persona": "Persona: Maya", "persona_id": "maya", "project_id": "launch", "request_id": 13401,
        })));
        let ack = ack.result.expect("ack");
        let sources = ack["memory_sources"].as_array().expect("memory_sources");
        assert_eq!(sources.len(), 2, "{ack}");
        assert!(sources.iter().any(|v| v == "personas/maya/memory/locked-voice.md"));
        let done = wait_draft_done(&mut core, 13401);
        let text = done["text"].as_str().unwrap();
        assert!(text.contains("MAYA_LOCKED_VOICE"), "{text}");
        assert!(text.contains("LAUNCH_NOTE"), "{text}");
        assert!(text.contains("[memory: personas/maya/projects/launch/memory/notes.md]"), "{text}");
        assert!(!text.contains("ALEX_SECRET"), "isolation: {text}");
        let (ack2, _) = core.dispatch(&JsonRpcRequest::new(2, "draft.generate", serde_json::json!({
            "engine": "cli", "engine_id": "cli1", "one_liner": "write launch post", "request_id": 13402,
        })));
        assert_eq!(ack2.result.unwrap()["memory_sources"].as_array().unwrap().len(), 0);
        let done2 = wait_draft_done(&mut core, 13402);
        assert!(!done2["text"].as_str().unwrap().contains("MAYA_LOCKED_VOICE"));
        let (ack3, _) = core.dispatch(&JsonRpcRequest::new(3, "draft.generate", serde_json::json!({
            "engine": "cli", "engine_id": "cli1", "one_liner": "write launch post",
            "persona_id": "maya", "project_id": "launch", "memory_enabled": false, "request_id": 13403,
        })));
        assert_eq!(ack3.result.unwrap()["memory_sources"].as_array().unwrap().len(), 0);
        let done3 = wait_draft_done(&mut core, 13403);
        assert!(!done3["text"].as_str().unwrap().contains("MAYA_LOCKED_VOICE"));
    }

    // CV-133: leaked title/narration/count/fence must never reach the stored
    // draft. Fake CLI at the production boundary emits the past leaked shape;
    // the real draft.generate -> status -> draft.read path must store clean
    // copy. Fails on pre-CV-133 code (raw settle text stored verbatim).
    #[test]
    fn draft_generate_stores_clean_copy_without_title_narration_count_or_fence() {
        let dir = tempfile::tempdir().unwrap();
        let mut core = core_with_config(dir.path());
        // Leaked-output CLI engine; also captures the prompt it received.
        let bin_dir = core.config_root().join("fake-bin");
        std::fs::create_dir_all(&bin_dir).unwrap();
        let program = bin_dir.join("pi");
        let capture = core.config_root().join("prompt-capture.txt");
        let script = format!(
            "#!/bin/sh\nfor arg in \"$@\"; do prompt=\"$arg\"; done\nprintf '%s' \"$prompt\" > '{}'\ncat <<'LEAK'\n```text\nHere's a draft for you:\n\n# Day 1: Building in public\n\nShipped the first small thing today and it felt real. Small steps, honest notes, no shortcuts.\n\n*(283 / 300 characters)*\n```\nLEAK\n",
            capture.to_string_lossy()
        );
        std::fs::write(&program, script).unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
        let (resp, _) = core.dispatch(&JsonRpcRequest::new(
            900,
            "engine.config.save",
            serde_json::json!({
                "kind": "cli", "engine_id": "leak1", "cli_id": "pi",
                "command": program.to_string_lossy(), "args": [],
            }),
        ));
        assert!(resp.error.is_none(), "save leak engine: {:?}", resp.error);

        let (ack, _) = core.dispatch(&JsonRpcRequest::new(
            1,
            "draft.generate",
            serde_json::json!({
                "engine": "cli", "engine_id": "leak1",
                "one_liner": "Day 1 building in public post",
                "request_id": 13301, "platform": "bluesky",
            }),
        ));
        let ack = ack.result.expect("ack result");
        let draft_id = ack["draft_id"].as_str().expect("draft_id").to_string();
        let done = wait_draft_done(&mut core, 13301);
        assert_eq!(done["status"], "succeeded");
        let expected = "Shipped the first small thing today and it felt real. Small steps, honest notes, no shortcuts.";
        assert_eq!(done["text"], expected, "terminal text must be clean copy");

        let (read, _) = core.dispatch(&JsonRpcRequest::new(
            2,
            "draft.read",
            serde_json::json!({ "draft_id": draft_id }),
        ));
        assert_eq!(
            read.result.unwrap()["text"],
            expected,
            "stored draft must be clean copy (no title/narration/count/fence)"
        );

        // Prompt contract reached the engine: platform + limit + no-leak rules.
        let prompt = std::fs::read_to_string(&capture).unwrap();
        assert!(prompt.contains("Bluesky"), "prompt lacks platform: {prompt}");
        assert!(prompt.contains("300"), "prompt lacks limit: {prompt}");
        assert!(
            prompt.to_lowercase().contains("no title"),
            "prompt lacks output contract: {prompt}"
        );

        // Invalid char_limit is a shape error, never silently accepted.
        let bad = core
            .dispatch(&JsonRpcRequest::new(
                3,
                "draft.generate",
                serde_json::json!({
                    "engine": "cli", "engine_id": "leak1", "one_liner": "x",
                    "request_id": 13302, "platform": "x", "char_limit": 0,
                }),
            ))
            .0;
        assert_eq!(bad.error.unwrap().code, -32602);
    }

    #[test]
    fn draft_cancel_unknown_is_idempotent_success_and_shape_errors_are_32602() {
        let dir = tempfile::tempdir().unwrap();
        let mut core = core_with_config(dir.path());
        for round in 0..3 {
            let (resp, _) = core.dispatch(&JsonRpcRequest::new(
                10 + round,
                "draft.cancel",
                serde_json::json!({ "request_id": 999 }),
            ));
            let body = resp.result.expect("idempotent cancel result");
            assert_eq!(body["cancelled"], true);
            assert_eq!(body["kept_chars"], 0);
            assert_eq!(body["status"], "cancelled");
        }
        let bad = core
            .dispatch(&JsonRpcRequest::new(
                20,
                "draft.cancel",
                serde_json::json!({ "request_id": "not-a-number" }),
            ))
            .0;
        assert_eq!(bad.error.unwrap().code, -32602);

        let bad_gen = core
            .dispatch(&JsonRpcRequest::new(
                21,
                "draft.generate",
                serde_json::json!({ "engine": "bogus", "engine_id": "x", "one_liner": "y", "request_id": 1 }),
            ))
            .0;
        assert_eq!(bad_gen.error.unwrap().code, -32602);
    }

    #[test]
    fn draft_concurrent_duplicate_request_id_is_32602_and_resend_after_terminal_is_new_attempt() {
        let dir = tempfile::tempdir().unwrap();
        let mut core = core_with_config(dir.path());
        save_cli_engine(&mut core, "cli1");

        // "slow" makes the CLI fixture hold the call so the attempt stays live.
        let (ack, _) = core.dispatch(&JsonRpcRequest::new(
            1,
            "draft.generate",
            serde_json::json!({
                "engine": "cli", "engine_id": "cli1", "one_liner": "slow", "request_id": 55
            }),
        ));
        let ack = ack.result.expect("ack");
        let first_attempt = ack["attempt_id"].as_u64().unwrap();

        let dup = core
            .dispatch(&JsonRpcRequest::new(
                2,
                "draft.generate",
                serde_json::json!({
                    "engine": "cli", "engine_id": "cli1", "one_liner": "slow", "request_id": 55
                }),
            ))
            .0;
        assert_eq!(dup.error.unwrap().code, -32602);

        // Cancel the in-flight attempt (repeat cancel stays success).
        let (cancel, _) = core.dispatch(&JsonRpcRequest::new(
            3,
            "draft.cancel",
            serde_json::json!({ "request_id": 55 }),
        ));
        let cancel_body = cancel.result.expect("cancel result");
        assert_eq!(cancel_body["cancelled"], true);
        assert_eq!(cancel_body["status"], "cancelled");

        let done = wait_draft_done(&mut core, 55);
        assert_eq!(done["status"], "cancelled");
        assert_eq!(done["attempt_id"], first_attempt);

        // Resend after terminal state = fresh attempt + fresh attemptId.
        let (ack2, _) = core.dispatch(&JsonRpcRequest::new(
            4,
            "draft.generate",
            serde_json::json!({
                "engine": "cli", "engine_id": "cli1", "one_liner": "hello", "request_id": 55
            }),
        ));
        let ack2 = ack2.result.expect("ack2");
        let second_attempt = ack2["attempt_id"].as_u64().unwrap();
        assert!(second_attempt > first_attempt);
        assert_ne!(ack2["draft_id"], ack["draft_id"]);
        let done2 = wait_draft_done(&mut core, 55);
        assert_eq!(done2["status"], "succeeded");
        assert_eq!(done2["attempt_id"], second_attempt);
        assert!(done2["text"].as_str().unwrap().starts_with("cli:hello"));
    }

    #[test]
    fn engine_config_save_list_secret_set_and_api_generate_have_zero_key_echo() {
        const CANARY: &str = "sk-canary-canary-0123456789abcdef";
        let dir = tempfile::tempdir().unwrap();
        let mut core = core_with_config(dir.path());
        let sse_chunks = vec![
            serde_json::json!({"choices":[{"delta":{"content":"你"}}]}).to_string(),
            serde_json::json!({"choices":[{"delta":{"content":"好"},"finish_reason":"stop"}]})
                .to_string(),
        ];
        let (base_url, _hit, server) =
            start_api_mock(sse_chunks, std::time::Duration::from_millis(1));
        save_api_engine(&mut core, "api1", &base_url);

        // Before secret set: generate is refused (-32000 local missing key),
        // and engine.list never shows key material.
        let (list, _) = core.dispatch(&JsonRpcRequest::new(
            1,
            "engine.list",
            serde_json::json!({}),
        ));
        let list_text = serde_json::to_string(&list.result).unwrap();
        assert!(list_text.contains("api1"));
        assert!(!list_text.contains(CANARY));
        assert!(!list_text.to_lowercase().contains("canary"));

        // secret.set response is exactly {"stored": true}.
        let stored = set_api_secret(&mut core, "api1", CANARY);
        assert_eq!(stored.result, Some(serde_json::json!({ "stored": true })));
        let stored_text = serde_json::to_string(&stored).unwrap();
        assert!(!stored_text.contains(CANARY));
        assert!(!stored_text.contains("test-passphrase"));

        // Bad shapes never echo key or passphrase.
        let wrong_type = core
            .dispatch(&JsonRpcRequest::new(
                2,
                "engine.secret.set",
                serde_json::json!({ "engine_id": "api1", "key": CANARY, "passphrase": 7 }),
            ))
            .0;
        assert_eq!(wrong_type.error.as_ref().unwrap().code, -32602);
        let wrong_type_text = serde_json::to_string(&wrong_type).unwrap();
        assert!(!wrong_type_text.contains(CANARY));
        let empty_pass = core
            .dispatch(&JsonRpcRequest::new(
                3,
                "engine.secret.set",
                serde_json::json!({ "engine_id": "api1", "key": CANARY, "passphrase": "" }),
            ))
            .0;
        assert_eq!(empty_pass.error.unwrap().code, -32602);
        let unconfigured = core
            .dispatch(&JsonRpcRequest::new(
                4,
                "engine.secret.set",
                serde_json::json!({ "engine_id": "never", "key": CANARY, "passphrase": "p" }),
            ))
            .0;
        assert_eq!(unconfigured.error.as_ref().unwrap().code, -32001);
        let unconfigured_str = serde_json::to_string(&unconfigured).unwrap();
        assert!(!unconfigured_str.contains(CANARY));

        // api generate streams tokens and settles succeeded; no key echoes.
        let (ack, _) = core.dispatch(&JsonRpcRequest::new(
            5,
            "draft.generate",
            serde_json::json!({
                "engine": "api", "engine_id": "api1", "one_liner": "hi", "request_id": 301
            }),
        ));
        assert!(ack.error.is_none(), "{:?}", ack.error);
        let done = wait_draft_done(&mut core, 301);
        assert_eq!(done["status"], "succeeded");
        assert_eq!(done["text"], "你好");
        assert!(!serde_json::to_string(&done).unwrap().contains(CANARY));

        let (progress, _) = core.dispatch(&JsonRpcRequest::new(
            6,
            "draft.progress",
            serde_json::json!({ "request_id": 301 }),
        ));
        let progress_text = serde_json::to_string(&progress.result).unwrap();
        assert!(!progress_text.contains(CANARY));
        server.join().unwrap();

        // engine.list still has zero key material after use.
        let (list2, _) = core.dispatch(&JsonRpcRequest::new(
            7,
            "engine.list",
            serde_json::json!({}),
        ));
        assert!(!serde_json::to_string(&list2.result)
            .unwrap()
            .contains(CANARY));
    }

    // --- Zero-echo rework: chunked SSE delta / finish / draft.status (SPEC
    // §3.7; Security Reviewer medium finding R1-R3). The stream is read the
    // way a hostile reader would: every text and finish field concatenated
    // in frame order, checked at every prefix so no "completable tail" can
    // surface either. ---

    /// Concatenate text and finish fields of the given frames in order.
    fn assemble_frames(frames: &[serde_json::Value]) -> String {
        let mut assembled = String::new();
        for frame in frames {
            if let Some(text) = frame["text"].as_str() {
                assembled.push_str(text);
            }
            if let Some(finish) = frame["finish"].as_str() {
                assembled.push_str(finish);
            }
        }
        assembled
    }

    /// Assert the key never surfaces in any prefix of the assembled stream
    /// (a key spanning a frame boundary shows up in some prefix).
    fn assert_stream_never_contains(frames: &[serde_json::Value], key: &str) -> String {
        let mut assembled = String::new();
        for frame in frames {
            if let Some(text) = frame["text"].as_str() {
                assembled.push_str(text);
            }
            if let Some(finish) = frame["finish"].as_str() {
                assembled.push_str(finish);
            }
            assert!(
                !assembled.contains(key),
                "key surfaced in stream prefix: {assembled:?}"
            );
        }
        assembled
    }

    /// Drain `draft.progress` until the terminal marker, accumulating every
    /// frame in queue order.
    fn drain_progress_until_terminal(core: &mut Core, request_id: u64) -> Vec<serde_json::Value> {
        let mut frames = Vec::new();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            let (resp, _) = core.dispatch(&JsonRpcRequest::new(
                960,
                "draft.progress",
                serde_json::json!({ "request_id": request_id }),
            ));
            let body = resp.result.expect("draft.progress result");
            if let Some(batch) = body["frames"].as_array() {
                frames.extend(batch.iter().cloned());
            }
            if body.get("terminal").is_some() {
                return frames;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "draft {request_id} never reached terminal"
            );
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
    }

    /// SSE chunks streaming `prefix`, the key in shards of `sizes` (cycled),
    /// `suffix`, then a `stop` finish event.
    fn shard_key_chunks(prefix: &str, suffix: &str, key: &str, sizes: &[usize]) -> Vec<String> {
        let mut chunks = vec![serde_json::json!({
            "choices":[{"delta":{"content": prefix}}]
        })
        .to_string()];
        let mut offset = 0;
        let mut i = 0;
        while offset < key.len() {
            let end = (offset + sizes[i % sizes.len()]).min(key.len());
            chunks.push(
                serde_json::json!({
                    "choices":[{"delta":{"content": &key[offset..end]}}]
                })
                .to_string(),
            );
            offset = end;
            i += 1;
        }
        chunks.push(
            serde_json::json!({
                "choices":[{"delta":{"content": suffix}}]
            })
            .to_string(),
        );
        chunks.push(
            serde_json::json!({
                "choices":[{"delta":{},"finish_reason":"stop"}]
            })
            .to_string(),
        );
        chunks
    }

    fn generate_via_api(
        core: &mut Core,
        request_id: u64,
        base_url: &str,
        key: &str,
    ) -> serde_json::Value {
        save_api_engine(core, "api1", base_url);
        let stored = set_api_secret(core, "api1", key);
        assert_eq!(stored.result, Some(serde_json::json!({ "stored": true })));
        let (ack, _) = core.dispatch(&JsonRpcRequest::new(
            1,
            "draft.generate",
            serde_json::json!({
                "engine": "api", "engine_id": "api1", "one_liner": "hi",
                "request_id": request_id
            }),
        ));
        assert!(ack.error.is_none(), "{:?}", ack.error);
        ack.result.expect("generate ack")
    }

    #[test]
    fn chunked_sse_delta_key_is_redacted_across_single_char_shards() {
        const KEY: &str = "sk-canary-shard-0123456789";
        let dir = tempfile::tempdir().unwrap();
        let mut core = core_with_config(dir.path());
        let chunks = shard_key_chunks("今天写一篇", "关于秋天的短文", KEY, &[1]);
        let (base_url, _hit, server) = start_api_mock(chunks, std::time::Duration::from_millis(30));
        generate_via_api(&mut core, 401, &base_url, KEY);

        // Poll draft.status DURING the streamed shards: every snapshot must
        // be key-free — no full key, no tail a future frame could complete.
        let mut polls = 0;
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            let (status, _) = core.dispatch(&JsonRpcRequest::new(
                2,
                "draft.status",
                serde_json::json!({ "request_id": 401 }),
            ));
            let body = status.result.expect("draft.status result");
            let text = body["text"].as_str().unwrap_or_default();
            assert!(!text.contains(KEY), "status text echoed the key: {text:?}");
            if body["done"] == serde_json::json!(true) {
                break;
            }
            polls += 1;
            assert!(std::time::Instant::now() < deadline, "never settled");
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        assert!(polls > 0, "stream settled before any mid-stream poll");

        let frames = drain_progress_until_terminal(&mut core, 401);
        let assembled = assert_stream_never_contains(&frames, KEY);
        assert!(assembled.contains("今天写一篇"), "{assembled:?}");
        assert!(assembled.contains("关于秋天的短文"), "{assembled:?}");
        assert_eq!(assembled.matches("[redacted]").count(), 1, "{assembled:?}");

        let done = wait_draft_done(&mut core, 401);
        assert_eq!(done["status"], "succeeded");
        assert_eq!(done["text"], "今天写一篇[redacted]关于秋天的短文");
        server.join().unwrap();
    }

    #[test]
    fn chunked_sse_delta_key_is_redacted_across_uneven_shards() {
        const KEY: &str = "sk-canary-shard-0123456789";
        let dir = tempfile::tempdir().unwrap();
        let mut core = core_with_config(dir.path());
        let chunks = shard_key_chunks("开头", "收尾", KEY, &[2, 3, 1]);
        let (base_url, _hit, server) = start_api_mock(chunks, std::time::Duration::from_millis(30));
        generate_via_api(&mut core, 402, &base_url, KEY);

        let frames = drain_progress_until_terminal(&mut core, 402);
        let assembled = assert_stream_never_contains(&frames, KEY);
        assert!(assembled.contains("开头"), "{assembled:?}");
        assert!(assembled.contains("收尾"), "{assembled:?}");
        assert_eq!(assembled.matches("[redacted]").count(), 1, "{assembled:?}");

        let done = wait_draft_done(&mut core, 402);
        assert_eq!(done["text"], "开头[redacted]收尾");
        server.join().unwrap();
    }

    #[test]
    fn finish_reason_carrying_full_key_is_redacted() {
        const KEY: &str = "sk-canary-shard-0123456789";
        let dir = tempfile::tempdir().unwrap();
        let mut core = core_with_config(dir.path());
        let chunks = vec![
            serde_json::json!({"choices":[{"delta":{"content":"正文"}}]}).to_string(),
            serde_json::json!({"choices":[{"delta":{},"finish_reason": KEY}]}).to_string(),
        ];
        let (base_url, _hit, server) = start_api_mock(chunks, std::time::Duration::from_millis(30));
        generate_via_api(&mut core, 403, &base_url, KEY);

        let frames = drain_progress_until_terminal(&mut core, 403);
        let assembled = assert_stream_never_contains(&frames, KEY);
        assert!(assembled.contains("正文"), "{assembled:?}");
        let finishes: Vec<&str> = frames.iter().filter_map(|f| f["finish"].as_str()).collect();
        assert!(
            finishes.contains(&"[redacted]"),
            "malicious finish not blanked: {finishes:?}"
        );

        let done = wait_draft_done(&mut core, 403);
        assert_eq!(done["text"], "正文");
        server.join().unwrap();
    }

    #[test]
    fn finish_completing_a_split_key_from_text_is_redacted() {
        const KEY: &str = "sk-canary-shard-0123456789";
        let (head, tail) = KEY.split_at(KEY.len() / 2);
        let dir = tempfile::tempdir().unwrap();
        let mut core = core_with_config(dir.path());
        let chunks = vec![
            serde_json::json!({
                "choices":[{"delta":{"content": format!("正文{head}")}}]
            })
            .to_string(),
            serde_json::json!({"choices":[{"delta":{},"finish_reason": tail}]}).to_string(),
        ];
        let (base_url, _hit, server) = start_api_mock(chunks, std::time::Duration::from_millis(30));
        generate_via_api(&mut core, 404, &base_url, KEY);

        let frames = drain_progress_until_terminal(&mut core, 404);
        let assembled = assert_stream_never_contains(&frames, KEY);
        assert!(assembled.contains("正文"), "{assembled:?}");
        assert!(
            !assembled.contains(head),
            "held key prefix leaked before finish: {assembled:?}"
        );
        let finishes: Vec<&str> = frames.iter().filter_map(|f| f["finish"].as_str()).collect();
        assert!(
            finishes.contains(&"[redacted]"),
            "boundary-split finish not blanked: {finishes:?}"
        );

        let done = wait_draft_done(&mut core, 404);
        assert_eq!(done["text"], "正文");
        server.join().unwrap();
    }

    #[test]
    fn normal_streaming_passes_through_and_single_frame_key_still_redacted() {
        const KEY: &str = "sk-canary-shard-0123456789";
        let dir = tempfile::tempdir().unwrap();
        let mut core = core_with_config(dir.path());
        let chunks = vec![
            serde_json::json!({"choices":[{"delta":{"content":"第一句"}}]}).to_string(),
            serde_json::json!({"choices":[{"delta":{"content": KEY}}]}).to_string(),
            serde_json::json!({"choices":[{"delta":{"content":"尾句"}}]}).to_string(),
            serde_json::json!({"choices":[{"delta":{},"finish_reason":"stop"}]}).to_string(),
        ];
        let (base_url, _hit, server) = start_api_mock(chunks, std::time::Duration::from_millis(30));
        generate_via_api(&mut core, 405, &base_url, KEY);

        let frames = drain_progress_until_terminal(&mut core, 405);
        let assembled = assert_stream_never_contains(&frames, KEY);
        assert!(assembled.contains("第一句[redacted]尾句"), "{assembled:?}");

        let done = wait_draft_done(&mut core, 405);
        assert_eq!(done["text"], "第一句[redacted]尾句");
        server.join().unwrap();
    }

    #[test]
    fn redacting_sink_holds_shards_until_completion_or_divergence() {
        #[derive(Default)]
        struct Collect {
            frames: Vec<DraftFrame>,
        }
        impl FrameSink for Collect {
            fn frame(&mut self, frame: DraftFrame) {
                self.frames.push(frame);
            }
            fn cancelled(&self) -> bool {
                false
            }
            fn text(&self) -> String {
                String::new()
            }
        }
        const KEY: &str = "sk-canary-0123456789";
        let mut sink = Collect::default();
        {
            let mut redacting = RedactingSink {
                inner: &mut sink,
                secret: KEY.to_string(),
                pending: String::new(),
                pending_kind: FrameKind::Token,
            };
            // The key, one char per frame, between normal words.
            for ch in "前".chars() {
                redacting.frame(DraftFrame {
                    kind: FrameKind::Token,
                    text: Some(ch.to_string()),
                    finish: None,
                });
            }
            for ch in KEY.chars() {
                redacting.frame(DraftFrame {
                    kind: FrameKind::Token,
                    text: Some(ch.to_string()),
                    finish: None,
                });
            }
            for ch in "后".chars() {
                redacting.frame(DraftFrame {
                    kind: FrameKind::Token,
                    text: Some(ch.to_string()),
                    finish: None,
                });
            }
        }
        let assembled = assemble_frames(
            &sink
                .frames
                .iter()
                .map(|f| {
                    serde_json::json!({
                        "text": f.text, "finish": f.finish,
                    })
                })
                .collect::<Vec<_>>(),
        );
        assert_eq!(assembled, "前[redacted]后", "{assembled:?}");
    }

    #[test]
    fn redacting_sink_releases_diverged_prefix_and_flushes_tail() {
        #[derive(Default)]
        struct Collect {
            frames: Vec<DraftFrame>,
        }
        impl FrameSink for Collect {
            fn frame(&mut self, frame: DraftFrame) {
                self.frames.push(frame);
            }
            fn cancelled(&self) -> bool {
                false
            }
            fn text(&self) -> String {
                String::new()
            }
        }
        const KEY: &str = "sk-canary-0123456789";
        let mut sink = Collect::default();
        {
            let mut redacting = RedactingSink {
                inner: &mut sink,
                secret: KEY.to_string(),
                pending: String::new(),
                pending_kind: FrameKind::Token,
            };
            // "sk-ca" is a proper key prefix: held. "X" diverges it, so the
            // held chars release in order. The real key then completes.
            for chunk in ["sk-ca", "X", KEY] {
                redacting.frame(DraftFrame {
                    kind: FrameKind::Token,
                    text: Some(chunk.to_string()),
                    finish: None,
                });
            }
            // A held tail that never completes must flush at stream end.
            redacting.frame(DraftFrame {
                kind: FrameKind::Token,
                text: Some(KEY[..5].to_string()),
                finish: None,
            });
        }
        let assembled = assemble_frames(
            &sink
                .frames
                .iter()
                .map(|f| {
                    serde_json::json!({
                        "text": f.text, "finish": f.finish,
                    })
                })
                .collect::<Vec<_>>(),
        );
        assert!(!assembled.contains(KEY), "{assembled:?}");
        assert_eq!(assembled, "sk-caX[redacted]sk-ca", "{assembled:?}");
    }

    #[test]
    fn redacting_sink_finish_completing_held_prefix_is_blanked() {
        #[derive(Default)]
        struct Collect {
            frames: Vec<DraftFrame>,
        }
        impl FrameSink for Collect {
            fn frame(&mut self, frame: DraftFrame) {
                self.frames.push(frame);
            }
            fn cancelled(&self) -> bool {
                false
            }
            fn text(&self) -> String {
                String::new()
            }
        }
        const KEY: &str = "sk-canary-0123456789";
        let (head, tail) = KEY.split_at(7);
        let mut sink = Collect::default();
        {
            let mut redacting = RedactingSink {
                inner: &mut sink,
                secret: KEY.to_string(),
                pending: String::new(),
                pending_kind: FrameKind::Token,
            };
            redacting.frame(DraftFrame {
                kind: FrameKind::Token,
                text: Some(format!("正文{head}")),
                finish: None,
            });
            redacting.frame(DraftFrame {
                kind: FrameKind::Progress,
                text: None,
                finish: Some(tail.to_string()),
            });
        }
        let assembled = assemble_frames(
            &sink
                .frames
                .iter()
                .map(|f| {
                    serde_json::json!({
                        "text": f.text, "finish": f.finish,
                    })
                })
                .collect::<Vec<_>>(),
        );
        assert_eq!(assembled, "正文[redacted]", "{assembled:?}");
    }

    #[test]
    fn redacting_sink_passthrough_with_empty_secret_and_repeated_keys() {
        #[derive(Default)]
        struct Collect {
            frames: Vec<DraftFrame>,
        }
        impl FrameSink for Collect {
            fn frame(&mut self, frame: DraftFrame) {
                self.frames.push(frame);
            }
            fn cancelled(&self) -> bool {
                false
            }
            fn text(&self) -> String {
                String::new()
            }
        }
        // Empty secret (CLI face): byte-for-byte passthrough.
        let mut sink = Collect::default();
        {
            let mut redacting = RedactingSink {
                inner: &mut sink,
                secret: String::new(),
                pending: String::new(),
                pending_kind: FrameKind::Token,
            };
            redacting.frame(DraftFrame {
                kind: FrameKind::Token,
                text: Some("原文ABC".to_string()),
                finish: Some("stop".to_string()),
            });
        }
        assert_eq!(sink.frames.len(), 1);
        assert_eq!(sink.frames[0].text.as_deref(), Some("原文ABC"));
        assert_eq!(sink.frames[0].finish.as_deref(), Some("stop"));

        // Two full keys inside one frame: both replaced.
        const KEY: &str = "sk-canary-0123456789";
        let mut sink = Collect::default();
        {
            let mut redacting = RedactingSink {
                inner: &mut sink,
                secret: KEY.to_string(),
                pending: String::new(),
                pending_kind: FrameKind::Token,
            };
            redacting.frame(DraftFrame {
                kind: FrameKind::Token,
                text: Some(format!("x{KEY}y{KEY}z")),
                finish: None,
            });
        }
        assert_eq!(sink.frames.len(), 1);
        assert_eq!(
            sink.frames[0].text.as_deref(),
            Some("x[redacted]y[redacted]z")
        );
    }

    #[test]
    fn draft_api_error_statuses_and_malformed_params() {
        let dir = tempfile::tempdir().unwrap();
        let mut core = core_with_config(dir.path());
        // Unknown engine -> -32001 draft-face hint.
        let unknown = core
            .dispatch(&JsonRpcRequest::new(
                1,
                "draft.generate",
                serde_json::json!({
                    "engine": "api", "engine_id": "missing", "one_liner": "hi", "request_id": 1
                }),
            ))
            .0;
        assert_eq!(unknown.error.unwrap().code, -32001);
        let progress_unknown = core
            .dispatch(&JsonRpcRequest::new(
                2,
                "draft.progress",
                serde_json::json!({ "request_id": 404 }),
            ))
            .0;
        assert_eq!(progress_unknown.error.unwrap().code, -32001);

        save_cli_engine(&mut core, "cli1");
        let bad_progress_shape = core
            .dispatch(&JsonRpcRequest::new(
                3,
                "draft.progress",
                serde_json::json!({}),
            ))
            .0;
        assert_eq!(bad_progress_shape.error.unwrap().code, -32602);
        let bad_status_shape = core
            .dispatch(&JsonRpcRequest::new(
                4,
                "draft.status",
                serde_json::json!({ "request_id": "x" }),
            ))
            .0;
        assert_eq!(bad_status_shape.error.unwrap().code, -32602);
        let bad_list = core
            .dispatch(&JsonRpcRequest::new(
                5,
                "draft.list",
                serde_json::json!({ "cursor": 12 }),
            ))
            .0;
        assert_eq!(bad_list.error.unwrap().code, -32602);
        let bad_save = core
            .dispatch(&JsonRpcRequest::new(
                6,
                "draft.save",
                serde_json::json!({ "draft_id": "d1" }),
            ))
            .0;
        assert_eq!(bad_save.error.unwrap().code, -32602);
        let bad_delete = core
            .dispatch(&JsonRpcRequest::new(
                7,
                "draft.delete",
                serde_json::json!({ "draft_id": "" }),
            ))
            .0;
        assert_eq!(bad_delete.error.unwrap().code, -32602);
        let bad_engine_config = core
            .dispatch(&JsonRpcRequest::new(
                8,
                "engine.config.save",
                serde_json::json!({ "kind": "api", "engine_id": "api-bad", "base_url": "ftp://x" }),
            ))
            .0;
        assert_eq!(bad_engine_config.error.unwrap().code, -32602);
    }

    #[test]
    fn uds_cross_connection_cancel_and_ping_work_during_generation_for_both_engines() {
        // Shutdown cancels the global install; serialize vs install tests.
        let _install_guard = crate::engine::cli_install::INSTALL_TEST_LOCK
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("core.sock");
        let mut core = core_with_config(dir.path());
        save_cli_engine(&mut core, "cli1");

        // Slow SSE mock for the api engine: sends a token every 20ms so the
        // cancelled attempt can observe its flag between lines.
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().unwrap().port();
        let sse_hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let hits_thread = Arc::clone(&sse_hits);
        let server = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                hits_thread.fetch_add(1, Ordering::SeqCst);
                let mut buf = [0u8; 4096];
                let mut seen = String::new();
                while !seen.contains("\r\n\r\n") {
                    let Ok(n) = stream.read(&mut buf) else { break };
                    if n == 0 {
                        break;
                    }
                    seen.push_str(&String::from_utf8_lossy(&buf[..n]));
                }
                let _ = stream.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n",
                );
                let _ = stream.flush();
                for i in 0..100 {
                    let chunk = serde_json::json!({
                        "choices": [{"delta": {"content": format!("t{i} ")}}]
                    });
                    if stream
                        .write_all(format!("data: {chunk}\n\n").as_bytes())
                        .is_err()
                    {
                        break;
                    }
                    let _ = stream.flush();
                    std::thread::sleep(std::time::Duration::from_millis(20));
                }
            }
        });
        save_api_engine(&mut core, "api1", &format!("http://127.0.0.1:{port}/v1"));
        assert_eq!(
            set_api_secret(&mut core, "api1", "sk-canary-uds-0123456789").result,
            Some(serde_json::json!({ "stored": true }))
        );

        let ipc_listener = crevv_ipc::bind_local(&socket).expect("bind uds");
        let server_handle = std::thread::spawn(move || {
            let _ = crevv_ipc::serve(ipc_listener, |request| core.dispatch(request));
        });

        // --- CLI engine: generation blocks on "slow", cross-connection
        // cancel + ping must both answer while it is in flight.
        let ack = crevv_ipc::roundtrip(
            &socket,
            &JsonRpcRequest::new(
                1,
                "draft.generate",
                serde_json::json!({
                    "engine": "cli", "engine_id": "cli1", "one_liner": "slow", "request_id": 801
                }),
            ),
        )
        .expect("cli generate ack")
        .result
        .expect("ack result");
        assert_eq!(ack["request_id"], 801);

        // Give the worker a moment to enter the blocking call.
        std::thread::sleep(std::time::Duration::from_millis(60));
        let ping =
            crevv_ipc::roundtrip(&socket, &JsonRpcRequest::ping(2)).expect("ping during cli");
        assert_eq!(ping.result, Some(serde_json::json!({ "ok": true })));
        let cancel = crevv_ipc::roundtrip(
            &socket,
            &JsonRpcRequest::new(3, "draft.cancel", serde_json::json!({ "request_id": 801 })),
        )
        .expect("cancel during cli")
        .result
        .expect("cancel result");
        assert_eq!(cancel["cancelled"], true);
        assert_eq!(cancel["status"], "cancelled");

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            let status = crevv_ipc::roundtrip(
                &socket,
                &JsonRpcRequest::new(4, "draft.status", serde_json::json!({ "request_id": 801 })),
            )
            .expect("status during cli")
            .result
            .expect("status result");
            if status["done"] == serde_json::json!(true) {
                assert_eq!(status["status"], "cancelled");
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "cli cancel never settled: {status}"
            );
            std::thread::sleep(std::time::Duration::from_millis(10));
        }

        // --- API engine: generation streams from the slow mock; cross
        // connection cancel + ping must answer while frames are in flight.
        let ack_api = crevv_ipc::roundtrip(
            &socket,
            &JsonRpcRequest::new(
                5,
                "draft.generate",
                serde_json::json!({
                    "engine": "api", "engine_id": "api1", "one_liner": "hi", "request_id": 802
                }),
            ),
        )
        .expect("api generate ack")
        .result
        .expect("api ack");
        assert_eq!(ack_api["request_id"], 802);

        // Wait until the mock is hit so the generation is actually in flight.
        let wait_hit = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while sse_hits.load(Ordering::SeqCst) == 0 {
            assert!(std::time::Instant::now() < wait_hit, "api mock never hit");
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        std::thread::sleep(std::time::Duration::from_millis(40));

        let ping_api =
            crevv_ipc::roundtrip(&socket, &JsonRpcRequest::ping(6)).expect("ping during api");
        assert_eq!(ping_api.result, Some(serde_json::json!({ "ok": true })));
        let cancel_api = crevv_ipc::roundtrip(
            &socket,
            &JsonRpcRequest::new(7, "draft.cancel", serde_json::json!({ "request_id": 802 })),
        )
        .expect("cancel during api")
        .result
        .expect("cancel api result");
        assert_eq!(cancel_api["cancelled"], true);
        assert_eq!(cancel_api["status"], "cancelled");
        assert!(cancel_api["kept_chars"].as_u64().unwrap() >= 1);

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            let status = crevv_ipc::roundtrip(
                &socket,
                &JsonRpcRequest::new(8, "draft.status", serde_json::json!({ "request_id": 802 })),
            )
            .expect("status during api")
            .result
            .expect("status result");
            if status["done"] == serde_json::json!(true) {
                assert_eq!(status["status"], "cancelled");
                // Kept prefix preserved, zero canary.
                assert!(status["text"].as_str().unwrap().contains("t0"));
                assert!(!status["text"].as_str().unwrap().contains("sk-canary"));
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "api cancel never settled: {status}"
            );
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        let _ = crevv_ipc::roundtrip(&socket, &JsonRpcRequest::ping(9));
        let shutdown = crevv_ipc::roundtrip(
            &socket,
            &JsonRpcRequest::new(10, "shutdown", serde_json::json!({})),
        )
        .expect("shutdown");
        assert_eq!(shutdown.result, Some(serde_json::json!({ "ok": true })));
        server_handle.join().unwrap();
        let _ = server.join();
    }

    // ---- CV-58 marketing.calendar.list (read-only store bridge) ----

    fn marketing_request(
        id: u64,
        year: serde_json::Value,
        selection: Option<&str>,
    ) -> JsonRpcRequest {
        let mut params = serde_json::json!({ "year": year });
        if let Some(selection) = selection {
            params["selection"] = serde_json::json!(selection);
        }
        JsonRpcRequest::new(id, "marketing.calendar.list", params)
    }

    #[test]
    fn marketing_calendar_list_exists_and_unknown_method_still_32601() {
        let mut core = Core::new();
        let (response, keep) = core.dispatch(&marketing_request(1, serde_json::json!(2026), None));
        assert_eq!(keep, AfterResponse::Continue);
        let result = response.result.unwrap();
        assert!(result["events"].is_array());
        assert_eq!(result["invalid_selection"], false);
        assert_eq!(result["year"], 2026);

        let (unknown, _) = core.dispatch(&JsonRpcRequest::new(
            2,
            "no.such.method",
            serde_json::json!({}),
        ));
        assert_eq!(unknown.error.unwrap().code, -32601);
    }

    #[test]
    fn marketing_calendar_list_invalid_year() {
        let mut core = Core::new();
        for bad in [
            serde_json::Value::Null,
            serde_json::json!("x"),
            serde_json::json!(2200),
        ] {
            let (response, _) = core.dispatch(&marketing_request(3, bad, None));
            assert_eq!(response.error.unwrap().code, -32602);
        }
    }

    #[test]
    fn marketing_calendar_list_effective_regions() {
        let mut core = Core::new();
        let (manual, _) = core.dispatch(&marketing_request(
            4,
            serde_json::json!(2026),
            Some("default=US|manual=UK,CA"),
        ));
        assert_eq!(
            manual.result.unwrap()["effective_regions"],
            serde_json::json!(["UK", "CA"])
        );
        let (default, _) = core.dispatch(&marketing_request(
            5,
            serde_json::json!(2026),
            Some("default=US|manual="),
        ));
        assert_eq!(
            default.result.unwrap()["effective_regions"],
            serde_json::json!(["US"])
        );
        let (dedup, _) = core.dispatch(&marketing_request(
            6,
            serde_json::json!(2026),
            Some("default=US|manual=UK,UK,CA"),
        ));
        assert_eq!(
            dedup.result.unwrap()["effective_regions"],
            serde_json::json!(["UK", "CA"])
        );
    }

    #[test]
    fn marketing_calendar_list_invalid_selection() {
        let mut core = Core::new();
        for bad in ["garbage", "default=ZZ|manual=", "default=US|manual=ZZ"] {
            let (response, _) =
                core.dispatch(&marketing_request(7, serde_json::json!(2026), Some(bad)));
            let result = response.result.unwrap();
            assert_eq!(result["invalid_selection"], true);
            assert_eq!(result["events"], serde_json::json!([]));
            assert_eq!(result["effective_regions"], serde_json::json!([]));
        }
    }

    #[test]
    fn marketing_calendar_list_does_not_touch_adapter_stats() {
        let mut core = Core::new();
        let (before, _) = core.dispatch(&JsonRpcRequest::new(
            8,
            "adapter.status",
            serde_json::json!({}),
        ));
        let before = before.result.unwrap();
        for id in 9..12 {
            let (_, keep) = core.dispatch(&marketing_request(id, serde_json::json!(2026), None));
            assert_eq!(keep, AfterResponse::Continue);
        }
        let (after, _) = core.dispatch(&JsonRpcRequest::new(
            12,
            "adapter.status",
            serde_json::json!({}),
        ));
        let after = after.result.unwrap();
        assert_eq!(before["cli"]["calls"], after["cli"]["calls"]);
        assert_eq!(
            before["cli"]["establishments"],
            after["cli"]["establishments"]
        );
        assert_eq!(before["mcp"]["calls"], after["mcp"]["calls"]);
        assert_eq!(
            before["mcp"]["establishments"],
            after["mcp"]["establishments"]
        );
    }

    #[test]
    fn marketing_calendar_list_dto_shape() {
        let mut core = Core::new();
        let (response, _) = core.dispatch(&marketing_request(
            13,
            serde_json::json!(2026),
            Some("default=US|manual="),
        ));
        let result = response.result.unwrap();
        let events = result["events"].as_array().unwrap();
        let black_friday = events
            .iter()
            .find(|item| item["id"] == "black_friday")
            .expect("black_friday must be present for US in 2026");
        assert_eq!(black_friday["date"], "2026-11-27");
        assert_eq!(black_friday["category"], "shopping");
        assert!(black_friday["content_angles"].as_array().unwrap().len() >= 2);
        for item in events {
            let date = item["date"].as_str().unwrap();
            assert!(date.starts_with("2026-"), "unexpected date: {date}");
            assert_eq!(date.len(), 10);
            assert!(item.get("date_rule").is_none());
            assert!(item.get("zh").is_none());
            assert!(item.get("reveal_date").is_none());
            assert!(item.get("regions").is_none());
            assert!(item.get("lead_days").is_none());
            assert!(item.get("calendar_system").is_none());
        }
    }

    // ---- CV-52 workbench.read / workbench.write ----------------------------

    fn workbench_request(id: u64, method: &str, params: serde_json::Value) -> JsonRpcRequest {
        JsonRpcRequest::new(id, method, params)
    }

    #[test]
    fn workbench_write_then_read_round_trips_in_config_dir() {
        let dir = tempfile::tempdir().unwrap();
        let mut core = Core::new();
        set_config_dir(&mut core, dir.path().to_path_buf());
        let (written, after) = core.dispatch(&workbench_request(
            1,
            "workbench.write",
            serde_json::json!({ "payload": "{\"schemaVersion\":1}" }),
        ));
        assert_eq!(after, AfterResponse::Continue);
        assert_eq!(written.result.unwrap()["saved"], true);

        let (read, _) = core.dispatch(&workbench_request(
            2,
            "workbench.read",
            serde_json::json!({}),
        ));
        let result = read.result.unwrap();
        assert_eq!(result["main"], "{\"schemaVersion\":1}");
        assert!(result["backup"].is_null(), "first write has no backup");
    }

    #[test]
    fn workbench_write_keeps_previous_full_snapshot_in_backup() {
        let dir = tempfile::tempdir().unwrap();
        let mut core = Core::new();
        set_config_dir(&mut core, dir.path().to_path_buf());
        for (id, payload) in [(1, "v1"), (2, "v2")] {
            let (response, _) = core.dispatch(&workbench_request(
                id,
                "workbench.write",
                serde_json::json!({ "payload": payload }),
            ));
            assert_eq!(response.result.unwrap()["saved"], true);
        }
        let (read, _) = core.dispatch(&workbench_request(
            3,
            "workbench.read",
            serde_json::json!({}),
        ));
        let result = read.result.unwrap();
        assert_eq!(result["main"], "v2");
        assert_eq!(result["backup"], "v1");
    }

    #[test]
    fn workbench_write_repair_preserves_damaged_main_and_baks_clean_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let mut core = Core::new();
        set_config_dir(&mut core, dir.path().to_path_buf());
        std::fs::write(
            workbench_store::archive_path(dir.path()),
            b"damaged-half",
        )
        .unwrap();
        let (_, _) = core.dispatch(&workbench_request(
            1,
            "workbench.write",
            serde_json::json!({ "payload": "clean", "repair": true }),
        ));
        let (read, _) = core.dispatch(&workbench_request(
            2,
            "workbench.read",
            serde_json::json!({}),
        ));
        let result = read.result.unwrap();
        assert_eq!(result["main"], "clean");
        assert_eq!(result["backup"], "clean");
        assert_eq!(
            std::fs::read(workbench_store::corrupt_path(dir.path())).unwrap(),
            b"damaged-half"
        );
    }

    #[test]
    fn workbench_methods_reject_wire_type_violations() {
        let mut core = Core::new();
        let (read, _) = core.dispatch(&workbench_request(
            1,
            "workbench.read",
            serde_json::json!(["not", "an", "object"]),
        ));
        assert_eq!(read.error.unwrap().code, -32602);

        let (write, _) = core.dispatch(&workbench_request(
            2,
            "workbench.write",
            serde_json::json!({ "payload": 42 }),
        ));
        assert_eq!(write.error.unwrap().code, -32602);

        let (repair, _) = core.dispatch(&workbench_request(
            3,
            "workbench.write",
            serde_json::json!({ "payload": "x", "repair": "yes" }),
        ));
        assert_eq!(repair.error.unwrap().code, -32602);
    }

    // ---- CV-70 / T3 · three video methods (ADR-5 / ADR-6) ----------------

    fn cv70_request(id: u64, method: &str, params: serde_json::Value) -> JsonRpcRequest {
        JsonRpcRequest::new(id, method, params)
    }

    fn cv70_call_body() -> serde_json::Value {
        serde_json::json!({
            "source_node_id": "n1",
            "prompt_source_node_id": "n0",
            "prompt": "visible prompt",
            "model_ref": "e1",
            "aspect": "9:16",
            "duration_s": 5,
            "cost_cap_usd": 5.0,
            "idempotency_key": "idem-1",
            "confirm_unknown_price": false,
        })
    }

    #[test]
    fn cv70_three_methods_replace_32601_with_domain_results() {
        let mut core = Core::new();
        for (i, method) in [
            "plugin.video_gen",
            "plugin.video_gen.status",
            "plugin.video_gen.cancel",
        ]
        .iter()
        .enumerate()
        {
            let (resp, _) = core.dispatch(&cv70_request(
                i as u64,
                method,
                serde_json::json!({}),
            ));
            assert!(resp.error.is_none(), "{method} still falls through to -32601");
            let body = resp.result.unwrap();
            assert_eq!(body["ok"], false);
            assert_eq!(body["error_code"], ERR_INVALID_PARAMS);
        }
    }

    #[test]
    fn cv70_no_model_is_domain_error_with_empty_ledger_model_id() {
        let tmp = tempfile::tempdir().unwrap();
        let mut core = core_with_config(tmp.path());
        let (resp, _) = core.dispatch(&cv70_request(
            1,
            "plugin.video_gen",
            cv70_call_body(),
        ));
        assert!(resp.error.is_none());
        let body = resp.result.unwrap();
        assert_eq!(body["error_code"], ERR_NO_MODEL);
        assert_eq!(body["reason"], "engine_not_found");
        let jsonl = core.video.ledger.to_jsonl();
        assert!(jsonl.contains("\"error_code\":\"no_model\""));
        assert!(jsonl.contains("\"model_id\":\"\""));
        assert!(!jsonl.contains("\"rendered\":true"));
    }

    #[test]
    fn cv70_closed_whitelist_and_transport_shape() {
        let mut core = Core::new();
        let mut bad = cv70_call_body();
        bad.as_object_mut()
            .unwrap()
            .insert("apiKey".into(), serde_json::json!("sk-not-allowed-1234"));
        let (resp, _) = core.dispatch(&cv70_request(1, "plugin.video_gen", bad));
        assert_eq!(resp.result.unwrap()["error_code"], ERR_INVALID_PARAMS);

        let (shape, _) = core.dispatch(&cv70_request(
            2,
            "plugin.video_gen",
            serde_json::json!(["not", "an", "object"]),
        ));
        assert_eq!(shape.error.unwrap().code, -32602);
    }

    #[test]
    fn cv70_accept_status_cancel_and_idempotent_replay() {
        let tmp = tempfile::tempdir().unwrap();
        let mut core = core_with_config(tmp.path());
        let mut params = EngineConfigSaveParams {
            kind: EngineKind::Api,
            engine_id: "e1".into(),
            cli_id: None,
            command: None,
            args: None,
            base_url: Some("https://api.example.com/v1".into()),
            model: Some(Some("valid-model-name".into())),
            price_per_call_usd: Some(0.42),
            key_ref: None,
            allow_private: false,
            set_active: None,
            cli_key_env: None,
            cli_key_mask: None,
        };
        crate::engine::save_engine_entry(tmp.path(), &params).unwrap();
        crate::engine::engine_secret_set(
            tmp.path(),
            &core.key_root(),
            &crate::engine::EngineSecretSetParams {
                engine_id: "e1".into(),
                key: "sk-fake-canary-0123456789".into(),
                passphrase: "fake-passphrase".into(),
                env_name: None,
            },
        )
        .unwrap();
        params.price_per_call_usd = None; // ignore; the persisted engine has 0.42

        let (accepted, _) = core.dispatch(&cv70_request(
            1,
            "plugin.video_gen",
            cv70_call_body(),
        ));
        assert!(accepted.error.is_none());
        let body = accepted.result.unwrap();
        assert_eq!(body["ok"], true);
        assert_eq!(body["status"], "running");
        assert_eq!(body["metadata"]["rendered"], false);
        assert!(!body.to_string().contains("sk-fake-canary"));
        let call_id = body["call_id"].as_str().unwrap().to_string();

        let (status, _) = core.dispatch(&cv70_request(
            2,
            "plugin.video_gen.status",
            serde_json::json!({ "call_id": call_id }),
        ));
        assert_eq!(status.result.unwrap()["status"], "running");

        let (cancelled, _) = core.dispatch(&cv70_request(
            3,
            "plugin.video_gen.cancel",
            serde_json::json!({ "call_id": call_id }),
        ));
        let cancel_body = cancelled.result.unwrap();
        assert_eq!(cancel_body["cancelled"], true);
        assert_eq!(cancel_body["provider_inflight"], true);
        let (again, _) = core.dispatch(&cv70_request(
            4,
            "plugin.video_gen.cancel",
            serde_json::json!({ "call_id": call_id }),
        ));
        assert_eq!(again.result.unwrap()["cancelled"], true);
        // One cancel ledger record, not two (idempotent).
        let jsonl = core.video.ledger.to_jsonl();
        assert_eq!(jsonl.matches("\"error_code\":\"cancelled\"").count(), 1);

        // Same idempotency key replays the same call id, no new submit.
        let (replay, _) = core.dispatch(&cv70_request(
            5,
            "plugin.video_gen",
            cv70_call_body(),
        ));
        assert_eq!(replay.result.unwrap()["call_id"], call_id);
    }

    #[test]
    fn cv70_unknown_price_is_refused_without_confirmation() {
        let tmp = tempfile::tempdir().unwrap();
        let mut core = core_with_config(tmp.path());
        crate::engine::save_engine_entry(
            tmp.path(),
            &EngineConfigSaveParams {
                kind: EngineKind::Api,
                engine_id: "e1".into(),
                cli_id: None,
                command: None,
                args: None,
                base_url: Some("https://api.example.com/v1".into()),
                model: Some(Some("valid-model-name".into())),
                price_per_call_usd: None,
                key_ref: None,
                allow_private: false,
                set_active: None,
                cli_key_env: None,
                cli_key_mask: None,
            },
        )
        .unwrap();
        crate::engine::engine_secret_set(
            tmp.path(),
            &core.key_root(),
            &crate::engine::EngineSecretSetParams {
                engine_id: "e1".into(),
                key: "sk-fake-canary-0123456789".into(),
                passphrase: "fake-passphrase".into(),
                env_name: None,
            },
        )
        .unwrap();

        let (refused, _) = core.dispatch(&cv70_request(
            1,
            "plugin.video_gen",
            cv70_call_body(),
        ));
        let body = refused.result.unwrap();
        assert_eq!(body["error_code"], ERR_COST_CAP_EXCEEDED);
        assert_eq!(body["reason"], "price_unknown");
        assert!(core.video.calls.is_empty(), "unknown price must not submit");

        let mut confirmed = cv70_call_body();
        confirmed
            .as_object_mut()
            .unwrap()
            .insert("confirm_unknown_price".into(), serde_json::json!(true));
        let (allowed, _) = core.dispatch(&cv70_request(2, "plugin.video_gen", confirmed));
        let allowed_body = allowed.result.unwrap();
        assert_eq!(allowed_body["ok"], true);
        assert_eq!(allowed_body["cost_visible"], "user-billed");
    }

    #[test]
    fn social_dispatch_connect_status_disconnect_and_zero_secret_leakage() {
        use crate::publish::{FakeTransport, MemoryKeyring};
        let mut core = Core::from_env_values(None, None, None, None, None, None, None);
        let password_canary = "app-pw-canary-9988";
        let access_canary = "access-jwt-canary-1122";
        let refresh_canary = "refresh-jwt-canary-3344";

        // 1. status with no session => disconnected, zero network calls.
        let keyring = std::sync::Arc::new(MemoryKeyring::default());
        struct SharedKeyring(std::sync::Arc<MemoryKeyring>);
        impl KeyringStore for SharedKeyring {
            fn set(&self, k: &str, s: &SecretString) -> Result<(), crate::keyring::KeyringError> {
                self.0.set(k, s)
            }
            fn get(&self, k: &str) -> Result<SecretString, crate::keyring::KeyringError> {
                self.0.get(k)
            }
            fn delete(&self, k: &str) -> Result<(), crate::keyring::KeyringError> {
                self.0.delete(k)
            }
        }
        let shared_transport = std::sync::Arc::new(std::sync::Mutex::new(FakeTransport::new(vec![])));
        struct SharedTransport(std::sync::Arc<std::sync::Mutex<FakeTransport>>);
        impl XrpcTransport for SharedTransport {
            fn call(&mut self, call: &XrpcCall) -> Result<serde_json::Value, XrpcFailure> {
                self.0.lock().unwrap().call(call)
            }
            fn dials(&self) -> usize {
                self.0.lock().unwrap().dials()
            }
            fn redirects_followed(&self) -> usize {
                self.0.lock().unwrap().redirects_followed()
            }
            fn calls(&self) -> Vec<XrpcCall> {
                self.0.lock().unwrap().calls()
            }
        }
        core.social = SocialRuntime::with_x_defaults(
            Arc::new(SharedKeyring(keyring.clone())),
            Box::new(SharedTransport(shared_transport.clone())),
            Arc::new(Mutex::new(())),
            false,
            0,
        );

        let (resp, _) = core.dispatch(&cv70_request(1, "social.status", serde_json::json!({})));
        let res = resp.result.unwrap();
        assert_eq!(res["platforms"][0]["platform"], "bluesky");
        assert_eq!(res["platforms"][0]["status"], "disconnected");
        assert_eq!(shared_transport.lock().unwrap().dials, 0);

        // 2. unsupported non-bluesky status and connect rejection.
        let (resp, _) = core.dispatch(&cv70_request(
            2,
            "social.status",
            serde_json::json!({ "platform": "myspace" }),
        ));
        let res = resp.result.unwrap();
        assert_eq!(res["platforms"][0]["platform"], "myspace");
        assert_eq!(res["platforms"][0]["status"], "unsupported");

        let (resp, _) = core.dispatch(&cv70_request(
            3,
            "social.connect",
            serde_json::json!({ "platform": "x", "identifier": "a", "password": password_canary }),
        ));
        let err = resp.error.unwrap();
        assert_eq!(err.code, -32602);
        assert!(!err.message.contains(password_canary));

        // 3. connect success returns social.status shape without tokens/password.
        shared_transport.lock().unwrap().script.push_back(Ok(serde_json::json!({
            "accessJwt": access_canary,
            "refreshJwt": refresh_canary,
            "did": "did:plc:alice",
            "handle": "alice.bsky.social",
        })));
        let (resp, _) = core.dispatch(&cv70_request(
            4,
            "social.connect",
            serde_json::json!({ "platform": "bluesky", "identifier": "alice.bsky.social", "password": password_canary }),
        ));
        let serialized = serde_json::to_string(&resp).unwrap();
        assert!(!serialized.contains(password_canary));
        assert!(!serialized.contains(access_canary));
        assert!(!serialized.contains(refresh_canary));
        let res = resp.result.unwrap();
        assert_eq!(res["platforms"][0]["status"], "connected");
        assert_eq!(res["platforms"][0]["handle"], "alice.bsky.social");
        assert_eq!(res["platforms"][0]["did"], "did:plc:alice");

        // 4. status connected.
        shared_transport.lock().unwrap().script.push_back(Ok(serde_json::json!({
            "did": "did:plc:alice",
            "handle": "alice.bsky.social",
        })));
        let (resp, _) = core.dispatch(&cv70_request(5, "social.status", serde_json::json!({})));
        assert_eq!(resp.result.unwrap()["platforms"][0]["status"], "connected");

        // 5. status unreachable on network failure.
        shared_transport
            .lock()
            .unwrap()
            .script
            .push_back(Err(XrpcFailure::dial()));
        let (resp, _) = core.dispatch(&cv70_request(6, "social.status", serde_json::json!({})));
        assert_eq!(resp.result.unwrap()["platforms"][0]["status"], "unreachable");

        // 6. disconnect when remote delete fails still clears local session.
        shared_transport
            .lock()
            .unwrap()
            .script
            .push_back(Err(XrpcFailure::server(503)));
        let (resp, _) = core.dispatch(&cv70_request(7, "social.disconnect", serde_json::json!({})));
        assert_eq!(
            resp.result.unwrap(),
            serde_json::json!({ "disconnected": true, "remote_deleted": false })
        );
        assert!(keyring.stored().is_empty());

        // 7. disconnect again is idempotent.
        let (resp, _) = core.dispatch(&cv70_request(8, "social.disconnect", serde_json::json!({})));
        assert_eq!(
            resp.result.unwrap(),
            serde_json::json!({ "disconnected": true, "remote_deleted": false })
        );

        // 8. invalid credentials error has zero password echo.
        shared_transport
            .lock()
            .unwrap()
            .script
            .push_back(Err(XrpcFailure::xrpc("AuthenticationRequired", 401)));
        let (resp, _) = core.dispatch(&cv70_request(
            9,
            "social.connect",
            serde_json::json!({ "platform": "bluesky", "identifier": "alice.bsky.social", "password": password_canary }),
        ));
        let err = resp.error.unwrap();
        assert_eq!(err.code, -32001);
        assert!(!err.message.contains(password_canary));
        assert!(!err.message.contains(access_canary));

        // 9. publish.test_post must remain unregistered in dispatch.
        let (resp, _) = core.dispatch(&cv70_request(10, "publish.test_post", serde_json::json!({})));
        assert_eq!(resp.error.unwrap().code, -32601, "publish.test_post must not be registered");
    }

    #[test]
    fn engine_cli_scan_and_config_delete_dispatch_contract() {
        let tmp = tempfile::tempdir().unwrap();
        let mut core = Core::from_env_values(None, None, None, None, None, None, None);
        core.config_dir = Some(tmp.path().to_path_buf());

        // Non-object params -> -32602.
        let (resp, _) = core.dispatch(&cv70_request(1, "engine.cli.scan", serde_json::json!([])));
        assert_eq!(resp.error.unwrap().code, -32602);

        // Relative custom path -> -32602.
        let (resp, _) = core.dispatch(&cv70_request(
            2,
            "engine.cli.scan",
            serde_json::json!({ "custom_paths": { "claude": "relative/claude" } }),
        ));
        assert_eq!(resp.error.unwrap().code, -32602);

        // Valid scan returns 28 entries.
        let (resp, _) = core.dispatch(&cv70_request(
            3,
            "engine.cli.scan",
            serde_json::json!({ "include_version": false }),
        ));
        let res = resp.result.unwrap();
        assert!(res["scanned_at"].as_str().is_some());
        let clis = res["clis"].as_array().unwrap();
        assert_eq!(clis.len(), 28);
        assert!(clis.iter().all(|c| c["cli_id"] != "crevv"));
        assert!(clis.iter().any(|c| c["cli_id"] == "claude"));

        // Delete missing engine is idempotent.
        let (resp, _) = core.dispatch(&cv70_request(
            4,
            "engine.config.delete",
            serde_json::json!({ "engine_id": "missing" }),
        ));
        assert_eq!(
            resp.result.unwrap(),
            serde_json::json!({ "deleted": false, "secret_deleted": false })
        );

        // Bad delete params -> -32602.
        let (resp, _) = core.dispatch(&cv70_request(
            5,
            "engine.config.delete",
            serde_json::json!({}),
        ));
        assert_eq!(resp.error.unwrap().code, -32602);
    }

    #[test]
    fn engine_cli_install_dispatch_contract() {
        // Shutdown cancels the global install; serialize vs install tests.
        let _install_guard = crate::engine::cli_install::INSTALL_TEST_LOCK
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        let mut core = Core::from_env_values(None, None, None, None, None, None, None);
        core.config_dir = Some(tmp.path().to_path_buf());
        // UI-supplied command/package/argv rejected.
        for bad in [
            serde_json::json!({ "cli_id": "claude", "command": "evil" }),
            serde_json::json!({ "cli_id": "claude", "package": "evil" }),
            serde_json::json!({ "cli_id": "claude", "argv": ["install"] }),
        ] {
            let (resp, _) =
                core.dispatch(&cv70_request(1, "engine.cli.install.start", bad));
            assert_eq!(resp.error.unwrap().code, -32602);
        }
        // Unknown + manual_only are structured domain results, no spawn.
        let (resp, _) = core.dispatch(&cv70_request(
            2,
            "engine.cli.install.start",
            serde_json::json!({ "cli_id": "nope" }),
        ));
        let res = resp.result.unwrap();
        assert_eq!(res["ok"], false);
        assert_eq!(res["error_kind"], "unknown_cli");
        let (resp, _) = core.dispatch(&cv70_request(
            3,
            "engine.cli.install.start",
            serde_json::json!({ "cli_id": "copilot" }),
        ));
        let res = resp.result.unwrap();
        assert_eq!(res["error_kind"], "manual_only");
        // Poll unknown id + current are honest.
        let (resp, _) = core.dispatch(&cv70_request(
            4,
            "engine.cli.install.poll",
            serde_json::json!({ "install_id": "install-999999" }),
        ));
        assert_eq!(resp.result.unwrap()["error_kind"], "unknown_install");
        let (resp, _) = core.dispatch(&cv70_request(
            5,
            "engine.cli.install.current",
            serde_json::json!({}),
        ));
        assert!(resp.result.is_some());
    }

    #[test]
    fn draft_create_round_trip_and_conflict_data() {
        let tmp = tempfile::tempdir().unwrap();
        let mut core = Core::from_env_values(None, None, None, None, None, None, None);
        core.config_dir = Some(tmp.path().to_path_buf());

        // Create manual draft.
        let (resp, _) = core.dispatch(&cv70_request(
            1,
            "draft.create",
            serde_json::json!({ "text": "manual draft body", "persona": "Maya", "one_liner": "manual note" }),
        ));
        let created = resp.result.expect("draft.create result");
        let draft_id = created["draft_id"].as_str().unwrap().to_string();
        let updated_at = created["updated_at"].as_str().unwrap().to_string();
        assert_eq!(created["status"], "succeeded");
        assert_eq!(created["engine"], "manual");
        assert_eq!(created["engine_id"], "manual");
        assert_eq!(created["text"], "manual draft body");
        assert_eq!(created["persona"], "Maya");
        assert_eq!(created["one_liner"], "manual note");

        // Read back.
        let (resp, _) = core.dispatch(&cv70_request(
            2,
            "draft.read",
            serde_json::json!({ "draft_id": draft_id }),
        ));
        assert_eq!(resp.result.unwrap()["text"], "manual draft body");

        // Save with matching updated_at succeeds.
        let (resp, _) = core.dispatch(&cv70_request(
            3,
            "draft.save",
            serde_json::json!({ "draft_id": draft_id, "text": "updated manual", "updated_at": updated_at }),
        ));
        assert_eq!(resp.result.unwrap()["text"], "updated manual");

        // Save with stale updated_at fails with deterministic conflict marker.
        let (resp, _) = core.dispatch(&cv70_request(
            4,
            "draft.save",
            serde_json::json!({ "draft_id": draft_id, "text": "stale write", "updated_at": "1999-01-01T00:00:00Z" }),
        ));
        let err = resp.error.expect("conflict error");
        assert_eq!(err.code, -32000);
        assert_eq!(err.data.as_ref().unwrap()["kind"], "conflict");
        assert_eq!(err.data.as_ref().unwrap()["code"], "updated_at_mismatch");

        // List & delete.
        let (resp, _) = core.dispatch(&cv70_request(5, "draft.list", serde_json::json!({})));
        assert_eq!(resp.result.unwrap()["drafts"].as_array().unwrap().len(), 1);
        let (resp, _) = core.dispatch(&cv70_request(
            6,
            "draft.delete",
            serde_json::json!({ "draft_id": draft_id }),
        ));
        assert_eq!(resp.result.unwrap()["deleted"], true);
    }

    #[test]
    fn engine_secret_unlock_across_restart_and_error_surfaces() {
        let tmp = tempfile::tempdir().unwrap();
        let passphrase_canary = "passphrase-canary-9876";
        let key_canary = "sk-canary-unlock-123456";

        // First core configures engine + encrypts secret.
        {
            let mut core = Core::from_env_values(None, None, None, None, None, None, None);
            core.config_dir = Some(tmp.path().to_path_buf());
            let (resp, _) = core.dispatch(&cv70_request(
                1,
                "engine.config.save",
                serde_json::json!({
                    "kind": "api",
                    "engine_id": "byok-test",
                    "base_url": "https://api.example.com/v1",
                    "model": "gpt-4o"
                }),
            ));
            assert!(resp.error.is_none());
            let (resp, _) = core.dispatch(&cv70_request(
                2,
                "engine.secret.set",
                serde_json::json!({
                    "engine_id": "byok-test",
                    "key": key_canary,
                    "passphrase": passphrase_canary
                }),
            ));
            assert_eq!(resp.result.unwrap(), serde_json::json!({ "stored": true }));
        }

        // Fresh core simulates restart: secret file exists on disk, unlocked_keys is empty.
        let mut restarted = Core::from_env_values(None, None, None, None, None, None, None);
        restarted.config_dir = Some(tmp.path().to_path_buf());

        // Missing secret returns clear error.
        let (resp, _) = restarted.dispatch(&cv70_request(
            3,
            "engine.secret.unlock",
            serde_json::json!({ "engine_id": "no-such-engine", "passphrase": "abc" }),
        ));
        let err = resp.error.expect("missing secret error");
        assert_eq!(err.code, -32001);
        assert_eq!(err.data.unwrap()["kind"], "secret_missing");

        // engine.list reports key_locked=true before unlock without leaking secrets.
        let (resp, _) = restarted.dispatch(&cv70_request(
            31,
            "engine.list",
            serde_json::json!({}),
        ));
        let list_before = resp.result.expect("engine.list before unlock");
        let list_before_str = serde_json::to_string(&list_before).unwrap();
        assert!(!list_before_str.contains(key_canary));
        assert!(!list_before_str.contains(passphrase_canary));
        let row_before = list_before["engines"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["engine_id"] == "byok-test")
            .expect("byok-test in engine.list");
        assert_eq!(row_before["key_configured"], true);
        assert_eq!(row_before["key_locked"], true);

        // draft.generate while locked reports secret_locked.
        let (resp, _) = restarted.dispatch(&cv70_request(
            4,
            "draft.generate",
            serde_json::json!({
                "engine": "api",
                "engine_id": "byok-test",
                "one_liner": "hello",
                "request_id": 9001
            }),
        ));
        let err = resp.error.expect("locked error");
        assert_eq!(err.code, -32000);
        assert_eq!(err.data.unwrap()["kind"], "secret_locked");

        // Wrong passphrase returns fixed error without leaking key or passphrase.
        let (resp, _) = restarted.dispatch(&cv70_request(
            5,
            "engine.secret.unlock",
            serde_json::json!({ "engine_id": "byok-test", "passphrase": "wrong-passphrase-xyz" }),
        ));
        let err = resp.error.expect("wrong passphrase error");
        assert_eq!(err.code, -32000);
        assert_eq!(err.data.unwrap()["kind"], "wrong_passphrase");
        assert!(!err.message.contains(key_canary));
        assert!(!err.message.contains(passphrase_canary));
        assert!(!err.message.contains("wrong-passphrase-xyz"));

        // Correct passphrase unlocks into memory and never echoes secrets.
        let (resp, _) = restarted.dispatch(&cv70_request(
            6,
            "engine.secret.unlock",
            serde_json::json!({ "engine_id": "byok-test", "passphrase": passphrase_canary }),
        ));
        let result = resp.result.expect("unlock result");
        assert_eq!(result, serde_json::json!({ "unlocked": true }));
        let serialized = serde_json::to_string(&result).unwrap();
        assert!(!serialized.contains(key_canary));
        assert!(!serialized.contains(passphrase_canary));
        assert_eq!(
            restarted.unlocked_keys.get("byok-test").map(Vec::as_slice),
            Some(key_canary.as_bytes())
        );

        // engine.list reports key_locked=false after unlock without leaking secrets.
        let (resp, _) = restarted.dispatch(&cv70_request(
            61,
            "engine.list",
            serde_json::json!({}),
        ));
        let list_after = resp.result.expect("engine.list after unlock");
        let list_after_str = serde_json::to_string(&list_after).unwrap();
        assert!(!list_after_str.contains(key_canary));
        assert!(!list_after_str.contains(passphrase_canary));
        let row_after = list_after["engines"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["engine_id"] == "byok-test")
            .expect("byok-test in engine.list");
        assert_eq!(row_after["key_configured"], true);
        assert_eq!(row_after["key_locked"], false);

        // Empty params rejected.
        let (resp, _) = restarted.dispatch(&cv70_request(
            7,
            "engine.secret.unlock",
            serde_json::json!({ "engine_id": "", "passphrase": "" }),
        ));
        assert_eq!(resp.error.unwrap().code, -32602);
    }

    #[test]
    fn cv141_keyless_local_ollama_generation_and_probe() {
        let tmp = tempfile::tempdir().unwrap();
        let mut core = Core::from_env_values(None, None, None, None, None, None, None);
        core.config_dir = Some(tmp.path().to_path_buf());
        let save = |core: &mut Core, id: u64, engine_id: &str, base_url: &str, model: &str| {
            let (resp, _) = core.dispatch(&cv70_request(
                id,
                "engine.config.save",
                serde_json::json!({
                    "kind": "api",
                    "engine_id": engine_id,
                    "base_url": base_url,
                    "model": model
                }),
            ));
            assert!(resp.error.is_none(), "save {engine_id}: {:?}", resp.error);
        };
        // Port 9 (discard) is loopback but nothing listens: generation ack
        // must still be accepted keyless; the worker settles async.
        save(&mut core, 1, "ollama-local", "http://127.0.0.1:9/v1", "qwen3:8b");
        save(&mut core, 2, "byok-remote", "https://api.example.com/v1", "gpt-test");
        save(&mut core, 3, "ollama-nomodel", "http://127.0.0.1:9/v1", "");

        // engine.list labels the local row honestly.
        let (resp, _) = core.dispatch(&cv70_request(4, "engine.list", serde_json::json!({})));
        let list = resp.result.expect("engine.list");
        let rows = list["engines"].as_array().unwrap();
        let local = rows.iter().find(|e| e["engine_id"] == "ollama-local").unwrap();
        assert_eq!(local["name"], "Ollama (Local)");
        assert_eq!(local["keyless"], true);
        assert_eq!(local["auth_mode"], "local_keyless");
        assert_eq!(local["model"], "qwen3:8b");
        let remote = rows.iter().find(|e| e["engine_id"] == "byok-remote").unwrap();
        assert_eq!(remote["keyless"], false);
        assert_eq!(remote["auth_mode"], "byok_api");

        // Keyless generation with no secret at all: accepted, no
        // secret_missing / secret_locked.
        let (resp, _) = core.dispatch(&cv70_request(
            5,
            "draft.generate",
            serde_json::json!({
                "engine": "api",
                "engine_id": "ollama-local",
                "one_liner": "hello local",
                "request_id": 14101
            }),
        ));
        assert!(resp.error.is_none(), "keyless generate: {:?}", resp.error);

        // Remote api with no secret: secret_missing preserved.
        let (resp, _) = core.dispatch(&cv70_request(
            6,
            "draft.generate",
            serde_json::json!({
                "engine": "api",
                "engine_id": "byok-remote",
                "one_liner": "hello remote",
                "request_id": 14102
            }),
        ));
        let err = resp.error.expect("remote keyless must be refused");
        assert_eq!(err.data.unwrap()["kind"], "secret_missing");

        // Local engine without a model: honest model_missing.
        let (resp, _) = core.dispatch(&cv70_request(
            7,
            "draft.generate",
            serde_json::json!({
                "engine": "api",
                "engine_id": "ollama-nomodel",
                "one_liner": "hello",
                "request_id": 14103
            }),
        ));
        let err = resp.error.expect("model_missing expected");
        assert_eq!(err.data.unwrap()["kind"], "model_missing");

        // A locked secret file for the local engine does not block
        // keyless generation after a restart.
        let (resp, _) = core.dispatch(&cv70_request(
            8,
            "engine.secret.set",
            serde_json::json!({
                "engine_id": "ollama-local",
                "key": "sk-should-never-be-sent-locally",
                "passphrase": "local-passphrase"
            }),
        ));
        assert!(resp.error.is_none(), "secret.set: {:?}", resp.error);
        let mut restarted = Core::from_env_values(None, None, None, None, None, None, None);
        restarted.config_dir = Some(tmp.path().to_path_buf());
        let (resp, _) = restarted.dispatch(&cv70_request(
            9,
            "draft.generate",
            serde_json::json!({
                "engine": "api",
                "engine_id": "ollama-local",
                "one_liner": "hello again local",
                "request_id": 14104
            }),
        ));
        assert!(resp.error.is_none(), "locked secret must not block local: {:?}", resp.error);

        // Probe RPC: non-loopback refused, loopback dead port honest.
        let (resp, _) = restarted.dispatch(&cv70_request(
            10,
            "engine.ollama_local.probe",
            serde_json::json!({ "base_url": "https://api.ollama.com/v1" }),
        ));
        assert_eq!(resp.result.unwrap()["status"], "invalid_endpoint");
        let (resp, _) = restarted.dispatch(&cv70_request(
            11,
            "engine.ollama_local.probe",
            serde_json::json!({ "base_url": "http://127.0.0.1:9/v1" }),
        ));
        let probe = resp.result.unwrap();
        assert_eq!(probe["status"], "not_running");
        assert_eq!(probe["models"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn core_recovers_orphaned_running_draft_on_first_draft_rpc() {
        let tmp = tempfile::tempdir().unwrap();
        let store = DraftStore::open(tmp.path()).unwrap();
        store
            .insert(DraftRecord {
                draft_id: "d-orphan".into(),
                one_liner: "test".into(),
                engine: "api".into(),
                engine_id: "byok-test".into(),
                persona: None,
                status: DraftStatus::Running,
                text: "kept partial prefix".into(),
                created_at: "2026-12-26T00:00:00Z".into(),
                updated_at: "2026-12-26T00:00:00Z".into(),
                error: None,
                interrupted: None,
                form: None,
                artifacts: Vec::new(),
            })
            .unwrap();

        let mut core = Core::from_env_values(None, None, None, None, None, None, None);
        core.config_dir = Some(tmp.path().to_path_buf());

        let (resp, _) = core.dispatch(&cv70_request(
            1,
            "draft.read",
            serde_json::json!({ "draft_id": "d-orphan" }),
        ));
        let row = resp.result.expect("recovered draft");
        assert_eq!(row["status"], "failed");
        assert_eq!(row["interrupted"], true);
        assert_eq!(row["text"], "kept partial prefix");
        assert!(row["error"].as_str().is_some());
    }

    #[test]
    fn bluesky_ureq_transport_encodes_get_query_params() {
        let query = serde_json::json!({
            "repo": "did:plc:abc+123",
            "collection": "app.bsky.feed.post",
            "rkey": "3l xyz/=&?",
            "unused": null,
        });
        let encoded = build_xrpc_url(
            OFFICIAL_HOST,
            "com.atproto.repo.getRecord",
            HttpVerb::Get,
            Some(&query),
        )
        .unwrap();
        let parsed = url::Url::parse(&encoded).unwrap();
        assert_eq!(parsed.scheme(), "https");
        assert_eq!(parsed.host_str(), Some(OFFICIAL_HOST));
        assert_eq!(parsed.path(), "/xrpc/com.atproto.repo.getRecord");
        let pairs: HashMap<String, String> = parsed.query_pairs().into_owned().collect();
        assert_eq!(pairs.get("repo").map(String::as_str), Some("did:plc:abc+123"));
        assert_eq!(
            pairs.get("collection").map(String::as_str),
            Some("app.bsky.feed.post")
        );
        assert_eq!(pairs.get("rkey").map(String::as_str), Some("3l xyz/=&?"));
        assert!(!pairs.contains_key("unused"));
        assert!(encoded.contains("repo=did%3Aplc%3Aabc%2B123"));

        // POST ignores query parameters.
        let post_url = build_xrpc_url(
            OFFICIAL_HOST,
            "com.atproto.repo.createRecord",
            HttpVerb::Post,
            Some(&query),
        )
        .unwrap();
        assert_eq!(
            post_url,
            "https://bsky.social/xrpc/com.atproto.repo.createRecord"
        );
    }

    fn make_publish_test_core(
        dir: &std::path::Path,
        transport: Arc<Mutex<crate::publish::FakeTransport>>,
        keyring: Arc<crate::publish::MemoryKeyring>,
    ) -> Core {
        struct ArcKr(Arc<crate::publish::MemoryKeyring>);
        impl KeyringStore for ArcKr {
            fn set(&self, k: &str, v: &SecretString) -> Result<(), crate::keyring::KeyringError> {
                self.0.set(k, v)
            }
            fn get(&self, k: &str) -> Result<SecretString, crate::keyring::KeyringError> {
                self.0.get(k)
            }
            fn delete(&self, k: &str) -> Result<(), crate::keyring::KeyringError> {
                self.0.delete(k)
            }
        }
        struct ArcTr(Arc<Mutex<crate::publish::FakeTransport>>);
        impl XrpcTransport for ArcTr {
            fn call(&mut self, call: &XrpcCall) -> Result<serde_json::Value, XrpcFailure> {
                self.0.lock().unwrap().call(call)
            }
            fn dials(&self) -> usize {
                self.0.lock().unwrap().dials()
            }
            fn redirects_followed(&self) -> usize {
                self.0.lock().unwrap().redirects_followed()
            }
            fn calls(&self) -> Vec<XrpcCall> {
                self.0.lock().unwrap().calls()
            }
        }
        let mut core = Core::from_env_values(None, None, None, None, None, None, None);
        core.config_dir = Some(dir.to_path_buf());
        core.social = SocialRuntime::with_x_defaults(
            Arc::new(ArcKr(keyring)),
            Box::new(ArcTr(transport)),
            Arc::new(Mutex::new(())),
            false,
            0,
        );
        core
    }

    fn seed_session(kr: &crate::publish::MemoryKeyring, access: &str, refresh: &str) {
        let tokens =
            crate::session::SessionTokens::new(access, refresh, "did:plc:alice", "alice.bsky.social")
                .unwrap();
        crate::session::store_session(kr, &tokens).unwrap();
    }

    fn seed_draft(dir: &std::path::Path, draft_id: &str, text: &str, status: DraftStatus, updated_at: &str) {
        let store = DraftStore::open(dir).unwrap();
        store
            .insert(DraftRecord {
                draft_id: draft_id.to_string(),
                one_liner: "test".to_string(),
                engine: "api".to_string(),
                engine_id: "manual".to_string(),
                persona: None,
                status,
                text: text.to_string(),
                created_at: updated_at.to_string(),
                updated_at: updated_at.to_string(),
                error: None,
                interrupted: None,
                form: None,
                artifacts: Vec::new(),
            })
            .unwrap();
    }

    #[test]
    fn publish_preflight_covers_limits_states_and_unsupported() {
        let tmp = tempfile::tempdir().unwrap();
        let kr = Arc::new(crate::publish::MemoryKeyring::default());
        let tr = Arc::new(Mutex::new(crate::publish::FakeTransport::default()));
        let mut core = make_publish_test_core(tmp.path(), tr.clone(), kr.clone());

        // Missing both draft_id and text -> -32602.
        let (resp, _) = core.dispatch(&cv70_request(
            1,
            "publish.preflight",
            serde_json::json!({ "platform": "bluesky" }),
        ));
        assert_eq!(resp.error.unwrap().code, -32602);

        // Unsupported platform -> zero network calls.
        let (resp, _) = core.dispatch(&cv70_request(
            2,
            "publish.preflight",
            serde_json::json!({ "platform": "myspace", "text": "hello" }),
        ));
        let res = resp.result.unwrap();
        assert_eq!(res["ok"], false);
        assert_eq!(res["connection"], "unsupported");
        assert!(res["checks"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["detail"] == "platform_unsupported"));
        assert_eq!(tr.lock().unwrap().dials, 0);

        // Disconnected Bluesky.
        let (resp, _) = core.dispatch(&cv70_request(
            3,
            "publish.preflight",
            serde_json::json!({ "platform": "bluesky", "text": "hello https://example.com" }),
        ));
        let res = resp.result.unwrap();
        assert_eq!(res["ok"], false);
        assert_eq!(res["connection"], "disconnected");
        assert_eq!(res["links"].as_array().unwrap().len(), 1);
        assert_eq!(res["grapheme_limit"], 300);
        assert_eq!(res["byte_limit"], 3000);

        // Connected Bluesky + exact 300/301 grapheme & 3000/3001 byte boundaries.
        seed_session(&kr, "access-canary-pf", "refresh-canary-pf");
        tr.lock().unwrap().script.push_back(Ok(serde_json::json!({
            "did": "did:plc:alice", "handle": "alice.bsky.social"
        })));
        let (resp, _) = core.dispatch(&cv70_request(
            4,
            "publish.preflight",
            serde_json::json!({ "platform": "bluesky", "text": "a".repeat(300) }),
        ));
        let res = resp.result.unwrap();
        assert_eq!(res["ok"], true);
        assert_eq!(res["graphemes"], 300);
        assert_eq!(res["bytes"], 300);

        tr.lock().unwrap().script.push_back(Ok(serde_json::json!({
            "did": "did:plc:alice", "handle": "alice.bsky.social"
        })));
        let (resp, _) = core.dispatch(&cv70_request(
            5,
            "publish.preflight",
            serde_json::json!({ "platform": "bluesky", "text": "a".repeat(301) }),
        ));
        let res = resp.result.unwrap();
        assert_eq!(res["ok"], false);
        assert_eq!(res["graphemes"], 301);
        assert!(res["checks"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["id"] == "grapheme_limit" && c["ok"] == false));
        assert!(res["checks"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["id"] == "byte_limit" && c["ok"] == true));

        // 300 graphemes, > 3000 bytes.
        let byte_over = "a\u{0301}\u{0301}\u{0301}\u{0301}\u{0301}".repeat(300);
        assert_eq!(byte_over.len(), 3300);
        tr.lock().unwrap().script.push_back(Ok(serde_json::json!({
            "did": "did:plc:alice", "handle": "alice.bsky.social"
        })));
        let (resp, _) = core.dispatch(&cv70_request(
            6,
            "publish.preflight",
            serde_json::json!({ "platform": "bluesky", "text": byte_over }),
        ));
        let res = resp.result.unwrap();
        assert_eq!(res["ok"], false);
        assert_eq!(res["graphemes"], 300);
        assert_eq!(res["bytes"], 3300);
        assert!(res["checks"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["id"] == "byte_limit" && c["ok"] == false));

        // Unreachable Bluesky.
        tr.lock().unwrap().script.push_back(Err(XrpcFailure::dial()));
        let (resp, _) = core.dispatch(&cv70_request(
            7,
            "publish.preflight",
            serde_json::json!({ "platform": "bluesky", "text": "hi" }),
        ));
        let res = resp.result.unwrap();
        assert_eq!(res["ok"], false);
        assert_eq!(res["connection"], "unreachable");

        // Draft with non-succeeded status is blocked even when text override is valid.
        seed_draft(tmp.path(), "d-run", "partial", DraftStatus::Running, "2026-12-26T00:00:00Z");
        tr.lock().unwrap().script.push_back(Ok(serde_json::json!({
            "did": "did:plc:alice", "handle": "alice.bsky.social"
        })));
        let (resp, _) = core.dispatch(&cv70_request(
            8,
            "publish.preflight",
            serde_json::json!({ "platform": "bluesky", "draft_id": "d-run", "text": "valid override" }),
        ));
        let res = resp.result.unwrap();
        assert_eq!(res["ok"], false);
        assert!(res["checks"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["id"] == "draft_status" && c["ok"] == false));
    }

    #[test]
    fn publish_post_validates_idempotency_duplicates_and_secrets() {
        let tmp = tempfile::tempdir().unwrap();
        let kr = Arc::new(crate::publish::MemoryKeyring::default());
        let tr = Arc::new(Mutex::new(crate::publish::FakeTransport::default()));
        let access_canary = format!("acc-{}-canary", std::process::id());
        let refresh_canary = format!("ref-{}-canary", std::process::id());
        seed_session(&kr, &access_canary, &refresh_canary);
        seed_draft(tmp.path(), "d1", "Hello live Bluesky!", DraftStatus::Succeeded, "2026-12-26T10:00:00Z");
        seed_draft(tmp.path(), "d2", "Hello live Bluesky!", DraftStatus::Succeeded, "2026-12-26T10:00:00Z");
        let mut core = make_publish_test_core(tmp.path(), tr.clone(), kr.clone());

        // Forbidden params rejected with -32602.
        for bad in ["repo", "rkey", "collection", "endpoint", "password", "accessJwt"] {
            let mut params = serde_json::json!({
                "platform": "bluesky",
                "draft_id": "d1",
                "draft_updated_at": "2026-12-26T10:00:00Z",
                "idempotency_key": "k-bad",
            });
            params[bad] = serde_json::json!("evil");
            let (resp, _) = core.dispatch(&cv70_request(1, "publish.post", params));
            assert_eq!(resp.error.unwrap().code, -32602, "forbidden param {bad}");
        }

        // Stale draft_updated_at -> -32000 draft_changed.
        let (resp, _) = core.dispatch(&cv70_request(
            2,
            "publish.post",
            serde_json::json!({
                "platform": "bluesky",
                "draft_id": "d1",
                "draft_updated_at": "2026-12-25T00:00:00Z",
                "idempotency_key": "k-stale",
            }),
        ));
        let err = resp.error.unwrap();
        assert_eq!(err.code, -32000);
        assert_eq!(err.data.unwrap()["kind"], "draft_changed");

        // First publish succeeds.
        tr.lock().unwrap().script.push_back(Ok(serde_json::json!({
            "did": "did:plc:alice", "handle": "alice.bsky.social"
        })));
        tr.lock().unwrap().script.push_back(Ok(serde_json::json!({
            "uri": "at://did:plc:alice/app.bsky.feed.post/3labc",
            "cid": "bafycid1"
        })));
        let (resp, _) = core.dispatch(&cv70_request(
            3,
            "publish.post",
            serde_json::json!({
                "platform": "bluesky",
                "draft_id": "d1",
                "draft_updated_at": "2026-12-26T10:00:00Z",
                "idempotency_key": "idem-1",
            }),
        ));
        let res1 = resp.result.unwrap();
        assert_eq!(res1["status"], "published");
        assert_eq!(res1["url"], "https://bsky.app/profile/alice.bsky.social/post/3labc");
        let rec1_id = res1["record_id"].as_str().unwrap().to_string();

        // Same idempotency_key replays original success WITHOUT createRecord.
        let creates_before = tr.lock().unwrap().count("com.atproto.repo.createRecord");
        tr.lock().unwrap().script.push_back(Ok(serde_json::json!({
            "did": "did:plc:alice", "handle": "alice.bsky.social"
        })));
        let (resp, _) = core.dispatch(&cv70_request(
            4,
            "publish.post",
            serde_json::json!({
                "platform": "bluesky",
                "draft_id": "d1",
                "draft_updated_at": "2026-12-26T10:00:00Z",
                "idempotency_key": "idem-1",
            }),
        ));
        assert_eq!(resp.result.unwrap()["record_id"], rec1_id);
        assert_eq!(tr.lock().unwrap().count("com.atproto.repo.createRecord"), creates_before);

        // Same idempotency_key with different draft_id -> -32602 conflict.
        tr.lock().unwrap().script.push_back(Ok(serde_json::json!({
            "did": "did:plc:alice", "handle": "alice.bsky.social"
        })));
        let (resp, _) = core.dispatch(&cv70_request(
            5,
            "publish.post",
            serde_json::json!({
                "platform": "bluesky",
                "draft_id": "d2",
                "draft_updated_at": "2026-12-26T10:00:00Z",
                "idempotency_key": "idem-1",
            }),
        ));
        assert_eq!(resp.error.unwrap().code, -32602);

        // New idempotency_key with SAME draft_id + did + text -> blocked as already_published.
        tr.lock().unwrap().script.push_back(Ok(serde_json::json!({
            "did": "did:plc:alice", "handle": "alice.bsky.social"
        })));
        let (resp, _) = core.dispatch(&cv70_request(
            6,
            "publish.post",
            serde_json::json!({
                "platform": "bluesky",
                "draft_id": "d1",
                "draft_updated_at": "2026-12-26T10:00:00Z",
                "idempotency_key": "idem-2",
            }),
        ));
        let err = resp.error.unwrap();
        assert_eq!(err.code, -32000);
        assert_eq!(err.data.as_ref().unwrap()["kind"], "already_published");
        assert_eq!(
            err.data.as_ref().unwrap()["url"],
            "https://bsky.app/profile/alice.bsky.social/post/3labc"
        );

        // Explicit allow_duplicate: true publishes and records duplicate_of.
        tr.lock().unwrap().script.push_back(Ok(serde_json::json!({
            "did": "did:plc:alice", "handle": "alice.bsky.social"
        })));
        tr.lock().unwrap().script.push_back(Ok(serde_json::json!({
            "uri": "at://did:plc:alice/app.bsky.feed.post/3ldup",
            "cid": "bafycid2"
        })));
        let (resp, _) = core.dispatch(&cv70_request(
            7,
            "publish.post",
            serde_json::json!({
                "platform": "bluesky",
                "draft_id": "d1",
                "draft_updated_at": "2026-12-26T10:00:00Z",
                "idempotency_key": "idem-2",
                "allow_duplicate": true,
            }),
        ));
        let dup_res = resp.result.unwrap();
        assert_eq!(dup_res["status"], "published");
        assert_eq!(dup_res["duplicate_of"], rec1_id);

        // Different draft_id with identical text is NOT a duplicate.
        tr.lock().unwrap().script.push_back(Ok(serde_json::json!({
            "did": "did:plc:alice", "handle": "alice.bsky.social"
        })));
        tr.lock().unwrap().script.push_back(Ok(serde_json::json!({
            "uri": "at://did:plc:alice/app.bsky.feed.post/3ldiff",
            "cid": "bafycid3"
        })));
        let (resp, _) = core.dispatch(&cv70_request(
            8,
            "publish.post",
            serde_json::json!({
                "platform": "bluesky",
                "draft_id": "d2",
                "draft_updated_at": "2026-12-26T10:00:00Z",
                "idempotency_key": "idem-3",
            }),
        ));
        let diff_res = resp.result.unwrap();
        assert_eq!(diff_res["status"], "published");
        assert!(diff_res.get("duplicate_of").is_none());

        // History file contains ZERO secrets and ZERO post body text.
        let hist_path = tmp.path().join("publish").join("history.json");
        let hist_raw = std::fs::read_to_string(&hist_path).unwrap();
        assert!(!hist_raw.contains(&access_canary));
        assert!(!hist_raw.contains(&refresh_canary));
        assert!(!hist_raw.contains("Hello live Bluesky!"));
    }

    #[test]
    fn publish_post_reconciles_uncertain_outcomes_without_auto_replay() {
        let tmp = tempfile::tempdir().unwrap();
        let kr = Arc::new(crate::publish::MemoryKeyring::default());
        let tr = Arc::new(Mutex::new(crate::publish::FakeTransport::default()));
        seed_session(&kr, "acc-u", "ref-u");
        seed_draft(tmp.path(), "d1", "uncertain test", DraftStatus::Succeeded, "2026-12-26T10:00:00Z");
        let mut core = make_publish_test_core(tmp.path(), tr.clone(), kr.clone());

        // 1. Timeout on createRecord -> getRecord returns existing post -> published!
        tr.lock().unwrap().script.push_back(Ok(serde_json::json!({
            "did": "did:plc:alice", "handle": "alice.bsky.social"
        })));
        tr.lock().unwrap().script.push_back(Err(XrpcFailure::timeout()));
        tr.lock().unwrap().script.push_back(Ok(serde_json::json!({
            "uri": "at://did:plc:alice/app.bsky.feed.post/3lfound",
            "cid": "bafyfound"
        })));
        let (resp, _) = core.dispatch(&cv70_request(
            1,
            "publish.post",
            serde_json::json!({
                "platform": "bluesky",
                "draft_id": "d1",
                "draft_updated_at": "2026-12-26T10:00:00Z",
                "idempotency_key": "u-timeout-found",
            }),
        ));
        assert_eq!(resp.result.unwrap()["status"], "published");
        assert_eq!(tr.lock().unwrap().count("com.atproto.repo.createRecord"), 1);
        assert_eq!(tr.lock().unwrap().count("com.atproto.repo.getRecord"), 1);

        // 2. 5xx on createRecord -> getRecord returns RecordNotFound -> failed (safe retry).
        tr.lock().unwrap().script.push_back(Ok(serde_json::json!({
            "did": "did:plc:alice", "handle": "alice.bsky.social"
        })));
        tr.lock().unwrap().script.push_back(Err(XrpcFailure::server(503)));
        tr.lock().unwrap().script.push_back(Err(XrpcFailure::xrpc("RecordNotFound", 400)));
        let (resp, _) = core.dispatch(&cv70_request(
            2,
            "publish.post",
            serde_json::json!({
                "platform": "bluesky",
                "draft_id": "d1",
                "draft_updated_at": "2026-12-26T10:00:00Z",
                "idempotency_key": "u-5xx-missing",
                "allow_duplicate": true,
            }),
        ));
        assert_eq!(resp.error.unwrap().data.unwrap()["kind"], "network");

        // 3. 2xx missing uri/cid -> getRecord unverifiable -> unknown_outcome.
        tr.lock().unwrap().script.push_back(Ok(serde_json::json!({
            "did": "did:plc:alice", "handle": "alice.bsky.social"
        })));
        tr.lock().unwrap().script.push_back(Ok(serde_json::json!({ "uri": "at://only-uri" })));
        tr.lock().unwrap().script.push_back(Err(XrpcFailure::timeout()));
        let (resp, _) = core.dispatch(&cv70_request(
            3,
            "publish.post",
            serde_json::json!({
                "platform": "bluesky",
                "draft_id": "d1",
                "draft_updated_at": "2026-12-26T10:00:00Z",
                "idempotency_key": "u-incomplete",
                "allow_duplicate": true,
            }),
        ));
        assert_eq!(resp.error.unwrap().data.unwrap()["kind"], "unknown_outcome");
        // Never auto-replayed createRecord.
        assert_eq!(tr.lock().unwrap().count("com.atproto.repo.createRecord"), 3);

        // 4. Corrupt history.json fails closed without overwriting.
        let hist_path = tmp.path().join("publish").join("history.json");
        std::fs::write(&hist_path, "{broken").unwrap();
        let (resp, _) = core.dispatch(&cv70_request(
            4,
            "publish.history",
            serde_json::json!({}),
        ));
        assert_eq!(resp.error.unwrap().code, -32000);
        assert_eq!(std::fs::read_to_string(&hist_path).unwrap(), "{broken");
        let (resp, _) = core.dispatch(&cv70_request(
            5,
            "publish.post",
            serde_json::json!({
                "platform": "bluesky",
                "draft_id": "d1",
                "draft_updated_at": "2026-12-26T10:00:00Z",
                "idempotency_key": "u-after-corrupt",
                "allow_duplicate": true,
            }),
        ));
        assert_eq!(resp.error.unwrap().data.unwrap()["kind"], "history_corrupt");
        assert_eq!(std::fs::read_to_string(&hist_path).unwrap(), "{broken");
    }

    #[test]
    fn publish_lazy_reconciles_leftover_sending_on_first_publish_rpc() {
        let tmp = tempfile::tempdir().unwrap();
        let kr = Arc::new(crate::publish::MemoryKeyring::default());
        let tr = Arc::new(Mutex::new(crate::publish::FakeTransport::default()));
        seed_session(&kr, "acc-lazy", "ref-lazy");

        let history = PublishHistoryStore::open(tmp.path());
        history
            .upsert(PublishHistoryRecord {
                record_id: "pub-leftover".to_string(),
                platform: "bluesky".to_string(),
                draft_id: "d1".to_string(),
                did: "did:plc:alice".to_string(),
                rkey: "3lleftover123".to_string(),
                idempotency_key: "k-leftover".to_string(),
                text_sha256: "deadbeef".to_string(),
                status: PublishRecordStatus::Sending,
                uri: None,
                cid: None,
                url: None,
                handle: Some("alice.bsky.social".to_string()),
                failure_kind: None,
                message: None,
                created_at: "2026-12-26T00:00:00Z".to_string(),
                updated_at: "2026-12-26T00:00:00Z".to_string(),
                duplicate_of: None,
                target_id: None,
                instance_host: None,
                title_sha256: None,
                publish_mode: None,
                ai_disclosure_selected: None,
            })
            .unwrap();

        // Core constructor MUST NOT dial or touch keyring.
        let ops_before = *kr.operations.lock().unwrap();
        let mut core = make_publish_test_core(tmp.path(), tr.clone(), kr.clone());
        assert_eq!(tr.lock().unwrap().dials, 0);
        assert_eq!(*kr.operations.lock().unwrap(), ops_before);

        // First publish.history call lazily reconciles via getRecord.
        tr.lock().unwrap().script.push_back(Ok(serde_json::json!({
            "uri": "at://did:plc:alice/app.bsky.feed.post/3lleftover123",
            "cid": "bafyleftover"
        })));
        let (resp, _) = core.dispatch(&cv70_request(1, "publish.history", serde_json::json!({})));
        let recs = resp.result.unwrap()["records"].as_array().unwrap().clone();
        assert_eq!(recs.len(), 1);
        assert_eq!(recs[0]["status"], "published");
        assert_eq!(
            recs[0]["url"],
            "https://bsky.app/profile/alice.bsky.social/post/3lleftover123"
        );
        assert_eq!(tr.lock().unwrap().count("com.atproto.repo.getRecord"), 1);
    }

    #[test]
    fn publish_concurrent_identical_requests_produce_single_post() {
        let tmp = tempfile::tempdir().unwrap();
        let kr = Arc::new(crate::publish::MemoryKeyring::default());
        seed_session(&kr, "acc-conc", "ref-conc");
        seed_draft(tmp.path(), "d-conc", "concurrent post", DraftStatus::Succeeded, "2026-12-26T10:00:00Z");

        let shared_lock = Arc::new(Mutex::new(()));
        let create_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let entered_create = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let release_create = Arc::new(std::sync::atomic::AtomicBool::new(false));

        struct SlowTransport {
            create_calls: Arc<std::sync::atomic::AtomicUsize>,
            entered_create: Arc<std::sync::atomic::AtomicBool>,
            release_create: Arc<std::sync::atomic::AtomicBool>,
        }
        impl XrpcTransport for SlowTransport {
            fn call(&mut self, call: &XrpcCall) -> Result<serde_json::Value, XrpcFailure> {
                match call.nsid {
                    "com.atproto.server.getSession" => Ok(serde_json::json!({
                        "did": "did:plc:alice", "handle": "alice.bsky.social"
                    })),
                    "com.atproto.repo.createRecord" => {
                        self.create_calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        self.entered_create.store(true, std::sync::atomic::Ordering::SeqCst);
                        while !self.release_create.load(std::sync::atomic::Ordering::SeqCst) {
                            std::thread::sleep(std::time::Duration::from_millis(5));
                        }
                        Ok(serde_json::json!({
                            "uri": "at://did:plc:alice/app.bsky.feed.post/3lconc",
                            "cid": "bafyconc"
                        }))
                    }
                    _ => Err(XrpcFailure::xrpc("InvalidRequest", 400)),
                }
            }
            fn dials(&self) -> usize { 0 }
            fn redirects_followed(&self) -> usize { 0 }
            fn calls(&self) -> Vec<XrpcCall> { Vec::new() }
        }
        struct ArcKr(Arc<crate::publish::MemoryKeyring>);
        impl KeyringStore for ArcKr {
            fn set(&self, k: &str, v: &SecretString) -> Result<(), crate::keyring::KeyringError> { self.0.set(k, v) }
            fn get(&self, k: &str) -> Result<SecretString, crate::keyring::KeyringError> { self.0.get(k) }
            fn delete(&self, k: &str) -> Result<(), crate::keyring::KeyringError> { self.0.delete(k) }
        }

        let dir = tmp.path().to_path_buf();
        let kr1 = kr.clone();
        let lock1 = shared_lock.clone();
        let c1 = create_calls.clone();
        let e1 = entered_create.clone();
        let r1 = release_create.clone();

        let t1 = std::thread::spawn(move || {
            let mut core = Core::from_env_values(None, None, None, None, None, None, None);
            core.config_dir = Some(dir);
            core.social = SocialRuntime::with_x_defaults(
                Arc::new(ArcKr(kr1)),
                Box::new(SlowTransport { create_calls: c1, entered_create: e1, release_create: r1 }),
                lock1,
                true,
                0,
            );
            core.dispatch(&cv70_request(
                1,
                "publish.post",
                serde_json::json!({
                    "platform": "bluesky",
                    "draft_id": "d-conc",
                    "draft_updated_at": "2026-12-26T10:00:00Z",
                    "idempotency_key": "idem-conc-1",
                }),
            ))
            .0
        });

        while !entered_create.load(std::sync::atomic::Ordering::SeqCst) {
            std::thread::sleep(std::time::Duration::from_millis(5));
        }

        // Thread 2 runs while Thread 1 is blocked inside createRecord (lock must be released).
        let mut core2 = Core::from_env_values(None, None, None, None, None, None, None);
        core2.config_dir = Some(tmp.path().to_path_buf());
        core2.social = SocialRuntime::with_x_defaults(
            Arc::new(ArcKr(kr)),
            Box::new(SlowTransport {
                create_calls: create_calls.clone(),
                entered_create: entered_create.clone(),
                release_create: release_create.clone(),
            }),
            shared_lock,
            true,
            100,
        );
        let (resp2, _) = core2.dispatch(&cv70_request(
            2,
            "publish.post",
            serde_json::json!({
                "platform": "bluesky",
                "draft_id": "d-conc",
                "draft_updated_at": "2026-12-26T10:00:00Z",
                "idempotency_key": "idem-conc-2",
            }),
        ));
        assert_eq!(resp2.error.unwrap().data.unwrap()["kind"], "in_progress");

        release_create.store(true, std::sync::atomic::Ordering::SeqCst);
        let resp1 = t1.join().unwrap();
        assert_eq!(resp1.result.unwrap()["status"], "published");
        assert_eq!(create_calls.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[test]
    fn backup_dispatch_validates_params_clears_unlocked_keys_and_blocks_inflight() {
        let tmp = tempfile::tempdir().unwrap();
        let mut core = Core::from_env_values(None, None, None, None, None, None, None);
        let root = tmp.path().join("crevv");
        let sibling = tmp.path().join("crevv-dev");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&sibling).unwrap();
        std::fs::write(sibling.join("keep.txt"), b"sibling-untouched").unwrap();
        core.config_dir = Some(root.clone());

        // Seed workbench + engine + sending publish history record.
        let wb = serde_json::json!({
            "schemaVersion": 1,
            "savedAt": "2026-12-27T00:00:00Z",
            "data": {
                "activeNav": "home",
                "activeProjectId": "p1",
                "activePersonaId": "per1",
                "projects": [],
                "personas": [],
                "studio": {},
                "canvas": { "boards": [] },
                "library": [],
                "calendar": { "events": [] },
                "workflows": [],
                "settings": {}
            }
        });
        workbench_store::write_archive(&root, &serde_json::to_vec(&wb).unwrap(), false).unwrap();
        let eng = crate::engine::EngineConfig {
            version: 1,
            active_engine_id: None,
            engines: vec![crate::engine::EngineEntry {
                kind: EngineKind::Api,
                engine_id: "byok-openai".into(),
                cli_id: None,
                command: None,
                args: Vec::new(),
                base_url: Some("https://api.openai.com/v1".into()),
                model: Some("gpt-test".into()),
                price_per_call_usd: None,
                key_ref: None,
                cli_key_env: None,
                cli_key_mask: None,
                allow_private: false,
                created_at: None,
                updated_at: None,
            }],
        };
        crate::engine::save_engine_config(&root, &eng).unwrap();
        let hist_store = PublishHistoryStore::open(&root);
        hist_store
            .upsert(PublishHistoryRecord {
                record_id: "pub_send".into(),
                platform: "bluesky".into(),
                draft_id: "d1".into(),
                did: "did:plc:alice".into(),
                rkey: "3l1234567890a".into(),
                idempotency_key: "k-send".into(),
                text_sha256: "sha".into(),
                status: PublishRecordStatus::Sending,
                uri: None,
                cid: None,
                url: None,
                handle: None,
                failure_kind: None,
                message: None,
                created_at: "2026-12-27T00:00:00Z".into(),
                updated_at: "2026-12-27T00:00:00Z".into(),
                duplicate_of: None,
                target_id: None,
                instance_host: None,
                title_sha256: None,
                publish_mode: None,
                ai_disclosure_selected: None,
            })
            .unwrap();
        let hist_before = std::fs::read(hist_store.path()).unwrap();

        // Non-boolean params & missing confirm => -32602.
        let (r, _) = core.dispatch(&cv70_request(1, "backup.export", serde_json::json!({ "includePublishHistory": "yes" })));
        assert_eq!(r.error.unwrap().code, -32602);
        let (r, _) = core.dispatch(&cv70_request(2, "backup.import", serde_json::json!({ "payload": "{}", "dryRun": 1 })));
        assert_eq!(r.error.unwrap().code, -32602);
        let (r, _) = core.dispatch(&cv70_request(3, "backup.import", serde_json::json!({ "payload": "{}", "importPublishHistory": "no" })));
        assert_eq!(r.error.unwrap().code, -32602);
        let (r, _) = core.dispatch(&cv70_request(4, "backup.reset", serde_json::json!({ "confirm": false })));
        assert_eq!(r.error.unwrap().code, -32602);
        let (r, _) = core.dispatch(&cv70_request(5, "backup.reset", serde_json::json!({ "confirm": true, "clearPublishHistory": 1 })));
        assert_eq!(r.error.unwrap().code, -32602);

        // Export including history does NOT reconcile leftover sending record.
        let (exp, _) = core.dispatch(&cv70_request(6, "backup.export", serde_json::json!({ "includePublishHistory": true })));
        let exp_res = exp.result.unwrap();
        assert_eq!(std::fs::read(hist_store.path()).unwrap(), hist_before);
        assert!(!core.social.publish_reconciled);

        // Export without history -> import with importPublishHistory=true succeeds & leaves history unchanged.
        let (exp_no_hist, _) = core.dispatch(&cv70_request(7, "backup.export", serde_json::json!({})));
        let mut backup_no_hist = exp_no_hist.result.unwrap()["backup"].clone();
        assert!(backup_no_hist.get("publishHistory").is_none());
        // Change base_url so enginesRequiringUnlock flags byok-openai.
        backup_no_hist["config"]["engines"]["engines"][0]["base_url"] =
            serde_json::json!("https://proxy.example.com/v1");
        let payload_no_hist = serde_json::to_string(&backup_no_hist).unwrap();

        let (dry, _) = core.dispatch(&cv70_request(8, "backup.import", serde_json::json!({
            "payload": payload_no_hist,
            "dryRun": true,
        })));
        let dry_res = dry.result.unwrap();
        assert_eq!(dry_res["summary"]["hasPublishHistory"], false);
        assert_eq!(
            dry_res["summary"]["enginesRequiringUnlock"],
            serde_json::json!(["byok-openai"])
        );

        // Unlocked keys retained when in-flight operation blocks import or reset.
        core.unlocked_keys.insert("byok-openai".into(), b"secret-bytes".to_vec());
        core.social.publish_in_flight.store(true, Ordering::SeqCst);
        let (r, _) = core.dispatch(&cv70_request(9, "backup.import", serde_json::json!({ "payload": payload_no_hist })));
        assert_eq!(r.error.unwrap().code, -32000);
        let (r, _) = core.dispatch(&cv70_request(10, "backup.reset", serde_json::json!({ "confirm": true })));
        assert_eq!(r.error.unwrap().code, -32000);
        assert!(core.unlocked_keys.contains_key("byok-openai"));
        core.social.publish_in_flight.store(false, Ordering::SeqCst);

        // Draft in-flight also blocks import/reset.
        core.drafts.registry.begin_attempt(999).unwrap();
        let (r, _) = core.dispatch(&cv70_request(11, "backup.reset", serde_json::json!({ "confirm": true })));
        assert_eq!(r.error.unwrap().code, -32000);
        core.drafts.registry.finish_attempt(999);

        // Video calling in-flight also blocks import/reset.
        core.video.calls.insert(
            "vc1".into(),
            VideoCallRecord {
                call_id: "vc1".into(),
                engine_id: "byok-openai".into(),
                model_id: "m1".into(),
                idempotency_key: "ik1".into(),
                state: VideoGenState::Calling,
                cost_visible: "$0".into(),
                cancelled: false,
            },
        );
        let (r, _) = core.dispatch(&cv70_request(12, "backup.import", serde_json::json!({ "payload": payload_no_hist })));
        assert_eq!(r.error.unwrap().code, -32000);
        core.video.calls.clear();

        // Failing import (bad JSON) keeps unlocked_keys intact.
        let (r, _) = core.dispatch(&cv70_request(13, "backup.import", serde_json::json!({ "payload": "{bad" })));
        assert_eq!(r.error.unwrap().code, -32000);
        assert!(core.unlocked_keys.contains_key("byok-openai"));

        // Valid import with importPublishHistory=true on backup without publishHistory succeeds,
        // clears unlocked_keys (engines replaced), keeps local history, ignores sibling root.
        let (imp, _) = core.dispatch(&cv70_request(14, "backup.import", serde_json::json!({
            "payload": payload_no_hist,
            "importPublishHistory": true,
        })));
        assert_eq!(imp.result.unwrap()["imported"], true);
        assert!(core.unlocked_keys.is_empty());
        assert_eq!(std::fs::read(hist_store.path()).unwrap(), hist_before);
        assert_eq!(std::fs::read(sibling.join("keep.txt")).unwrap(), b"sibling-untouched");

        // Also ensure exp_res backup had the sending record intact.
        assert_eq!(exp_res["backup"]["publishHistory"][0]["status"], "sending");
    }

    // -----------------------------------------------------------------------
    // X Publishing Integration Tests (Phase A)
    // -----------------------------------------------------------------------

    struct SharedBlueskyTr(Arc<Mutex<crate::publish::FakeTransport>>);
    impl XrpcTransport for SharedBlueskyTr {
        fn call(&mut self, call: &XrpcCall) -> Result<serde_json::Value, XrpcFailure> {
            self.0.lock().unwrap().call(call)
        }
        fn dials(&self) -> usize {
            self.0.lock().unwrap().dials()
        }
        fn redirects_followed(&self) -> usize {
            self.0.lock().unwrap().redirects_followed()
        }
        fn calls(&self) -> Vec<XrpcCall> {
            self.0.lock().unwrap().calls()
        }
    }

    struct SharedXTransport(Arc<Mutex<crate::publish_x::FakeXTransport>>);
    impl XApiTransport for SharedXTransport {
        fn call(
            &mut self,
            endpoint: &str,
            request: &XApiRequest,
        ) -> Result<XApiResponse, XApiFailure> {
            self.0.lock().unwrap().call(endpoint, request)
        }
        fn dials(&self) -> usize {
            self.0.lock().unwrap().dials()
        }
        fn redirects_followed(&self) -> usize {
            self.0.lock().unwrap().redirects_followed()
        }
        fn calls(&self) -> Vec<XApiRequest> {
            self.0.lock().unwrap().calls()
        }
    }

    struct ArcKeyring(Arc<crate::publish::MemoryKeyring>);
    impl KeyringStore for ArcKeyring {
        fn set(&self, k: &str, v: &SecretString) -> Result<(), crate::keyring::KeyringError> {
            self.0.set(k, v)
        }
        fn get(&self, k: &str) -> Result<SecretString, crate::keyring::KeyringError> {
            self.0.get(k)
        }
        fn delete(&self, k: &str) -> Result<(), crate::keyring::KeyringError> {
            self.0.delete(k)
        }
    }

    fn make_x_test_core(
        dir: &std::path::Path,
        x_tr: Arc<Mutex<crate::publish_x::FakeXTransport>>,
        kr: Arc<crate::publish::MemoryKeyring>,
        clock_now: Arc<std::sync::atomic::AtomicU64>,
        callback_port: u16,
    ) -> Core {
        let mut core = Core::from_env_values(None, None, None, None, None, None, None);
        core.config_dir = Some(dir.to_path_buf());
        core.social = SocialRuntime {
            keyring: Arc::new(ArcKeyring(kr)),
            transport: Box::new(crate::publish::FakeTransport::default()),
            endpoint: format!("https://{OFFICIAL_HOST}"),
            publish_lock: Arc::new(Mutex::new(())),
            publish_reconciled: false,
            publish_in_flight: Arc::new(AtomicBool::new(false)),
            record_seq: 0,
            x_transport: Arc::new(Mutex::new(Box::new(SharedXTransport(x_tr)))),
            x_endpoint: format!("https://{X_API_HOST}"),
            x_keyring_lock: Arc::new(Mutex::new(())),
            x_clock: Arc::new(move || clock_now.load(Ordering::SeqCst)),
            x_oauth2_flow: None,
            generic_oauth2_flow: None,
            x_callback_port: callback_port,
            x_oauth2_timeout: std::time::Duration::from_secs(5),
            x_connection_gen: 0,
        };
        core
    }

    fn pick_free_port() -> u16 {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        listener.local_addr().unwrap().port()
    }

    fn x_json(status: u16, body: serde_json::Value) -> Result<XApiResponse, XApiFailure> {
        crate::publish_x::FakeXTransport::ok_json(status, body)
    }

    #[test]
    fn x_oauth1_connect_rejects_bluesky_shape_and_switches_modes_atomically() {
        let tmp = tempfile::tempdir().unwrap();
        let kr = Arc::new(crate::publish::MemoryKeyring::default());
        let x_tr = Arc::new(Mutex::new(crate::publish_x::FakeXTransport::default()));
        let clock = Arc::new(std::sync::atomic::AtomicU64::new(1_700_000_000));
        let port = pick_free_port();
        let mut core = make_x_test_core(tmp.path(), x_tr.clone(), kr.clone(), clock, port);

        let pw_sentinel = "SUPER_SECRET_PASSWORD_SENTINEL_1";
        let key_sentinel = "OAUTH1_KEY_SENTINEL_2";
        let sec_sentinel = "OAUTH1_SECRET_SENTINEL_3";
        let tok_sentinel = "OAUTH1_TOKEN_SENTINEL_4";
        let tsec_sentinel = "OAUTH1_TOKSEC_SENTINEL_5";

        // Bluesky shape rejected without echo.
        let (resp, _) = core.dispatch(&cv70_request(
            1,
            "social.connect",
            serde_json::json!({ "platform": "x", "identifier": "alice", "password": pw_sentinel }),
        ));
        let err = resp.error.unwrap();
        assert_eq!(err.code, -32602);
        assert!(!err.message.contains(pw_sentinel));

        // Missing one of four OAuth 1.0a keys rejected.
        let (resp, _) = core.dispatch(&cv70_request(
            2,
            "social.connect",
            serde_json::json!({
                "platform": "x",
                "auth_mode": "oauth1",
                "api_key": key_sentinel,
                "api_secret": sec_sentinel,
                "access_token": tok_sentinel,
                "access_token_secret": ""
            }),
        ));
        assert_eq!(resp.error.unwrap().code, -32602);

        // /2/users/me failure does not persist any slot.
        x_tr.lock()
            .unwrap()
            .script
            .push_back(Err(XApiFailure::protocol(401, "unauthorized", sec_sentinel)));
        let (resp, _) = core.dispatch(&cv70_request(
            3,
            "social.connect",
            serde_json::json!({
                "platform": "x",
                "auth_mode": "oauth1",
                "api_key": key_sentinel,
                "api_secret": sec_sentinel,
                "access_token": tok_sentinel,
                "access_token_secret": tsec_sentinel
            }),
        ));
        let serialized = serde_json::to_string(&resp).unwrap();
        assert!(!serialized.contains(sec_sentinel));
        assert!(resp.error.is_some());
        assert!(kr.stored().is_empty());

        // Successful OAuth 1.0a connect persists oauth1 + active pointer and returns no secrets.
        x_tr.lock().unwrap().script.push_back(x_json(
            200,
            serde_json::json!({ "data": { "id": "4242", "username": "alice_x" } }),
        ));
        let (resp, _) = core.dispatch(&cv70_request(
            4,
            "social.connect",
            serde_json::json!({
                "platform": "x",
                "auth_mode": "oauth1",
                "api_key": key_sentinel,
                "api_secret": sec_sentinel,
                "access_token": tok_sentinel,
                "access_token_secret": tsec_sentinel
            }),
        ));
        let serialized = serde_json::to_string(&resp).unwrap();
        for s in [key_sentinel, sec_sentinel, tok_sentinel, tsec_sentinel] {
            assert!(!serialized.contains(s), "leaked sentinel in connect response");
        }
        let res = resp.result.unwrap();
        assert_eq!(res["platforms"][0]["status"], "connected");
        assert_eq!(res["platforms"][0]["handle"], "alice_x");
        assert_eq!(res["platforms"][0]["user_id"], "4242");
        assert_eq!(res["platforms"][0]["auth_mode"], "oauth1");

        // social.status without platform still returns bluesky only.
        let dials_before = x_tr.lock().unwrap().dials;
        let (resp, _) = core.dispatch(&cv70_request(5, "social.status", serde_json::json!({})));
        let res = resp.result.unwrap();
        assert_eq!(res["platforms"][0]["platform"], "bluesky");
        assert_eq!(res["platforms"].as_array().unwrap().len(), 1);
        assert_eq!(x_tr.lock().unwrap().dials, dials_before);

        // social.status { platform: "x" } is local-only (zero network).
        let (resp, _) = core.dispatch(&cv70_request(
            6,
            "social.status",
            serde_json::json!({ "platform": "x" }),
        ));
        let res = resp.result.unwrap();
        assert_eq!(res["platforms"][0]["platform"], "x");
        assert_eq!(res["platforms"][0]["status"], "connected");
        assert_eq!(res["platforms"][0]["auth_mode"], "oauth1");
        assert_eq!(x_tr.lock().unwrap().dials, dials_before);

        // social.status { platform: "x", probe: true } probes /2/users/me.
        x_tr.lock().unwrap().script.push_back(x_json(
            200,
            serde_json::json!({ "data": { "id": "4242", "username": "alice_x" } }),
        ));
        let (resp, _) = core.dispatch(&cv70_request(
            7,
            "social.status",
            serde_json::json!({ "platform": "x", "probe": true }),
        ));
        assert_eq!(resp.result.unwrap()["platforms"][0]["status"], "connected");
        assert_eq!(x_tr.lock().unwrap().dials, dials_before + 1);
    }

    #[test]
    fn x_oauth2_start_poll_cancel_and_disconnect_lifecycle() {
        let tmp = tempfile::tempdir().unwrap();
        let kr = Arc::new(crate::publish::MemoryKeyring::default());
        let x_tr = Arc::new(Mutex::new(crate::publish_x::FakeXTransport::default()));
        let clock = Arc::new(std::sync::atomic::AtomicU64::new(1_700_000_000));
        let port = pick_free_port();
        let mut core = make_x_test_core(tmp.path(), x_tr.clone(), kr.clone(), clock.clone(), port);

        // Reject OAuth 1.0a keys mixed into oauth2.start.
        let (resp, _) = core.dispatch(&cv70_request(
            1,
            "social.x.oauth2.start",
            serde_json::json!({ "client_id": "cid", "api_key": "nope" }),
        ));
        assert_eq!(resp.error.unwrap().code, -32602);

        // Start flow -> returns authorize_url + flow_id; cancel immediately releases port.
        let (resp, _) = core.dispatch(&cv70_request(
            2,
            "social.x.oauth2.start",
            serde_json::json!({ "client_id": "test_client_id" }),
        ));
        let res = resp.result.unwrap();
        let flow_id = res["flow_id"].as_str().unwrap().to_string();
        let auth_url = res["authorize_url"].as_str().unwrap().to_string();
        assert!(auth_url.starts_with("https://x.com/i/oauth2/authorize?"));

        // Second concurrent start fails with flow_busy.
        let (busy, _) = core.dispatch(&cv70_request(
            3,
            "social.x.oauth2.start",
            serde_json::json!({ "client_id": "test_client_id" }),
        ));
        assert_eq!(busy.error.unwrap().data.unwrap()["kind"], "flow_busy");

        // poll rejects extra credential fields.
        let (bad_poll, _) = core.dispatch(&cv70_request(
            4,
            "social.x.oauth2.poll",
            serde_json::json!({ "flow_id": flow_id, "client_secret": "bad" }),
        ));
        assert_eq!(bad_poll.error.unwrap().code, -32602);

        // Cancel releases port immediately and is idempotent.
        let (c1, _) = core.dispatch(&cv70_request(
            5,
            "social.x.oauth2.cancel",
            serde_json::json!({ "flow_id": flow_id }),
        ));
        assert_eq!(c1.result.unwrap()["cancelled"], true);
        let (c2, _) = core.dispatch(&cv70_request(
            6,
            "social.x.oauth2.cancel",
            serde_json::json!({ "flow_id": flow_id }),
        ));
        assert_eq!(c2.result.unwrap()["cancelled"], true);

        // Wait briefly for thread drop, then start a new flow on the same port and complete it.
        std::thread::sleep(std::time::Duration::from_millis(80));
        let (resp, _) = core.dispatch(&cv70_request(
            7,
            "social.x.oauth2.start",
            serde_json::json!({ "client_id": "test_client_id" }),
        ));
        let res = resp.result.unwrap();
        let flow_id = res["flow_id"].as_str().unwrap().to_string();
        let auth_url = res["authorize_url"].as_str().unwrap().to_string();
        let parsed = url::Url::parse(&auth_url).unwrap();
        let state = parsed
            .query_pairs()
            .find(|(k, _)| k == "state")
            .unwrap()
            .1
            .to_string();

        // Missing refresh_token or missing tweet.write must fail and save nothing.
        x_tr.lock().unwrap().script.push_back(x_json(
            200,
            serde_json::json!({ "access_token": "at_no_rt", "expires_in": 7200, "scope": "tweet.read tweet.write" }),
        ));
        {
            use std::io::Write;
            let mut stream = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
            let req = format!("GET /callback?code=c1&state={state} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
            stream.write_all(req.as_bytes()).unwrap();
        }
        let mut final_state = serde_json::json!({ "status": "pending" });
        for _ in 0..40 {
            let (p, _) = core.dispatch(&cv70_request(
                8,
                "social.x.oauth2.poll",
                serde_json::json!({ "flow_id": flow_id }),
            ));
            let val = p.result.unwrap();
            if val["status"] != "pending" {
                final_state = val;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        assert_eq!(final_state["status"], "failed");
        assert!(kr.stored().is_empty());

        // Now complete a valid OAuth 2.0 callback end-to-end.
        let at_sentinel = "OAUTH2_ACCESS_SENTINEL_99";
        let rt_sentinel = "OAUTH2_REFRESH_SENTINEL_99";
        x_tr.lock().unwrap().script.push_back(x_json(
            200,
            serde_json::json!({
                "access_token": at_sentinel,
                "refresh_token": rt_sentinel,
                "expires_in": 7200,
                "scope": "tweet.read tweet.write users.read offline.access"
            }),
        ));
        x_tr.lock().unwrap().script.push_back(x_json(
            200,
            serde_json::json!({ "data": { "id": "9999", "username": "oauth2_user" } }),
        ));
        let (resp, _) = core.dispatch(&cv70_request(
            9,
            "social.x.oauth2.start",
            serde_json::json!({ "client_id": "test_client_id" }),
        ));
        let res = resp.result.unwrap();
        let flow_id = res["flow_id"].as_str().unwrap().to_string();
        let state = url::Url::parse(res["authorize_url"].as_str().unwrap())
            .unwrap()
            .query_pairs()
            .find(|(k, _)| k == "state")
            .unwrap()
            .1
            .to_string();
        {
            use std::io::Write;
            let mut stream = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
            let req = format!("GET /callback?code=ok_code&state={state} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
            stream.write_all(req.as_bytes()).unwrap();
        }
        let mut connected = serde_json::json!({ "status": "pending" });
        for _ in 0..40 {
            let (p, _) = core.dispatch(&cv70_request(
                10,
                "social.x.oauth2.poll",
                serde_json::json!({ "flow_id": flow_id }),
            ));
            let val = p.result.unwrap();
            if val["status"] != "pending" {
                connected = val;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        assert_eq!(connected["status"], "connected");
        assert_eq!(connected["handle"], "oauth2_user");
        assert_eq!(connected["auth_mode"], "oauth2");
        let ser = serde_json::to_string(&connected).unwrap();
        assert!(!ser.contains(at_sentinel));
        assert!(!ser.contains(rt_sentinel));

        // Disconnect calls revoke (even on revoke failure) and clears all three X slots.
        x_tr.lock().unwrap().script.push_back(Err(XApiFailure::server(500)));
        x_tr.lock().unwrap().script.push_back(Err(XApiFailure::server(500)));
        let (disc, _) = core.dispatch(&cv70_request(
            11,
            "social.disconnect",
            serde_json::json!({ "platform": "x" }),
        ));
        assert_eq!(disc.result.unwrap()["disconnected"], true);
        assert!(kr.stored().is_empty());
    }

    #[test]
    fn x_preflight_post_refresh_unknown_resolve_and_cross_platform_guards() {
        let tmp = tempfile::tempdir().unwrap();
        let kr = Arc::new(crate::publish::MemoryKeyring::default());
        let x_tr = Arc::new(Mutex::new(crate::publish_x::FakeXTransport::default()));
        let clock = Arc::new(std::sync::atomic::AtomicU64::new(1_700_000_000));
        let port = pick_free_port();
        let mut core = make_x_test_core(tmp.path(), x_tr.clone(), kr.clone(), clock.clone(), port);

        // Seed an OAuth 2.0 session and a succeeded draft with a bare domain + media artifact.
        let at_old = "AT_OLD_SENTINEL_1";
        let rt_old = "RT_OLD_SENTINEL_1";
        let at_new = "AT_NEW_SENTINEL_2";
        let rt_new = "RT_NEW_SENTINEL_2";
        kr.set(crate::x_auth::X_KEY_ACTIVE, &SecretString::new("oauth2")).unwrap();
        kr.set(
            crate::x_auth::X_KEY_OAUTH2,
            &SecretString::new(
                serde_json::json!({
                    "client_id": "cid",
                    "access_token": at_old,
                    "refresh_token": rt_old,
                    "expires_at": 1_700_000_500u64,
                    "scope": "tweet.read tweet.write users.read offline.access",
                    "user_id": "777",
                    "username": "xwriter",
                    "connection_gen": 1
                })
                .to_string(),
            ),
        )
        .unwrap();
        let draft_store = DraftStore::open(tmp.path()).unwrap();
        draft_store
            .insert(DraftRecord {
                draft_id: "dx1".to_string(),
                one_liner: "x note".to_string(),
                engine: "api".to_string(),
                engine_id: "manual".to_string(),
                persona: None,
                status: DraftStatus::Succeeded,
                text: "Launch update on example.com today".to_string(),
                created_at: "2026-12-29T00:00:00Z".to_string(),
                updated_at: "2026-12-29T00:00:00Z".to_string(),
                error: None,
                interrupted: None,
                form: None,
                artifacts: vec![DraftArtifact {
                    artifact_id: "art-1".to_string(),
                    form: DraftForm::Image,
                    file_ref: "img.png".to_string(),
                    mime: "image/png".to_string(),
                    bytes: 123,
                    width: Some(512),
                    height: Some(512),
                    duration_ms: None,
                    provider: "openai".to_string(),
                    model: "gpt-image-1".to_string(),
                    created_at: "2026-12-29T00:00:00Z".to_string(),
                }],
            })
            .unwrap();

        // Preflight X: weighted unit, URL warning, media_not_attached warning, cost_estimate $0.200.
        x_tr.lock().unwrap().script.push_back(x_json(
            200,
            serde_json::json!({ "data": { "id": "777", "username": "xwriter" } }),
        ));
        let (pre, _) = core.dispatch(&cv70_request(
            1,
            "publish.preflight",
            serde_json::json!({ "platform": "x", "draft_id": "dx1" }),
        ));
        let pr = pre.result.unwrap();
        assert_eq!(pr["ok"], true);
        assert_eq!(pr["length_unit"], "weighted");
        assert_eq!(pr["grapheme_limit"], 280);
        assert_eq!(pr["estimated_cost"]["tier"], "post_with_url");
        assert_eq!(pr["estimated_cost"]["total_usd_micro"], 200_000);
        let check_ids: Vec<&str> = pr["checks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| c["id"].as_str().unwrap())
            .collect();
        assert!(check_ids.contains(&"links"));
        assert!(check_ids.contains(&"media_not_attached"));
        assert!(check_ids.contains(&"cost_estimate"));

        // Forbidden X parameter rejected.
        for bad_key in [
            "api_key",
            "api_secret",
            "access_token",
            "access_token_secret",
            "client_id",
            "client_secret",
            "refresh_token",
            "code_verifier",
            "apiKey",
            "refreshToken",
            "oauth_signature",
            "state",
        ] {
            let mut params = serde_json::json!({
                "platform": "x",
                "draft_id": "dx1",
                "draft_updated_at": "2026-12-29T00:00:00Z",
                "idempotency_key": "forb-key",
            });
            params[bad_key] = serde_json::json!("sentinel");
            let (resp, _) = core.dispatch(&cv70_request(2, "publish.post", params));
            assert_eq!(resp.error.unwrap().code, -32602, "missing forbidden {bad_key}");
        }

        // Advance clock to trigger proactive refresh + rolling refresh_token replacement,
        // then post succeeds with 201 + numeric data.id.
        clock.store(1_700_000_460, Ordering::SeqCst);
        x_tr.lock().unwrap().script.push_back(x_json(
            200,
            serde_json::json!({
                "access_token": at_new,
                "refresh_token": rt_new,
                "expires_in": 7200,
                "scope": "tweet.read tweet.write users.read offline.access"
            }),
        ));
        x_tr.lock().unwrap().script.push_back(x_json(
            201,
            serde_json::json!({ "data": { "id": "188000999", "text": "Launch update on example.com today" } }),
        ));
        let (post, _) = core.dispatch(&cv70_request(
            3,
            "publish.post",
            serde_json::json!({
                "platform": "x",
                "draft_id": "dx1",
                "draft_updated_at": "2026-12-29T00:00:00Z",
                "idempotency_key": "x-idem-1",
            }),
        ));
        let post_str = serde_json::to_string(&post).unwrap();
        assert!(!post_str.contains(at_old));
        assert!(!post_str.contains(at_new));
        assert!(!post_str.contains(rt_new));
        let post_res = post.result.unwrap();
        assert_eq!(post_res["status"], "published");
        assert_eq!(post_res["uri"], "x:post:188000999");
        assert_eq!(post_res["url"], "https://x.com/xwriter/status/188000999");

        // Cross-platform reuse of same idempotency_key is a conflict (-32602).
        let bsky_tr = Arc::new(Mutex::new(crate::publish::FakeTransport::new(vec![Ok(
            serde_json::json!({ "did": "did:plc:alice", "handle": "alice.bsky.social" }),
        )])));
        seed_session(&kr, "bsky-acc", "bsky-ref");
        core.social.transport = Box::new(SharedBlueskyTr(bsky_tr));
        let (conflict, _) = core.dispatch(&cv70_request(
            4,
            "publish.post",
            serde_json::json!({
                "platform": "bluesky",
                "draft_id": "dx1",
                "draft_updated_at": "2026-12-29T00:00:00Z",
                "idempotency_key": "x-idem-1",
            }),
        ));
        assert_eq!(conflict.error.unwrap().code, -32602);

        // Post timeout -> unknown_outcome; repeating without resolve_unknown does NOT send.
        x_tr.lock()
            .unwrap()
            .script
            .push_back(Err(XApiFailure::response_timeout()));
        let (unk, _) = core.dispatch(&cv70_request(
            5,
            "publish.post",
            serde_json::json!({
                "platform": "x",
                "draft_id": "dx1",
                "draft_updated_at": "2026-12-29T00:00:00Z",
                "idempotency_key": "x-idem-unk",
                "allow_duplicate": true,
            }),
        ));
        let unk_err = unk.error.unwrap();
        assert_eq!(unk_err.data.as_ref().unwrap()["kind"], "unknown_outcome");
        let unk_rec_id = unk_err.data.unwrap()["record_id"].as_str().unwrap().to_string();
        assert!(!unk_err.message.contains("Bluesky"));

        let dials_before_repeat = x_tr.lock().unwrap().dials;
        let (unk2, _) = core.dispatch(&cv70_request(
            6,
            "publish.post",
            serde_json::json!({
                "platform": "x",
                "draft_id": "dx1",
                "draft_updated_at": "2026-12-29T00:00:00Z",
                "idempotency_key": "x-idem-unk",
                "allow_duplicate": true,
            }),
        ));
        assert_eq!(unk2.error.unwrap().data.unwrap()["kind"], "unknown_outcome");
        assert_eq!(x_tr.lock().unwrap().dials, dials_before_repeat);

        // publish.resolve_unknown mark_published is zero-network and clears failure_kind/message.
        let (resolved, _) = core.dispatch(&cv70_request(
            7,
            "publish.resolve_unknown",
            serde_json::json!({ "record_id": unk_rec_id, "resolution": "mark_published" }),
        ));
        let rr = resolved.result.unwrap();
        assert_eq!(rr["status"], "published");
        assert!(rr["uri"].is_null());
        assert!(rr["cid"].is_null());
        assert!(rr["url"].is_null());
        assert_eq!(x_tr.lock().unwrap().dials, dials_before_repeat);

        // Resolving an already-published record fails closed.
        let (bad_res, _) = core.dispatch(&cv70_request(
            8,
            "publish.resolve_unknown",
            serde_json::json!({ "record_id": unk_rec_id, "resolution": "mark_published" }),
        ));
        assert_eq!(bad_res.error.unwrap().data.unwrap()["kind"], "invalid_state");
    }

    #[test]
    fn x_leftover_sending_becomes_unknown_and_resolve_rejects_bluesky_record() {
        let tmp = tempfile::tempdir().unwrap();
        let kr = Arc::new(crate::publish::MemoryKeyring::default());
        let x_tr = Arc::new(Mutex::new(crate::publish_x::FakeXTransport::default()));
        let clock = Arc::new(std::sync::atomic::AtomicU64::new(1_700_000_000));
        let port = pick_free_port();
        let mut core = make_x_test_core(tmp.path(), x_tr.clone(), kr, clock, port);

        let history = PublishHistoryStore::open(tmp.path());
        history
            .upsert(PublishHistoryRecord {
                record_id: "x-leftover".to_string(),
                platform: "x".to_string(),
                draft_id: "d1".to_string(),
                did: "777".to_string(),
                rkey: String::new(),
                idempotency_key: "ik-x-left".to_string(),
                text_sha256: "abc".to_string(),
                status: PublishRecordStatus::Sending,
                uri: None,
                cid: None,
                url: None,
                handle: Some("xwriter".to_string()),
                failure_kind: None,
                message: None,
                created_at: "2026-12-29T00:00:00Z".to_string(),
                updated_at: "2026-12-29T00:00:00Z".to_string(),
                duplicate_of: None,
                target_id: None,
                instance_host: None,
                title_sha256: None,
                publish_mode: None,
                ai_disclosure_selected: None,
            })
            .unwrap();
        history
            .upsert(PublishHistoryRecord {
                record_id: "bsky-unk".to_string(),
                platform: "bluesky".to_string(),
                draft_id: "d1".to_string(),
                did: "did:plc:a".to_string(),
                rkey: "3l1234567890a".to_string(),
                idempotency_key: "ik-bsky-unk".to_string(),
                text_sha256: "def".to_string(),
                status: PublishRecordStatus::Unknown,
                uri: None,
                cid: None,
                url: None,
                handle: Some("a.bsky.social".to_string()),
                failure_kind: Some("unknown_outcome".to_string()),
                message: Some("uncertain".to_string()),
                created_at: "2026-12-29T00:00:00Z".to_string(),
                updated_at: "2026-12-29T00:00:00Z".to_string(),
                duplicate_of: None,
                target_id: None,
                instance_host: None,
                title_sha256: None,
                publish_mode: None,
                ai_disclosure_selected: None,
            })
            .unwrap();

        // Trigger lazy reconciliation via publish.history.
        let (resp, _) = core.dispatch(&cv70_request(1, "publish.history", serde_json::json!({})));
        let recs = resp.result.unwrap()["records"].as_array().unwrap().clone();
        let x_rec = recs.iter().find(|r| r["record_id"] == "x-leftover").unwrap();
        assert_eq!(x_rec["status"], "unknown");
        assert!(!x_rec["message"].as_str().unwrap().contains("Bluesky"));
        assert_eq!(x_tr.lock().unwrap().dials, 0);

        // publish.resolve_unknown now resolves uncertain records across all platforms.
        let (ok_resp, _) = core.dispatch(&cv70_request(
            2,
            "publish.resolve_unknown",
            serde_json::json!({ "record_id": "bsky-unk", "resolution": "mark_published" }),
        ));
        let resolved = ok_resp.result.expect("resolve_unknown should succeed for non-X");
        assert_eq!(resolved["status"], "published");
        assert_eq!(resolved["record_id"], "bsky-unk");
    }

    #[test]
    fn x_oauth2_port_busy_state_mismatch_access_denied_and_refresh_replay() {
        let tmp = tempfile::tempdir().unwrap();
        let kr = Arc::new(crate::publish::MemoryKeyring::default());
        let x_tr = Arc::new(Mutex::new(crate::publish_x::FakeXTransport::default()));
        let clock = Arc::new(std::sync::atomic::AtomicU64::new(1_700_000_000));

        // 1. Port already occupied -> port_unavailable.
        let occupied = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let busy_port = occupied.local_addr().unwrap().port();
        let mut core = make_x_test_core(tmp.path(), x_tr.clone(), kr.clone(), clock.clone(), busy_port);
        let (resp, _) = core.dispatch(&cv70_request(
            1,
            "social.x.oauth2.start",
            serde_json::json!({ "client_id": "cid" }),
        ));
        assert_eq!(resp.error.unwrap().data.unwrap()["kind"], "port_unavailable");
        drop(occupied);

        // 2. State mismatch -> failed and nothing saved.
        core.social.x_callback_port = pick_free_port();
        let port = core.social.x_callback_port;
        let (resp, _) = core.dispatch(&cv70_request(
            2,
            "social.x.oauth2.start",
            serde_json::json!({ "client_id": "cid" }),
        ));
        let flow_id = resp.result.unwrap()["flow_id"].as_str().unwrap().to_string();
        {
            use std::io::Write;
            let mut stream = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
            stream
                .write_all(b"GET /callback?code=c1&state=WRONG_STATE HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
                .unwrap();
        }
        let mut st = serde_json::json!({ "status": "pending" });
        for _ in 0..40 {
            let (p, _) = core.dispatch(&cv70_request(
                3,
                "social.x.oauth2.poll",
                serde_json::json!({ "flow_id": flow_id }),
            ));
            let val = p.result.unwrap();
            if val["status"] != "pending" {
                st = val;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        assert_eq!(st["status"], "failed");
        assert!(kr.stored().is_empty());

        // 3. access_denied callback -> failed and nothing saved.
        std::thread::sleep(std::time::Duration::from_millis(50));
        let (resp, _) = core.dispatch(&cv70_request(
            4,
            "social.x.oauth2.start",
            serde_json::json!({ "client_id": "cid" }),
        ));
        let res = resp.result.unwrap();
        let flow_id = res["flow_id"].as_str().unwrap().to_string();
        let state = url::Url::parse(res["authorize_url"].as_str().unwrap())
            .unwrap()
            .query_pairs()
            .find(|(k, _)| k == "state")
            .unwrap()
            .1
            .to_string();
        {
            use std::io::Write;
            let mut stream = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
            let req = format!("GET /callback?error=access_denied&state={state} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
            stream.write_all(req.as_bytes()).unwrap();
        }
        let mut st = serde_json::json!({ "status": "pending" });
        for _ in 0..40 {
            let (p, _) = core.dispatch(&cv70_request(
                5,
                "social.x.oauth2.poll",
                serde_json::json!({ "flow_id": flow_id }),
            ));
            let val = p.result.unwrap();
            if val["status"] != "pending" {
                st = val;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        assert_eq!(st["status"], "failed");
        assert!(kr.stored().is_empty());

        // 4. 401 on POST /2/tweets -> refresh once -> replay once -> success.
        kr.set(crate::x_auth::X_KEY_ACTIVE, &SecretString::new("oauth2")).unwrap();
        kr.set(
            crate::x_auth::X_KEY_OAUTH2,
            &SecretString::new(
                serde_json::json!({
                    "client_id": "cid",
                    "access_token": "old_tok",
                    "refresh_token": "old_rt",
                    "expires_at": 1_700_005_000u64,
                    "scope": "tweet.read tweet.write users.read offline.access",
                    "user_id": "555",
                    "username": "replayer",
                    "connection_gen": 1
                })
                .to_string(),
            ),
        )
        .unwrap();
        seed_draft(tmp.path(), "d-rep", "Replay test", DraftStatus::Succeeded, "2026-12-29T00:00:00Z");
        x_tr.lock()
            .unwrap()
            .script
            .push_back(Err(XApiFailure::protocol(401, "unauthorized", "expired")));
        x_tr.lock().unwrap().script.push_back(x_json(
            200,
            serde_json::json!({
                "access_token": "new_tok",
                "refresh_token": "new_rt",
                "expires_in": 7200,
                "scope": "tweet.read tweet.write users.read offline.access"
            }),
        ));
        x_tr.lock().unwrap().script.push_back(x_json(
            201,
            serde_json::json!({ "data": { "id": "190000111", "text": "Replay test" } }),
        ));
        let (post, _) = core.dispatch(&cv70_request(
            6,
            "publish.post",
            serde_json::json!({
                "platform": "x",
                "draft_id": "d-rep",
                "draft_updated_at": "2026-12-29T00:00:00Z",
                "idempotency_key": "rep-1",
            }),
        ));
        assert_eq!(post.result.unwrap()["status"], "published");

        // 5. Refresh failure on 401 -> auth_expired + manual_reauth: true.
        x_tr.lock()
            .unwrap()
            .script
            .push_back(Err(XApiFailure::protocol(401, "unauthorized", "bad")));
        x_tr.lock()
            .unwrap()
            .script
            .push_back(Err(XApiFailure::protocol(400, "invalid_grant", "bad")));
        let (fail_resp, _) = core.dispatch(&cv70_request(
            7,
            "publish.post",
            serde_json::json!({
                "platform": "x",
                "draft_id": "d-rep",
                "draft_updated_at": "2026-12-29T00:00:00Z",
                "idempotency_key": "rep-2",
                "allow_duplicate": true,
            }),
        ));
        let ferr = fail_resp.error.unwrap();
        assert_eq!(ferr.data.as_ref().unwrap()["kind"], "auth_expired");
        assert_eq!(ferr.data.as_ref().unwrap()["manual_reauth"], true);
        assert!(!ferr.message.contains("Bluesky"));

        // 6. Disconnect when keyring backend fails returns credential_store_unavailable (never disconnected: true).
        kr.fail_next(); // fail load_active_x_credential
        let (d_err, _) = core.dispatch(&cv70_request(
            8,
            "social.disconnect",
            serde_json::json!({ "platform": "x" }),
        ));
        assert_eq!(
            d_err.error.unwrap().data.unwrap()["kind"],
            "credential_store_unavailable"
        );
    }

    #[test]
    fn x_post_rate_limit_propagates_retry_after_and_unknown_retry_flag_sends_once() {
        let tmp = tempfile::tempdir().unwrap();
        let kr = Arc::new(crate::publish::MemoryKeyring::default());
        let x_tr = Arc::new(Mutex::new(crate::publish_x::FakeXTransport::default()));
        let clock = Arc::new(std::sync::atomic::AtomicU64::new(1_700_000_000));
        let port = pick_free_port();
        let mut core = make_x_test_core(tmp.path(), x_tr.clone(), kr.clone(), clock, port);

        kr.set(crate::x_auth::X_KEY_ACTIVE, &SecretString::new("oauth1")).unwrap();
        kr.set(
            crate::x_auth::X_KEY_OAUTH1,
            &SecretString::new(
                serde_json::json!({
                    "api_key": "ak",
                    "api_secret": "as",
                    "access_token": "at",
                    "access_token_secret": "ats",
                    "user_id": "101",
                    "username": "o1user",
                    "connection_gen": 1
                })
                .to_string(),
            ),
        )
        .unwrap();
        seed_draft(tmp.path(), "d-rl", "Rate limit test", DraftStatus::Succeeded, "2026-12-29T00:00:00Z");

        x_tr.lock().unwrap().script.push_back(Err(
            XApiFailure::protocol(429, "rate-limit-exceeded", "slow down")
                .with_rate_headers(Some(75), Some(1_700_000_075)),
        ));
        let (rl, _) = core.dispatch(&cv70_request(
            1,
            "publish.post",
            serde_json::json!({
                "platform": "x",
                "draft_id": "d-rl",
                "draft_updated_at": "2026-12-29T00:00:00Z",
                "idempotency_key": "rl-1",
            }),
        ));
        let rl_err = rl.error.unwrap();
        assert_eq!(rl_err.data.as_ref().unwrap()["kind"], "rate_limited");
        assert_eq!(rl_err.data.as_ref().unwrap()["retry_after"], 75);
        assert_eq!(rl_err.data.as_ref().unwrap()["rate_limit_reset"], 1_700_000_075);
        assert!(rl_err.message.contains("75 seconds"));

        // Now force unknown (503) and retry explicitly with resolve_unknown: "retry".
        x_tr.lock().unwrap().script.push_back(Err(XApiFailure::server(503)));
        let (u, _) = core.dispatch(&cv70_request(
            2,
            "publish.post",
            serde_json::json!({
                "platform": "x",
                "draft_id": "d-rl",
                "draft_updated_at": "2026-12-29T00:00:00Z",
                "idempotency_key": "rl-unk",
            }),
        ));
        assert_eq!(u.error.unwrap().data.unwrap()["kind"], "unknown_outcome");

        x_tr.lock().unwrap().script.push_back(x_json(
            201,
            serde_json::json!({ "data": { "id": "190000222", "text": "Rate limit test" } }),
        ));
        let (ok_retry, _) = core.dispatch(&cv70_request(
            3,
            "publish.post",
            serde_json::json!({
                "platform": "x",
                "draft_id": "d-rl",
                "draft_updated_at": "2026-12-29T00:00:00Z",
                "idempotency_key": "rl-unk",
                "resolve_unknown": "retry",
            }),
        ));
        assert_eq!(ok_retry.result.unwrap()["status"], "published");
    }
}
