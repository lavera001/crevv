//! M4 publish closure: official-host guard, XRPC contract, preflight,
//! bounded retry, failure classification and the offline test-post loop
//! (CV-68 / SPEC-M4-PUBLISH-001 v0.3).
//!
//! Layering (plan §6.1): business state and state transitions live here in
//! `crates/core`; the production HTTP stack stays in `crates/adapters`. Every
//! network call goes through an injected [`XrpcTransport`] and every
//! credential store through [`KeyringStore`], so CI neither dials nor opens a
//! real keychain (spec C7/C8).
//!
//! No type in this module echoes a URL, header, response body, token, or app
//! password: errors carry fixed messages only (spec C9).

use std::collections::{HashMap, VecDeque};
use std::fmt;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use url::Url;

use crate::draft_lint::{check_length, Platform};
use crate::keyring::{KeyringError, KeyringStore, SecretString};
use crate::session::SessionTokens;

/// The only PDS host in M4 scope (spec C1).
pub const OFFICIAL_HOST: &str = "bsky.social";
/// Redirects are never followed; the production HTTP client also sets
/// `max_redirects(0)` (spec C1 / INV-1).
pub const MAX_REDIRECTS: usize = 0;
/// `app.bsky.feed.post.text.maxLength` (spec E9).
pub const MAX_TEXT_BYTES: usize = 3000;
/// Fixed public error text: no endpoint, header, body or credential detail.
pub const GENERIC_ERROR: &str = "请求未完成，请稍后重试";
/// Alert code for a test post whose remote delete failed (spec B11 / S15).
pub const ALERT_REMOTE_DELETE_FAILED: &str = "remote_delete_failed";

// ---------------------------------------------------------------------------
// Endpoint guard (spec C1 / B1 / AC-PUB-1 / INV-1)
// ---------------------------------------------------------------------------

/// A rejected endpoint carries no reason on purpose: reasons leak targets.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EndpointRejected;

impl fmt::Display for EndpointRejected {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(GENERIC_ERROR)
    }
}

/// Fail-closed guard applied before *every* XRPC call.
///
/// Accepts only `https://bsky.social` with no userinfo, no fragment and either
/// the default port or 443. Host comparison is exact (not a suffix match), so
/// `evil-bsky.social` and `bsky.social.evil.example` are rejected.
pub fn validate_bluesky_endpoint(raw: &str) -> Result<Url, EndpointRejected> {
    let url = Url::parse(raw).map_err(|_| EndpointRejected)?;
    if url.scheme() != "https" {
        return Err(EndpointRejected);
    }
    match url.host_str() {
        Some(host) if host.eq_ignore_ascii_case(OFFICIAL_HOST) => {}
        _ => return Err(EndpointRejected),
    }
    if let Some(port) = url.port() {
        if port != 443 {
            return Err(EndpointRejected);
        }
    }
    if !url.username().is_empty() || url.password().is_some() || url.fragment().is_some() {
        return Err(EndpointRejected);
    }
    Ok(url)
}

// ---------------------------------------------------------------------------
// XRPC contract
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HttpVerb {
    Get,
    Post,
}

impl HttpVerb {
    pub fn as_str(self) -> &'static str {
        match self {
            HttpVerb::Get => "GET",
            HttpVerb::Post => "POST",
        }
    }
}

/// One XRPC request. `query` is for GET parameters, `body` for procedures.
/// `Debug` masks `auth`: calls are recorded by fakes but must never print a
/// token even in a test failure message.
#[derive(Clone, PartialEq, Eq)]
pub struct XrpcCall {
    pub nsid: &'static str,
    pub verb: HttpVerb,
    pub auth: Option<String>,
    pub query: Option<Value>,
    pub body: Option<Value>,
}

impl fmt::Debug for XrpcCall {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("XrpcCall")
            .field("nsid", &self.nsid)
            .field("verb", &self.verb)
            .field("auth", &self.auth.as_ref().map(|_| "***"))
            .field("query", &self.query.as_ref().map(|_| "..."))
            .field("body", &self.body.as_ref().map(|_| "..."))
            .finish()
    }
}

/// Transport-level fault, kept separate from the XRPC error name so a fake
/// can vary HTTP status without changing the error name (spec AC-PUB-9).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransportFault {
    Dial,
    Timeout,
    Server,
    Protocol,
    Rejected,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct XrpcFailure {
    /// XRPC error name from `{error, message}`. Never rendered to the user.
    pub error: String,
    pub http_status: Option<u16>,
    pub fault: TransportFault,
}

impl XrpcFailure {
    pub fn xrpc(error: impl Into<String>, http_status: u16) -> Self {
        Self {
            error: error.into(),
            http_status: Some(http_status),
            fault: TransportFault::Protocol,
        }
    }

    pub fn dial() -> Self {
        Self {
            error: String::new(),
            http_status: None,
            fault: TransportFault::Dial,
        }
    }

    pub fn timeout() -> Self {
        Self {
            error: String::new(),
            http_status: None,
            fault: TransportFault::Timeout,
        }
    }

    pub fn server(http_status: u16) -> Self {
        Self {
            error: String::new(),
            http_status: Some(http_status),
            fault: TransportFault::Server,
        }
    }

    pub fn rejected() -> Self {
        Self {
            error: String::new(),
            http_status: None,
            fault: TransportFault::Rejected,
        }
    }
}

impl fmt::Display for XrpcFailure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(GENERIC_ERROR)
    }
}

/// Injected transport. Production adapters and fakes both implement this.
pub trait XrpcTransport {
    fn call(&mut self, call: &XrpcCall) -> Result<Value, XrpcFailure>;
    fn dials(&self) -> usize;
    fn redirects_followed(&self) -> usize;
    fn calls(&self) -> Vec<XrpcCall>;
}

/// Single guarded dispatch point. Anything that reaches a transport passes
/// through here; a rejected endpoint never increments a fake's dial count.
pub fn guarded_call<T: XrpcTransport>(
    transport: &mut T,
    endpoint: &str,
    call: XrpcCall,
) -> Result<Value, XrpcFailure> {
    validate_bluesky_endpoint(endpoint).map_err(|_| XrpcFailure::rejected())?;
    transport.call(&call)
}

// ---------------------------------------------------------------------------
// Failure classification (spec B8 / AC-PUB-13 / INV-10)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FailureKind {
    Network,
    AuthExpired,
    RateLimited,
    ContentRejected,
}

impl FailureKind {
    fn message(self) -> &'static str {
        match self {
            FailureKind::Network => "网络不可用，发布未完成，请稍后重试",
            FailureKind::AuthExpired => "登录已失效，请重新连接",
            FailureKind::RateLimited => "发布过于频繁，请稍后再试",
            FailureKind::ContentRejected => "内容不符合要求，请修改后再发布",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PublishFailure {
    pub kind: FailureKind,
    /// True only after refresh failure or a second token error on replay.
    pub manual_reauth: bool,
    pub message: &'static str,
}

impl PublishFailure {
    pub fn new(kind: FailureKind) -> Self {
        Self {
            kind,
            manual_reauth: false,
            message: kind.message(),
        }
    }

    pub fn manual_reauth() -> Self {
        Self {
            kind: FailureKind::AuthExpired,
            manual_reauth: true,
            message: FailureKind::AuthExpired.message(),
        }
    }
}

impl From<FailureKind> for PublishFailure {
    fn from(kind: FailureKind) -> Self {
        Self::new(kind)
    }
}

impl fmt::Display for PublishFailure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.message)
    }
}

/// Error name first, HTTP status only as a fallback reference (spec P-5).
/// `RecordNotFound` is deliberately absent: it is a deletion-verification
/// signal, not one of the four publish failures (spec F4).
pub fn classify_xrpc(failure: &XrpcFailure) -> FailureKind {
    match failure.error.as_str() {
        "ExpiredToken" | "InvalidToken" => FailureKind::AuthExpired,
        "RateLimitExceeded" => FailureKind::RateLimited,
        _ => match failure.fault {
            TransportFault::Dial | TransportFault::Timeout | TransportFault::Server => {
                FailureKind::Network
            }
            TransportFault::Rejected => FailureKind::Network,
            TransportFault::Protocol => match failure.http_status {
                Some(401) => FailureKind::AuthExpired,
                Some(429) => FailureKind::RateLimited,
                Some(400) | Some(403) | Some(422) => FailureKind::ContentRejected,
                _ => FailureKind::Network,
            },
        },
    }
}

/// True when a `getRecord` failure is the deletion proof. The XRPC error name
/// is the only criterion; HTTP status is intentionally ignored (spec §4.1).
pub fn is_record_not_found(failure: &XrpcFailure) -> bool {
    failure.error == "RecordNotFound"
}

// ---------------------------------------------------------------------------
// Preflight (spec B7 / AC-PUB-12 / INV-12)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FacetCandidate {
    /// UTF-8 byte offsets, as required by `app.bsky.richtext.facet.index`.
    pub byte_start: usize,
    pub byte_end: usize,
    pub uri: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Preflight {
    pub url_candidates: Vec<FacetCandidate>,
    pub bytes: usize,
}

/// Enforce the lexicon's UTF-8 byte ceiling in isolation (spec E9 / AC-PUB-12).
///
/// Exposed so the 3000/3001 boundary is directly testable: `preflight` also
/// applies a 300-grapheme ceiling, so a pure ASCII 3000-character string is
/// rejected as over-long *graphemes* before it can exercise this branch.
pub fn check_byte_limit(text: &str) -> Result<(), PublishFailure> {
    if text.len() > MAX_TEXT_BYTES {
        return Err(PublishFailure::new(FailureKind::ContentRejected));
    }
    Ok(())
}

/// Local, offline preflight. Reuses CV-38's grapheme count through
/// `draft_lint::check_length(Platform::Bluesky)` rather than copying a rule
/// table; also enforces the 3000 UTF-8 byte lexicon limit.
///
/// URL hits are emitted as *candidates* only. No `facets` / `embed` field is
/// produced for the一期 record (spec C11 / INV-12).
pub fn preflight(text: &str) -> Result<Preflight, PublishFailure> {
    check_byte_limit(text)?;
    if !check_length(text, Platform::Bluesky).is_empty() {
        return Err(PublishFailure::new(FailureKind::ContentRejected));
    }
    let mut url_candidates = Vec::new();
    let mut cursor = 0usize;
    for token in text.split_whitespace() {
        let start = text[cursor..]
            .find(token)
            .map(|offset| cursor + offset)
            .unwrap_or(cursor);
        cursor = start + token.len();
        let trimmed = token.trim_end_matches(|c: char| {
            matches!(c, ',' | '.' | ';' | ':' | ')' | ']' | '}' | '。' | '，')
        });
        if (trimmed.starts_with("https://") || trimmed.starts_with("http://"))
            && Url::parse(trimmed).is_ok()
        {
            url_candidates.push(FacetCandidate {
                byte_start: start,
                byte_end: start + trimmed.len(),
                uri: trimmed.to_string(),
            });
        }
    }
    Ok(Preflight {
        url_candidates,
        bytes: text.len(),
    })
}

// ---------------------------------------------------------------------------
// Publish record + locally injected sinks (spec B9 / B11 / INV-11)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PublishRecord {
    pub uri: String,
    pub cid: String,
    pub collection: String,
    pub rkey: String,
    pub created_at: String,
    /// Only ever set to `true` for a locally verified test-post deletion.
    pub verified: bool,
}

/// The only write guard for a *successful* local record.
pub trait RecordSink {
    fn write_success(&self, record: &PublishRecord);
    fn success_count(&self) -> usize;
    fn records(&self) -> Vec<PublishRecord>;
}

#[derive(Debug, Default)]
pub struct RecordingSink {
    records: Mutex<Vec<PublishRecord>>,
}

impl RecordSink for RecordingSink {
    fn write_success(&self, record: &PublishRecord) {
        self.records.lock().unwrap().push(record.clone());
    }
    fn success_count(&self) -> usize {
        self.records.lock().unwrap().len()
    }
    fn records(&self) -> Vec<PublishRecord> {
        self.records.lock().unwrap().clone()
    }
}

/// Separate from the four publish failures: a failed test-post delete always
/// raises an alert and never flips `verified` (spec B11 / S15).
pub trait AlertSink {
    fn warn(&self, code: &'static str);
    fn warning_count(&self) -> usize;
    fn codes(&self) -> Vec<&'static str>;
}

#[derive(Debug, Default)]
pub struct RecordingAlerts {
    warnings: Mutex<Vec<&'static str>>,
}

impl AlertSink for RecordingAlerts {
    fn warn(&self, code: &'static str) {
        self.warnings.lock().unwrap().push(code);
    }
    fn warning_count(&self) -> usize {
        self.warnings.lock().unwrap().len()
    }
    fn codes(&self) -> Vec<&'static str> {
        self.warnings.lock().unwrap().clone()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PostParams {
    pub text: String,
    pub repo: String,
    pub collection: String,
    pub rkey: String,
    /// Injected clock value (spec C8): the caller supplies a deterministic
    /// RFC 3339 timestamp, so no wall-clock read happens in this module.
    pub created_at: String,
}

fn post_body(params: &PostParams) -> Value {
    json!({
        "repo": params.repo,
        "collection": params.collection,
        "rkey": params.rkey,
        "record": {
            "$type": "app.bsky.feed.post",
            "text": params.text,
            "createdAt": params.created_at
        }
    })
}

fn create_call(tokens: &SessionTokens, body: Value) -> XrpcCall {
    XrpcCall {
        nsid: "com.atproto.repo.createRecord",
        verb: HttpVerb::Post,
        auth: Some(tokens.access_authorization()),
        query: None,
        body: Some(body),
    }
}

/// `uri`/`cid` are the sole success credential. A 200 missing either field is
/// treated as an incomplete publish: no record is written (spec C10/INV-11).
fn commit_if_complete<S: RecordSink>(
    value: &Value,
    params: &PostParams,
    sink: &S,
) -> Result<PublishRecord, PublishFailure> {
    let uri = value.get("uri").and_then(Value::as_str);
    let cid = value.get("cid").and_then(Value::as_str);
    match (uri, cid) {
        (Some(uri), Some(cid)) if !uri.is_empty() && !cid.is_empty() => {
            let record = PublishRecord {
                uri: uri.to_string(),
                cid: cid.to_string(),
                collection: params.collection.clone(),
                rkey: params.rkey.clone(),
                created_at: params.created_at.clone(),
                verified: false,
            };
            sink.write_success(&record);
            Ok(record)
        }
        _ => Err(PublishFailure::new(FailureKind::Network)),
    }
}

/// Publish one draft.
///
/// Bounded retry: at most one `refreshSession` and at most one replay of the
/// *byte-identical* first body (spec C6/B6/INV-5). All other failure classes
/// stop immediately. No path calls `createSession` (spec INV-6).
pub fn publish_post<T: XrpcTransport, S: KeyringStore, R: RecordSink>(
    transport: &mut T,
    store: &S,
    endpoint: &str,
    tokens: &SessionTokens,
    sink: &R,
    params: &PostParams,
) -> Result<PublishRecord, PublishFailure> {
    let _preflight = preflight(&params.text)?;
    let body = post_body(params);
    let first = create_call(tokens, body.clone());

    match guarded_call(transport, endpoint, first) {
        Ok(value) => commit_if_complete(&value, params, sink),
        Err(failure) => {
            if classify_xrpc(&failure) != FailureKind::AuthExpired {
                return Err(PublishFailure::new(classify_xrpc(&failure)));
            }
            let refreshed = crate::session::refresh(transport, store, endpoint, tokens)
                .map_err(|_| PublishFailure::manual_reauth())?;
            let replay = create_call(&refreshed, body);
            match guarded_call(transport, endpoint, replay) {
                Ok(value) => commit_if_complete(&value, params, sink),
                Err(again) => {
                    if classify_xrpc(&again) == FailureKind::AuthExpired {
                        Err(PublishFailure::manual_reauth())
                    } else {
                        Err(PublishFailure::new(classify_xrpc(&again)))
                    }
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Probe (spec B5 / AC-PUB-5 / INV-4)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProbeOutcome {
    LoggedIn,
    LoggedOut,
    Unreachable,
}

fn get_session_call(tokens: &SessionTokens) -> XrpcCall {
    XrpcCall {
        nsid: "com.atproto.server.getSession",
        verb: HttpVerb::Get,
        auth: Some(tokens.access_authorization()),
        query: None,
        body: None,
    }
}

/// Backend liveness only. This module has no `createSession` call path at
/// all, so probe/startup/render can never auto-login (spec C5).
pub fn probe_session<T: XrpcTransport, S: KeyringStore>(
    transport: &mut T,
    store: &S,
    endpoint: &str,
    tokens: Option<&SessionTokens>,
) -> ProbeOutcome {
    let Some(tokens) = tokens else {
        return ProbeOutcome::LoggedOut;
    };
    match guarded_call(transport, endpoint, get_session_call(tokens)) {
        Ok(_) => ProbeOutcome::LoggedIn,
        Err(failure) => match classify_xrpc(&failure) {
            FailureKind::AuthExpired => match crate::session::refresh(transport, store, endpoint, tokens)
            {
                Ok(fresh) => match guarded_call(transport, endpoint, get_session_call(&fresh)) {
                    Ok(_) => ProbeOutcome::LoggedIn,
                    Err(_) => ProbeOutcome::LoggedOut,
                },
                Err(_) => ProbeOutcome::LoggedOut,
            },
            FailureKind::Network => ProbeOutcome::Unreachable,
            _ => ProbeOutcome::LoggedOut,
        },
    }
}

// ---------------------------------------------------------------------------
// Offline test-post loop (spec B10 / AC-PUB-9/10 / INV-7/8)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TestPostOutcome {
    Verified,
    NotVerified { reason: String },
    /// Remote delete failed after one retry: keep the local record, alert,
    /// and never mark verified (spec B11 / F4 / S15).
    DeleteFailed,
}

fn delete_call(tokens: &SessionTokens, params: &PostParams) -> XrpcCall {
    XrpcCall {
        nsid: "com.atproto.repo.deleteRecord",
        verb: HttpVerb::Post,
        auth: Some(tokens.access_authorization()),
        query: None,
        body: Some(json!({
            "repo": params.repo,
            "collection": params.collection,
            "rkey": params.rkey
        })),
    }
}

fn get_record_call(tokens: &SessionTokens, params: &PostParams) -> XrpcCall {
    XrpcCall {
        nsid: "com.atproto.repo.getRecord",
        verb: HttpVerb::Get,
        auth: Some(tokens.access_authorization()),
        query: Some(json!({
            "repo": params.repo,
            "collection": params.collection,
            "rkey": params.rkey
        })),
        body: None,
    }
}

/// `createRecord` → `deleteRecord` (≤1 retry) → `getRecord`.
///
/// Verification requires both delete success and `getRecord` returning the
/// XRPC error name `RecordNotFound`; HTTP status is ignored (spec §4.1).
pub fn verify_test_post<
    T: XrpcTransport,
    S: KeyringStore,
    R: RecordSink,
    A: AlertSink,
>(
    transport: &mut T,
    store: &S,
    endpoint: &str,
    tokens: &SessionTokens,
    sink: &R,
    alerts: &A,
    params: &PostParams,
) -> Result<TestPostOutcome, PublishFailure> {
    let _record = publish_post(transport, store, endpoint, tokens, sink, params)?;

    let mut deleted = guarded_call(transport, endpoint, delete_call(tokens, params)).is_ok();
    if !deleted {
        deleted = guarded_call(transport, endpoint, delete_call(tokens, params)).is_ok();
    }
    if !deleted {
        alerts.warn(ALERT_REMOTE_DELETE_FAILED);
        // Keep `record` in the sink; never write `verified = true`.
        return Ok(TestPostOutcome::DeleteFailed);
    }

    match guarded_call(transport, endpoint, get_record_call(tokens, params)) {
        Err(failure) if is_record_not_found(&failure) => Ok(TestPostOutcome::Verified),
        Err(failure) => Ok(TestPostOutcome::NotVerified {
            reason: failure.error.clone(),
        }),
        Ok(_) => Ok(TestPostOutcome::NotVerified {
            reason: "record_still_present".to_string(),
        }),
    }
}

// ---------------------------------------------------------------------------
// Deterministic test doubles (public so integration tests can inject them)
// ---------------------------------------------------------------------------

/// In-memory keyring with the same contract as `OsKeyringStore`, including
/// one-shot backend failure injection. Never touches a real keychain.
#[derive(Debug, Default)]
pub struct MemoryKeyring {
    values: Mutex<HashMap<String, String>>,
    fail_next: Mutex<bool>,
    pub operations: Mutex<usize>,
}

impl MemoryKeyring {
    pub fn failing() -> Self {
        Self {
            values: Mutex::new(HashMap::new()),
            fail_next: Mutex::new(true),
            operations: Mutex::new(0),
        }
    }

    pub fn fail_next(&self) {
        *self.fail_next.lock().unwrap() = true;
    }

    pub fn stored(&self) -> HashMap<String, String> {
        self.values.lock().unwrap().clone()
    }

    fn check_fail(&self) -> Result<(), KeyringError> {
        *self.operations.lock().unwrap() += 1;
        let mut fail = self.fail_next.lock().unwrap();
        if *fail {
            *fail = false;
            return Err(KeyringError::Backend);
        }
        Ok(())
    }
}

impl KeyringStore for MemoryKeyring {
    fn set(&self, key_ref: &str, secret: &SecretString) -> Result<(), KeyringError> {
        self.check_fail()?;
        self.values
            .lock()
            .unwrap()
            .insert(key_ref.to_string(), secret.expose().to_string());
        Ok(())
    }

    fn get(&self, key_ref: &str) -> Result<SecretString, KeyringError> {
        self.check_fail()?;
        self.values
            .lock()
            .unwrap()
            .get(key_ref)
            .map(|v| SecretString::new(v.clone()))
            .ok_or(KeyringError::NotFound)
    }

    fn delete(&self, key_ref: &str) -> Result<(), KeyringError> {
        self.check_fail()?;
        self.values.lock().unwrap().remove(key_ref);
        Ok(())
    }
}

/// Scripted transport: each `call` consumes one scripted response. Records
/// dials and calls so tests can assert exact invocation counts and bodies.
#[derive(Debug, Default)]
pub struct FakeTransport {
    pub script: VecDeque<Result<Value, XrpcFailure>>,
    pub calls: Vec<XrpcCall>,
    pub dials: usize,
    pub redirects: usize,
}

impl FakeTransport {
    pub fn new(responses: Vec<Result<Value, XrpcFailure>>) -> Self {
        Self {
            script: responses.into_iter().collect(),
            calls: Vec::new(),
            dials: 0,
            redirects: 0,
        }
    }

    pub fn count(&self, nsid: &str) -> usize {
        self.calls.iter().filter(|call| call.nsid == nsid).count()
    }
}

impl XrpcTransport for FakeTransport {
    fn call(&mut self, call: &XrpcCall) -> Result<Value, XrpcFailure> {
        self.dials += 1;
        self.calls.push(call.clone());
        self.script
            .pop_front()
            .unwrap_or_else(|| Err(XrpcFailure::dial()))
    }
    fn dials(&self) -> usize {
        self.dials
    }
    fn redirects_followed(&self) -> usize {
        self.redirects
    }
    fn calls(&self) -> Vec<XrpcCall> {
        self.calls.clone()
    }
}

/// In-memory PDS modelling just the records this flow touches. Lets a test
/// vary the HTTP status of `RecordNotFound` while keeping the error name.
#[derive(Debug)]
pub struct InMemoryPds {
    pub calls: Vec<XrpcCall>,
    pub dials: usize,
    pub records: HashMap<String, Value>,
    pub access_jwt: String,
    pub refresh_jwt: String,
    pub refreshed_access_jwt: String,
    pub refresh_should_fail: bool,
    pub delete_should_fail: bool,
    pub not_found_status: u16,
}

impl Default for InMemoryPds {
    fn default() -> Self {
        Self {
            calls: Vec::new(),
            dials: 0,
            records: HashMap::new(),
            access_jwt: "access-canary".to_string(),
            refresh_jwt: "refresh-canary".to_string(),
            refreshed_access_jwt: "access-refreshed-canary".to_string(),
            refresh_should_fail: false,
            delete_should_fail: false,
            not_found_status: 400,
        }
    }
}

impl InMemoryPds {
    fn key(call: &XrpcCall) -> String {
        let query = call.query.as_ref().or(call.body.as_ref());
        let get = |name: &str| -> String {
            query
                .and_then(|value| value.get(name))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string()
        };
        format!("{}|{}|{}", get("repo"), get("collection"), get("rkey"))
    }

    pub fn count(&self, nsid: &str) -> usize {
        self.calls.iter().filter(|call| call.nsid == nsid).count()
    }
}

impl XrpcTransport for InMemoryPds {
    fn call(&mut self, call: &XrpcCall) -> Result<Value, XrpcFailure> {
        self.dials += 1;
        self.calls.push(call.clone());
        match call.nsid {
            "com.atproto.server.createSession" | "com.atproto.server.getSession" => Ok(json!({
                "did": "did:plc:test",
                "handle": "tester.bsky.social"
            })),
            "com.atproto.server.refreshSession" => {
                if self.refresh_should_fail {
                    Err(XrpcFailure::xrpc("ExpiredToken", 400))
                } else {
                    self.access_jwt = self.refreshed_access_jwt.clone();
                    Ok(json!({
                        "accessJwt": self.access_jwt.clone(),
                        "refreshJwt": self.refresh_jwt.clone(),
                        "did": "did:plc:test",
                        "handle": "tester.bsky.social"
                    }))
                }
            }
            "com.atproto.server.deleteSession" => Ok(json!({})),
            "com.atproto.repo.createRecord" => {
                let key = Self::key(call);
                let value = json!({
                    "uri": format!("at://did:plc:test/app.bsky.feed.post/{}", key),
                    "cid": "bafyreitestcid"
                });
                self.records.insert(key, value.clone());
                Ok(value)
            }
            "com.atproto.repo.deleteRecord" => {
                if self.delete_should_fail {
                    return Err(XrpcFailure::server(500));
                }
                self.records.remove(&Self::key(call));
                Ok(json!({}))
            }
            "com.atproto.repo.getRecord" => self
                .records
                .get(&Self::key(call))
                .cloned()
                .ok_or_else(|| XrpcFailure::xrpc("RecordNotFound", self.not_found_status)),
            _ => Err(XrpcFailure::xrpc("InvalidRequest", 400)),
        }
    }
    fn dials(&self) -> usize {
        self.dials
    }
    fn redirects_followed(&self) -> usize {
        MAX_REDIRECTS
    }
    fn calls(&self) -> Vec<XrpcCall> {
        self.calls.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn endpoint_guard_is_exact_and_fail_closed() {
        let good = ["https://bsky.social", "https://bsky.social:443/xrpc/x"];
        for url in good {
            assert!(validate_bluesky_endpoint(url).is_ok(), "{url}");
        }
        let bad = [
            "http://bsky.social/xrpc/x",
            "https://evil.example/xrpc/x",
            "https://evil-bsky.social/xrpc/x",
            "https://bsky.social.evil.example/x",
            "https://bsky.social:8443/xrpc/x",
            "https://user:pass@bsky.social/x",
            "https://bsky.social/x#frag",
            "not a url",
        ];
        for url in bad {
            assert_eq!(validate_bluesky_endpoint(url), Err(EndpointRejected), "{url}");
        }
    }

    #[test]
    fn record_not_found_ignores_http_status() {
        for status in [400u16, 404u16] {
            assert!(is_record_not_found(&XrpcFailure::xrpc("RecordNotFound", status)));
        }
        assert!(!is_record_not_found(&XrpcFailure::xrpc("InvalidRequest", 404)));
    }

    #[test]
    fn classification_is_name_first() {
        assert_eq!(
            classify_xrpc(&XrpcFailure::xrpc("ExpiredToken", 400)),
            FailureKind::AuthExpired
        );
        assert_eq!(
            classify_xrpc(&XrpcFailure::xrpc("RateLimitExceeded", 429)),
            FailureKind::RateLimited
        );
        assert_eq!(
            classify_xrpc(&XrpcFailure::xrpc("InvalidRequest", 400)),
            FailureKind::ContentRejected
        );
        assert_eq!(classify_xrpc(&XrpcFailure::server(500)), FailureKind::Network);
        assert_eq!(classify_xrpc(&XrpcFailure::dial()), FailureKind::Network);
    }
}
