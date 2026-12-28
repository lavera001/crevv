//! CV-70 · video generation call boundary (SPEC-PLUGIN-RESIDUAL-001 §3, §4).
//!
//! Pure, provider-agnostic, and **offline by construction**: this module
//! validates requests, computes a cost decision, evaluates configuration
//! state, maintains an audit ledger, and defines a transport trait with a
//! fake in-memory implementation. No concrete provider transport is built
//! here — a real call requires an explicit authorization (A1–A7) that this
//! card does not have.
//!
//! Hard invariants (spec §6):
//! - I1: one entry, one key channel (host-owned), one cost double-limit.
//! - I2: model id comes only from the engine entry and never joins a file
//!   path or URL; it is validated here at the call face, not at config time.
//! - I3: `rendered:true` means a host-written file artifact, never a model
//!   direct link — the ledger is the evidence side of that claim.
//! - I4: missing model / key / over-cost => explicit reject, zero egress,
//!   no half node.
//!
//! AC-M-4: this file contains **no concrete vendor model constant** and no
//! key literal. The sentinel values used by tests live in the test file and
//! are fake values.

use std::fmt;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

/// Host-side single-call budget (10 minutes). Client adds `CLIENT_GRACE_MS`.
pub const VIDEO_GEN_BUDGET_MS: u64 = 600_000;
pub const CLIENT_GRACE_MS: u64 = 30_000;
/// Hard *shape* ceiling for `cost_cap_usd`; authorization may only lower it.
pub const COST_CAP_HARD_LIMIT: f64 = 5.00;
pub const MICRO_USD_PER_USD: u64 = 1_000_000;

// ---- domain error codes (spec §3.4, 12 codes, verbatim) --------------------

pub const ERR_INVALID_PARAMS: &str = "invalid_params";
pub const ERR_NO_MODEL: &str = "no_model";
pub const ERR_INVALID_MODEL_ID: &str = "invalid_model_id";
pub const ERR_NO_KEY: &str = "no_key";
pub const ERR_COST_CAP_EXCEEDED: &str = "cost_cap_exceeded";
pub const ERR_PROVIDER_4XX: &str = "provider_4xx";
pub const ERR_PROVIDER_429: &str = "provider_429";
pub const ERR_TIMEOUT: &str = "timeout";
pub const ERR_CANCELLED: &str = "cancelled";
pub const ERR_MISSING_ARTIFACT: &str = "missing_artifact";
pub const ERR_MISSING_VERSION: &str = "missing_version";
pub const ERR_INVALID_METADATA: &str = "invalid_metadata";

/// Domain failure. Carried in a JSON-RPC **result** `{ok:false, error_code,
/// message, ...}` (ADR-6), never in a JSON-RPC `error` object.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VideoGenError {
    pub code: &'static str,
    pub message: String,
    /// Machine-readable sub-reason, e.g. `price_unknown` / `engine_not_found`
    /// / `model_empty` / `key_missing`.
    pub reason: Option<String>,
}

impl VideoGenError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            reason: None,
        }
    }

    pub fn with_reason(
        code: &'static str,
        message: impl Into<String>,
        reason: impl Into<String>,
    ) -> Self {
        Self {
            code,
            message: message.into(),
            reason: Some(reason.into()),
        }
    }

    /// JSON result fragment for ADR-6 domain-error carriage.
    pub fn as_result(&self) -> serde_json::Value {
        let mut v = serde_json::json!({
            "ok": false,
            "error_code": self.code,
            "message": self.message,
        });
        if let Some(reason) = &self.reason {
            v["reason"] = serde_json::Value::String(reason.clone());
        }
        v
    }
}

impl fmt::Display for VideoGenError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match &self.reason {
            Some(reason) => write!(f, "{} ({}): {}", self.code, reason, self.message),
            None => write!(f, "{}: {}", self.code, self.message),
        }
    }
}

impl std::error::Error for VideoGenError {}

// ---- request shapes (closed whitelist, spec §3.2) -------------------------

fn is_valid_aspect(value: &str) -> bool {
    matches!(value, "16:9" | "9:16" | "1:1")
}

/// Aspect is a closed enum on the wire. Kept as a String at the transport
/// boundary so a bad value surfaces as `invalid_params` (not a serde error).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VideoGenRequest {
    pub source_node_id: String,
    pub prompt_source_node_id: String,
    pub prompt: String,
    /// An `engine_id`, **not** a model id (I2).
    pub model_ref: String,
    pub aspect: String,
    pub duration_s: u64,
    pub cost_cap_usd: f64,
    pub idempotency_key: String,
    #[serde(default)]
    pub confirm_unknown_price: bool,
}

/// Field names that must never appear in a generation call face (spec §3.2).
/// `base_url` / `model` / `model_id` here are *JSON field names*, not values;
/// carrying no vendor value keeps AC-M-4 clean.
const FORBIDDEN_CALL_FIELDS: [&str; 11] = [
    "api_key",
    "apiKey",
    "key",
    "token",
    "authorization",
    "secret",
    "base_url",
    "baseUrl",
    "model",
    "model_id",
    "n",
];

/// Fields that belong to the input face only; the params face must not carry
/// them (spec §3.2 "VideoGenParams 面另禁 …").
const INPUT_ONLY_FIELDS: [&str; 3] = ["source_node_id", "prompt_source_node_id", "prompt"];

const ALLOWED_FIELDS: [&str; 9] = [
    "source_node_id",
    "prompt_source_node_id",
    "prompt",
    "model_ref",
    "aspect",
    "duration_s",
    "cost_cap_usd",
    "idempotency_key",
    "confirm_unknown_price",
];

/// Reject a JSON object that carries key-shaped values even when the field
/// name is allowed. Mirrors `localSave.ts` `KEY_SHAPE_VALUE` (AC-V-4).
fn contains_key_shaped_value(value: &serde_json::Value) -> bool {
    fn walk(v: &serde_json::Value) -> bool {
        match v {
            serde_json::Value::String(s) => {
                s.starts_with("sk-") || s.starts_with("AIza")
            }
            serde_json::Value::Array(items) => items.iter().any(walk),
            serde_json::Value::Object(map) => map.values().any(walk),
            _ => false,
        }
    }
    walk(value)
}

/// Parse the RPC request body with a closed field set. Unknown fields,
/// forbidden names, and key-shaped values are all `invalid_params` with
/// **zero** egress (the caller never gets a transport).
pub fn parse_video_gen_request(
    value: &serde_json::Value,
) -> Result<VideoGenRequest, VideoGenError> {
    let map = value.as_object().ok_or_else(|| {
        VideoGenError::new(ERR_INVALID_PARAMS, "Request params must be a JSON object")
    })?;

    for key in map.keys() {
        if FORBIDDEN_CALL_FIELDS.contains(&key.as_str()) {
            return Err(VideoGenError::new(
                ERR_INVALID_PARAMS,
                format!("Forbidden field `{key}` is not allowed in generation calls"),
            ));
        }
        if !ALLOWED_FIELDS.contains(&key.as_str()) {
            return Err(VideoGenError::new(
                ERR_INVALID_PARAMS,
                format!("Field `{key}` is not in the closed allowlist"),
            ));
        }
    }
    if contains_key_shaped_value(value) {
        return Err(VideoGenError::new(
            ERR_INVALID_PARAMS,
            "Key-shaped strings are not allowed in generation calls",
        ));
    }

    let req: VideoGenRequest = serde_json::from_value(value.clone()).map_err(|err| {
        VideoGenError::new(
            ERR_INVALID_PARAMS,
            format!("Failed to deserialize request params: {err}"),
        )
    })?;
    validate_request(&req)?;
    Ok(req)
}

/// JSON shape check for the *params face* in isolation. Used by the client
/// mirror and by host-side tests to prove prompt/source ids cannot travel in
/// the params object (spec §3.2 second ban list).
pub fn validate_params_face(value: &serde_json::Value) -> Result<(), VideoGenError> {
    let map = value.as_object().ok_or_else(|| {
        VideoGenError::new(ERR_INVALID_PARAMS, "params must be a JSON object")
    })?;
    for key in map.keys() {
        if FORBIDDEN_CALL_FIELDS.contains(&key.as_str()) || INPUT_ONLY_FIELDS.contains(&key.as_str()) {
            return Err(VideoGenError::new(
                ERR_INVALID_PARAMS,
                format!("Forbidden field `{key}` in params"),
            ));
        }
        if !ALLOWED_FIELDS.contains(&key.as_str())
            || INPUT_ONLY_FIELDS.contains(&key.as_str())
        {
            return Err(VideoGenError::new(
                ERR_INVALID_PARAMS,
                format!("Unexpected field `{key}` in params"),
            ));
        }
    }
    Ok(())
}

/// Field-level validation of a parsed request (spec §3.2 table).
pub fn validate_request(req: &VideoGenRequest) -> Result<(), VideoGenError> {
    for (name, value) in [
        ("source_node_id", req.source_node_id.as_str()),
        ("prompt_source_node_id", req.prompt_source_node_id.as_str()),
        ("prompt", req.prompt.as_str()),
        ("model_ref", req.model_ref.as_str()),
        ("idempotency_key", req.idempotency_key.as_str()),
    ] {
        if value.trim().is_empty() {
            return Err(VideoGenError::new(
                ERR_INVALID_PARAMS,
                format!("`{name}` cannot be empty"),
            ));
        }
    }
    if !is_valid_aspect(&req.aspect) {
        return Err(VideoGenError::new(
            ERR_INVALID_PARAMS,
            "`aspect` must be one of 16:9 / 9:16 / 1:1",
        ));
    }
    if !(1..=30).contains(&req.duration_s) {
        return Err(VideoGenError::new(
            ERR_INVALID_PARAMS,
            "`duration_s` must be an integer between 1 and 30",
        ));
    }
    validate_cost_cap(req.cost_cap_usd)?;
    Ok(())
}

/// `cost_cap_usd` shape: a finite number in `0 < n <= 5.00`. `> 5.00` is
/// `invalid_params` (shape), distinct from `cost_cap_exceeded` (estimate).
pub fn validate_cost_cap(cap: f64) -> Result<(), VideoGenError> {
    if !cap.is_finite() || cap <= 0.0 || cap > COST_CAP_HARD_LIMIT {
        return Err(VideoGenError::new(
            ERR_INVALID_PARAMS,
            "`cost_cap_usd` must be a finite number with 0 < n <= 5.00",
        ));
    }
    Ok(())
}

// ---- model id validation (spec §4.2, provider-agnostic) ------------------

const PLACEHOLDER_MODEL_VALUES: [&str; 11] = [
    "user-configured",
    "placeholder",
    "changeme",
    "todo",
    "fixture",
    "mock",
    "dummy",
    "test",
    "none",
    "null",
    "undefined",
];

fn is_model_char(c: char, first: bool) -> bool {
    let ascii_alnum = c.is_ascii_alphanumeric();
    if first {
        return ascii_alnum || c == '@';
    }
    ascii_alnum || matches!(c, '.' | '_' | ':' | '/' | '@' | '+' | '-')
}

/// Validate a model id at the video call face only (config face stays free,
/// AC-M-7). Rules from spec §4.2: trimmed length 1..128, closed charset, no
/// `..`, no `://`, not both `@` and `:` (blocks `user:pass@host` shape), no
/// whitespace/control chars, and not a whole-value placeholder word.
pub fn validate_model_id(raw: &str) -> Result<(), VideoGenError> {
    let id = raw.trim();
    if id.is_empty() || id.chars().count() > 128 {
        return Err(VideoGenError::new(
            ERR_INVALID_MODEL_ID,
            "Model ID length must be 1..128",
        ));
    }
    let mut chars = id.chars();
    let first = chars.next().expect("non-empty");
    if !is_model_char(first, true) {
        return Err(VideoGenError::new(
            ERR_INVALID_MODEL_ID,
            format!("Invalid leading character in model ID: `{id}`"),
        ));
    }
    for c in chars {
        if !is_model_char(c, false) || c.is_control() {
            return Err(VideoGenError::new(
                ERR_INVALID_MODEL_ID,
                format!("Invalid character in model ID: `{id}`"),
            ));
        }
    }
    if id.contains("..") {
        return Err(VideoGenError::new(
            ERR_INVALID_MODEL_ID,
            format!("Model ID must not contain `..`: `{id}`"),
        ));
    }
    if id.contains("://") || (id.contains('@') && id.contains(':')) {
        return Err(VideoGenError::new(
            ERR_INVALID_MODEL_ID,
            format!("Model ID must not be a URL or contain userinfo: `{id}`"),
        ));
    }
    let lowered = id.to_ascii_lowercase();
    if PLACEHOLDER_MODEL_VALUES.contains(&lowered.as_str()) {
        return Err(VideoGenError::new(
            ERR_INVALID_MODEL_ID,
            format!("Model ID is a placeholder value: `{id}`"),
        ));
    }
    Ok(())
}

// ---- cost decision (spec §3.2.1, ADR-1 / ADR-3) ---------------------------

/// Integer micro-USD conversion, shared by the estimate/cap comparison so
/// f64 rounding never decides a cost guard (ADR-1, x_cost.rs precedent).
pub fn usd_to_micro(usd: f64) -> u64 {
    (usd * MICRO_USD_PER_USD as f64).round() as u64
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CostDecision {
    /// Known estimate in whole micro-USD; `0` when the price is unknown.
    pub estimate_micro: u64,
    pub cap_micro: u64,
    /// True only on the explicit-unknown-price confirmation path.
    pub price_ack_unknown: bool,
    /// One of ADR-3's value domain: `"user-billed"` | amount string | `"0"`.
    pub cost_visible: String,
}

/// Decide whether a call may proceed on cost grounds. Never touches network.
///
/// - `price = Some(p)`: estimate is `p` in micro-USD; `estimate > cap` is
///   `cost_cap_exceeded` (zero egress).
/// - `price = None`: default reject with `reason:"price_unknown"`; only
///   `confirm_unknown_price:true` allows the call and sets the ack flag.
pub fn estimate_cost_micro(
    price_per_call_usd: Option<f64>,
    cost_cap_usd: f64,
    confirm_unknown_price: bool,
) -> Result<CostDecision, VideoGenError> {
    validate_cost_cap(cost_cap_usd)?;
    let cap_micro = usd_to_micro(cost_cap_usd);
    match price_per_call_usd {
        Some(price) => {
            if !price.is_finite() || price < 0.0 {
                return Err(VideoGenError::new(
                    ERR_INVALID_PARAMS,
                    "`price_per_call_usd` must be a non-negative finite number",
                ));
            }
            let estimate_micro = usd_to_micro(price);
            if estimate_micro > cap_micro {
                return Err(VideoGenError::with_reason(
                    ERR_COST_CAP_EXCEEDED,
                    format!(
                        "Estimated {} micro-USD exceeds cap of {} micro-USD",
                        estimate_micro, cap_micro
                    ),
                    "estimate_gt_cap",
                ));
            }
            Ok(CostDecision {
                estimate_micro,
                cap_micro,
                price_ack_unknown: false,
                cost_visible: format!("{price} USD"),
            })
        }
        None => {
            if !confirm_unknown_price {
                return Err(VideoGenError::with_reason(
                    ERR_COST_CAP_EXCEEDED,
                    format!("Price unknown with cap of {} micro-USD; confirm explicitly to continue", cap_micro),
                    "price_unknown",
                ));
            }
            Ok(CostDecision {
                estimate_micro: 0,
                cap_micro,
                price_ack_unknown: true,
                cost_visible: "user-billed".to_string(),
            })
        }
    }
}

// ---- configuration state machine (spec §4.4, N1 absorbed) ----------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VideoGenState {
    /// Construction-only initial state (N1): never a target of any edge.
    Unconfigured,
    ModelMissing,
    KeyMissing,
    Ready,
    Calling,
    Succeeded,
    Failed,
}

impl VideoGenState {
    pub fn as_str(self) -> &'static str {
        match self {
            VideoGenState::Unconfigured => "unconfigured",
            VideoGenState::ModelMissing => "model_missing",
            VideoGenState::KeyMissing => "key_missing",
            VideoGenState::Ready => "ready",
            VideoGenState::Calling => "calling",
            VideoGenState::Succeeded => "succeeded",
            VideoGenState::Failed => "failed",
        }
    }
}

/// The host-side engine view a video call reads (no key material, only the
/// boolean `key_configured`). Mirrors `engine.list` rows in core.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EngineView<'a> {
    pub engine_id: &'a str,
    pub model: Option<&'a str>,
    pub key_configured: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Evaluation {
    pub state: VideoGenState,
    pub reason: &'static str,
}

/// A. Evaluation rules — zero egress, ordered first-match-wins (spec §4.4 A).
/// `unconfigured` is the pre-evaluation construction state and is never a
/// result of evaluation (N1).
pub fn evaluate_state(engine: Option<EngineView<'_>>, model_ref: &str) -> Evaluation {
    let engine = match engine {
        Some(e) if e.engine_id == model_ref => e,
        _ => {
            return Evaluation {
                state: VideoGenState::ModelMissing,
                reason: "engine_not_found",
            }
        }
    };
    let model = engine.model.unwrap_or("").trim();
    if model.is_empty() {
        return Evaluation {
            state: VideoGenState::ModelMissing,
            reason: "model_empty",
        };
    }
    if validate_model_id(model).is_err() {
        return Evaluation {
            state: VideoGenState::ModelMissing,
            reason: ERR_INVALID_MODEL_ID,
        };
    }
    if !engine.key_configured {
        return Evaluation {
            state: VideoGenState::KeyMissing,
            reason: "key_missing",
        };
    }
    Evaluation {
        state: VideoGenState::Ready,
        reason: "ready",
    }
}

/// C. Pre-check rejection landing state (spec §4.4 C): `invalid_params` /
/// `cost_cap_exceeded` keep the current state; model/key failures drop to
/// their explicit missing state. All paths are zero egress.
pub fn precheck_rejection_state(current: VideoGenState, code: &str) -> VideoGenState {
    match code {
        ERR_NO_MODEL | ERR_INVALID_MODEL_ID => VideoGenState::ModelMissing,
        ERR_NO_KEY => VideoGenState::KeyMissing,
        _ => current,
    }
}

/// B. Allowed user/result action edges (spec §4.4 B). The machine never
/// auto-advances out of `model_missing` / `key_missing`; only an explicit
/// re-evaluation (after config change) may move those states.
pub fn can_transition(from: VideoGenState, to: VideoGenState) -> bool {
    match (from, to) {
        (VideoGenState::Ready, VideoGenState::Calling) => true,
        (VideoGenState::Calling, VideoGenState::Succeeded) => true,
        (VideoGenState::Calling, VideoGenState::Failed) => true,
        // Cancel is a user action from `calling` landing in `failed`.
        (VideoGenState::Failed, VideoGenState::Ready) => true,
        (_, VideoGenState::Unconfigured) => false,
        // Re-evaluation after a config change may land any non-calling state.
        (
            VideoGenState::ModelMissing | VideoGenState::KeyMissing | VideoGenState::Ready
            | VideoGenState::Failed | VideoGenState::Succeeded,
            VideoGenState::ModelMissing | VideoGenState::KeyMissing | VideoGenState::Ready,
        ) => true,
        _ => false,
    }
}

/// Enforce an action edge, returning the domain error on a forbidden hop.
pub fn apply_action(
    from: VideoGenState,
    to: VideoGenState,
) -> Result<VideoGenState, VideoGenError> {
    if can_transition(from, to) {
        Ok(to)
    } else {
        Err(VideoGenError::new(
            ERR_INVALID_PARAMS,
            format!(
                "Invalid state transition: {} -> {}",
                from.as_str(),
                to.as_str()
            ),
        ))
    }
}

// ---- ledger (spec §5.4 #3 / §3.4 common rule) -----------------------------

/// One JSON-lines ledger record. `status` is `succeeded` or `failed`; every
/// failure carries `error_code`. A rejected/replayed call never produces a
/// node but always leaves a record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LedgerEntry {
    pub call_id: String,
    pub timestamp: String,
    pub script_name: String,
    pub engine_id: String,
    /// Empty string on `invalid_model_id` / `no_model` (I2: no fake id).
    pub model_id: String,
    pub status: String,
    pub cost_visible: String,
    pub idempotency_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub price_ack_unknown: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub model_missing: bool,
}

fn is_false(v: &bool) -> bool {
    !*v
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct VideoGenLedger {
    pub entries: Vec<LedgerEntry>,
}

impl VideoGenLedger {
    pub fn record(&mut self, entry: LedgerEntry) {
        self.entries.push(entry);
    }

    /// True when a `video_gen` call record exists for `call_id`. This is the
    /// evidence side of `rendered:true` (I3 / AC-V-10 M2 mutation).
    pub fn has_video_gen_record(&self, call_id: &str) -> bool {
        self.entries
            .iter()
            .any(|e| e.script_name == "video_gen" && e.call_id == call_id)
    }

    /// True when *any* `video_gen` record exists (used by artifact-side
    /// assertions before a call id is known).
    pub fn has_any_video_gen_record(&self) -> bool {
        self.entries.iter().any(|e| e.script_name == "video_gen")
    }

    pub fn to_jsonl(&self) -> String {
        let mut out = String::new();
        for entry in &self.entries {
            out.push_str(&serde_json::to_string(entry).expect("ledger entry serializes"));
            out.push('\n');
        }
        out
    }
}

// ---- transport trait + fake (zero real egress) ----------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VideoSubmit {
    pub call_id: String,
    pub status: String,
    pub script_version: String,
    pub output_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VideoStatus {
    pub call_id: String,
    pub status: String,
    pub phase: String,
    pub elapsed_ms: u64,
    pub pct: Option<u8>,
    pub error_code: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VideoCancel {
    pub cancelled: bool,
    pub provider_inflight: bool,
}

/// Host transport boundary. Only submit/status/cancel; no key field ever
/// crosses it (the host resolves the key from `model_ref → keyRef`).
pub trait VideoTransport {
    fn submit(&self, request: &VideoGenRequest) -> Result<VideoSubmit, VideoGenError>;
    fn status(&self, call_id: &str) -> Result<VideoStatus, VideoGenError>;
    fn cancel(&self, call_id: &str) -> Result<VideoCancel, VideoGenError>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FakeOutcome {
    /// Host wrote an artifact; returns `succeeded` with an output path.
    Success,
    /// In-flight without progress (heartbeat state).
    Running,
    /// Domain failure with the given code.
    Fail(&'static str),
    /// Simulates a hung provider (no response within budget).
    Hang,
}

#[derive(Debug, Default)]
struct FakeState {
    submit_count: usize,
    cancel_count: usize,
    by_idempotency: std::collections::BTreeMap<String, String>,
    statuses: std::collections::BTreeMap<String, String>,
    cancelled: std::collections::BTreeSet<String>,
}

/// In-memory transport used by every test. Records provider-side call counts
/// so idempotency (AC-V-8) and zero-egress rejections (AC-V-3/5/7) are
/// observable. It never performs I/O or networking.
pub struct FakeTransport {
    outcome: FakeOutcome,
    state: Mutex<FakeState>,
}

impl FakeTransport {
    pub fn new(outcome: FakeOutcome) -> Self {
        Self {
            outcome,
            state: Mutex::new(FakeState::default()),
        }
    }

    pub fn submit_count(&self) -> usize {
        self.state.lock().expect("fake lock poisoned").submit_count
    }

    pub fn cancel_count(&self) -> usize {
        self.state.lock().expect("fake lock poisoned").cancel_count
    }
}

impl VideoTransport for FakeTransport {
    fn submit(&self, request: &VideoGenRequest) -> Result<VideoSubmit, VideoGenError> {
        let mut state = self.state.lock().expect("fake lock poisoned");
        // Provider-side idempotent dedup: same key -> same call id, no second
        // provider call (AC-V-8).
        if let Some(call_id) = state.by_idempotency.get(&request.idempotency_key) {
            return Ok(VideoSubmit {
                call_id: call_id.clone(),
                status: "succeeded".to_string(),
                script_version: "video-gen-fake-1".to_string(),
                output_path: Some("/fake/host/video.mp4".to_string()),
            });
        }
        state.submit_count += 1;
        let call_id = format!("call-{}", state.submit_count);
        state
            .by_idempotency
            .insert(request.idempotency_key.clone(), call_id.clone());
        match self.outcome {
            FakeOutcome::Success => {
                state.statuses.insert(call_id.clone(), "succeeded".to_string());
                Ok(VideoSubmit {
                    call_id,
                    status: "succeeded".to_string(),
                    script_version: "video-gen-fake-1".to_string(),
                    output_path: Some("/fake/host/video.mp4".to_string()),
                })
            }
            FakeOutcome::Running => {
                state.statuses.insert(call_id.clone(), "running".to_string());
                Ok(VideoSubmit {
                    call_id,
                    status: "running".to_string(),
                    script_version: "video-gen-fake-1".to_string(),
                    output_path: None,
                })
            }
            FakeOutcome::Fail(code) => {
                state.statuses.insert(call_id.clone(), "failed".to_string());
                Err(VideoGenError::new(code, "fake provider rejected"))
            }
            FakeOutcome::Hang => {
                state.statuses.insert(call_id.clone(), "calling".to_string());
                Err(VideoGenError::new(
                    ERR_TIMEOUT,
                    format!("Exceeded host budget of {VIDEO_GEN_BUDGET_MS}ms"),
                ))
            }
        }
    }

    fn status(&self, call_id: &str) -> Result<VideoStatus, VideoGenError> {
        let state = self.state.lock().expect("fake lock poisoned");
        let status = state
            .statuses
            .get(call_id)
            .cloned()
            .ok_or_else(|| VideoGenError::new(ERR_INVALID_PARAMS, "Unknown call_id"))?;
        let phase = if state.cancelled.contains(call_id) {
            "cancelled"
        } else {
            "generating"
        }
        .to_string();
        Ok(VideoStatus {
            call_id: call_id.to_string(),
            status,
            phase,
            elapsed_ms: 0,
            pct: None,
            error_code: None,
        })
    }

    fn cancel(&self, call_id: &str) -> Result<VideoCancel, VideoGenError> {
        let mut state = self.state.lock().expect("fake lock poisoned");
        state.cancel_count += 1;
        state.cancelled.insert(call_id.to_string());
        let provider_inflight = state
            .statuses
            .get(call_id)
            .is_some_and(|s| s == "running" || s == "calling");
        Ok(VideoCancel {
            cancelled: true,
            provider_inflight,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request() -> VideoGenRequest {
        VideoGenRequest {
            source_node_id: "n1".into(),
            prompt_source_node_id: "n0".into(),
            prompt: "a prompt".into(),
            model_ref: "my-engine".into(),
            aspect: "9:16".into(),
            duration_s: 5,
            cost_cap_usd: 5.0,
            idempotency_key: "idem-1".into(),
            confirm_unknown_price: false,
        }
    }

    #[test]
    fn request_shape_rejects_forbidden_and_unknown_fields() {
        let base = serde_json::to_value(request()).unwrap();
        for (field, value) in [
            ("n", serde_json::json!(2)),
            ("model", serde_json::json!("some-value")),
            ("apiKey", serde_json::json!("x")),
            ("foo", serde_json::json!(1)),
        ] {
            let mut bad = base.clone();
            bad.as_object_mut().unwrap().insert(field.into(), value);
            assert_eq!(
                parse_video_gen_request(&bad).unwrap_err().code,
                ERR_INVALID_PARAMS
            );
        }
    }

    #[test]
    fn request_shape_rejects_key_shaped_value() {
        let mut bad = serde_json::to_value(request()).unwrap();
        bad.as_object_mut()
            .unwrap()
            .insert("prompt".into(), serde_json::json!("sk-secret12345678"));
        assert_eq!(
            parse_video_gen_request(&bad).unwrap_err().code,
            ERR_INVALID_PARAMS
        );
    }

    #[test]
    fn params_face_rejects_input_only_fields() {
        let params = serde_json::json!({
            "model_ref": "my-engine",
            "prompt": "must-not-be-here",
            "aspect": "1:1"
        });
        assert_eq!(
            validate_params_face(&params).unwrap_err().code,
            ERR_INVALID_PARAMS
        );
    }

    #[test]
    fn fake_transport_dedups_by_idempotency_key() {
        let transport = FakeTransport::new(FakeOutcome::Success);
        let req = request();
        let a = transport.submit(&req).unwrap();
        let b = transport.submit(&req).unwrap();
        assert_eq!(a.call_id, b.call_id);
        assert_eq!(transport.submit_count(), 1);
    }
}
