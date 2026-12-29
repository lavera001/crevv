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

use crate::draft_lint::{check_length, count_graphemes, Platform};
use crate::keyring::{KeyringError, KeyringStore, SecretString};
use crate::session::{load_session, SessionError, SessionTokens};

/// The only PDS host in M4 scope (spec C1).
pub const OFFICIAL_HOST: &str = "bsky.social";
/// Redirects are never followed; the production HTTP client also sets
/// `max_redirects(0)` (spec C1 / INV-1).
pub const MAX_REDIRECTS: usize = 0;
/// `app.bsky.feed.post.text.maxLength` (spec E9).
pub const MAX_TEXT_BYTES: usize = 3000;
/// `app.bsky.feed.post.text.maxGraphemes`.
pub const MAX_TEXT_GRAPHEMES: usize = 300;
/// Fixed public error text: no endpoint, header, body or credential detail.
pub const GENERIC_ERROR: &str = "Request could not be completed. Please try again later";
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
    Disconnect,
    BodyRead,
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

    pub fn disconnect() -> Self {
        Self {
            error: String::new(),
            http_status: None,
            fault: TransportFault::Disconnect,
        }
    }

    pub fn body_read() -> Self {
        Self {
            error: String::new(),
            http_status: None,
            fault: TransportFault::BodyRead,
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
            FailureKind::Network => "Network unavailable; publish did not complete. Please try again later",
            FailureKind::AuthExpired => "Sign-in expired. Please reconnect",
            FailureKind::RateLimited => "Publishing too frequently. Please try again later",
            FailureKind::ContentRejected => "Content does not meet platform requirements. Edit and try again",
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
            TransportFault::Dial
            | TransportFault::Timeout
            | TransportFault::Disconnect
            | TransportFault::BodyRead
            | TransportFault::Server => FailureKind::Network,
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

/// Live-publish failure classification that separates definite pre-send
/// connection failures (`Network`) from uncertain post-send outcomes (`Unknown`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PublishOutcomeClass {
    Network,
    Unknown,
    AuthExpired,
    AccessDenied,
    CreditsDepleted,
    RateLimited,
    ContentRejected,
}

impl PublishOutcomeClass {
    pub fn kind_str(self) -> &'static str {
        match self {
            PublishOutcomeClass::Network => "network",
            PublishOutcomeClass::Unknown => "unknown_outcome",
            PublishOutcomeClass::AuthExpired => "auth_expired",
            PublishOutcomeClass::AccessDenied => "access_denied",
            PublishOutcomeClass::CreditsDepleted => "credits_depleted",
            PublishOutcomeClass::RateLimited => "rate_limited",
            PublishOutcomeClass::ContentRejected => "content_rejected",
        }
    }

    pub fn message(self) -> &'static str {
        match self {
            PublishOutcomeClass::Network => "Could not reach Bluesky before sending. Check your connection and try again.",
            PublishOutcomeClass::Unknown => "The publish outcome is uncertain. Please check Bluesky before retrying to avoid duplicate posts.",
            PublishOutcomeClass::AuthExpired => "Your Bluesky session expired. Reconnect Bluesky in Persona and try again.",
            PublishOutcomeClass::AccessDenied => "The platform denied this request for your developer app. Check the app's permissions and access settings.",
            PublishOutcomeClass::CreditsDepleted => "Your API credits are depleted. Add credits in the developer console and try again.",
            PublishOutcomeClass::RateLimited => "Bluesky rate-limited this request. Wait a moment and try again.",
            PublishOutcomeClass::ContentRejected => "Bluesky rejected this post content. Edit the text and try again.",
        }
    }
}

pub fn classify_publish_outcome(failure: &XrpcFailure) -> PublishOutcomeClass {
    match failure.error.as_str() {
        "ExpiredToken" | "InvalidToken" => PublishOutcomeClass::AuthExpired,
        "RateLimitExceeded" => PublishOutcomeClass::RateLimited,
        _ => match failure.fault {
            TransportFault::Dial | TransportFault::Rejected => PublishOutcomeClass::Network,
            TransportFault::Timeout
            | TransportFault::Disconnect
            | TransportFault::BodyRead
            | TransportFault::Server => PublishOutcomeClass::Unknown,
            TransportFault::Protocol => match failure.http_status {
                Some(401) => PublishOutcomeClass::AuthExpired,
                Some(429) => PublishOutcomeClass::RateLimited,
                Some(400) | Some(403) | Some(422) => PublishOutcomeClass::ContentRejected,
                _ => PublishOutcomeClass::Unknown,
            },
        },
    }
}

// ---------------------------------------------------------------------------
// SHA-256, AT Protocol TID & AT URI parsing
// ---------------------------------------------------------------------------

const TID_ALPHABET: &[u8; 32] = b"234567abcdefghijklmnopqrstuvwxyz";

/// Pure-Rust FIPS 180-4 SHA-256 digest returned as lowercase hex.
pub fn sha256_bytes(input: &[u8]) -> [u8; 32] {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
        0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ];
    let bit_len = (input.len() as u64) * 8;
    let mut data = Vec::with_capacity(input.len() + 72);
    data.extend_from_slice(input);
    data.push(0x80);
    while data.len() % 64 != 56 {
        data.push(0);
    }
    data.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in data.chunks_exact(64) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([chunk[i * 4], chunk[i * 4 + 1], chunk[i * 4 + 2], chunk[i * 4 + 3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh.wrapping_add(s1).wrapping_add(ch).wrapping_add(K[i]).wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    let mut out = [0u8; 32];
    for (i, word) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

pub fn sha256_hex(text: &str) -> String {
    let digest = sha256_bytes(text.as_bytes());
    let mut s = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(s, "{b:02x}");
    }
    s
}

/// Format an AT Protocol TID (13-character time-sortable base32 string using
/// alphabet `234567abcdefghijklmnopqrstuvwxyz`). Bit 63 is always 0; bits 62..10
/// hold the 53-bit microsecond timestamp; bits 9..0 hold the 10-bit clock ID.
pub fn format_tid(timestamp_micros: u64, clock_id: u16) -> String {
    let ts = timestamp_micros & ((1u64 << 53) - 1);
    let cid = u64::from(clock_id & 0x03ff);
    let mut val = (ts << 10) | cid;
    let mut buf = [b'2'; 13];
    for i in (0..13).rev() {
        buf[i] = TID_ALPHABET[(val & 0x1f) as usize];
        val >>= 5;
    }
    std::str::from_utf8(&buf).expect("tid alphabet is ascii").to_string()
}

/// Generate a deterministic valid TID for `(idempotency_key, timestamp_micros)`.
pub fn generate_tid(idempotency_key: &str, timestamp_micros: u64) -> String {
    let hash = sha256_bytes(idempotency_key.as_bytes());
    let clock_id = u16::from_be_bytes([hash[0], hash[1]]) & 0x03ff;
    format_tid(timestamp_micros, clock_id)
}

/// Strictly parse `at://<repo>/app.bsky.feed.post/<rkey>` into a public
/// Bluesky web URL, preferring `handle` over `<repo>`.
pub fn bluesky_post_url_from_at_uri(at_uri: &str, handle: Option<&str>) -> Option<String> {
    let rest = at_uri.strip_prefix("at://")?;
    let mut parts = rest.split('/');
    let repo = parts.next()?;
    let collection = parts.next()?;
    let rkey = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    if repo.is_empty() || collection != "app.bsky.feed.post" || rkey.is_empty() {
        return None;
    }
    if rkey.contains('?') || rkey.contains('#') || repo.contains('?') || repo.contains('#') {
        return None;
    }
    let profile = handle
        .map(|h| h.trim().trim_start_matches('@'))
        .filter(|h| !h.is_empty() && !h.contains('/') && !h.contains('?') && !h.contains('#'))
        .unwrap_or(repo);
    Some(format!("https://bsky.app/profile/{profile}/post/{rkey}"))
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

pub fn extract_url_candidates(text: &str) -> Vec<FacetCandidate> {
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
    url_candidates
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PreflightCheck {
    pub id: &'static str,
    pub ok: bool,
    /// `"block"` or `"warn"`.
    pub level: &'static str,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalPreflightResult {
    pub graphemes: usize,
    pub grapheme_limit: usize,
    pub bytes: usize,
    pub byte_limit: usize,
    pub links: Vec<FacetCandidate>,
    pub text_sha256: String,
    pub checks: Vec<PreflightCheck>,
}

/// Non-short-circuiting local Bluesky preflight. Always returns full grapheme
/// count, UTF-8 byte count, detected link candidates, text SHA-256, and every
/// individual check result (distinguishing grapheme overflow vs byte overflow).
pub fn preflight_bluesky_full(text: &str) -> LocalPreflightResult {
    let graphemes = count_graphemes(text);
    let bytes = text.len();
    let links = extract_url_candidates(text);
    let text_sha256 = sha256_hex(text);
    let mut checks = Vec::new();

    let non_blank = !text.trim().is_empty();
    checks.push(PreflightCheck {
        id: "non_blank",
        ok: non_blank,
        level: "block",
        message: if non_blank {
            "Post text is ready.".to_string()
        } else {
            "Post text cannot be empty.".to_string()
        },
        detail: None,
    });

    let graphemes_ok = graphemes <= MAX_TEXT_GRAPHEMES;
    checks.push(PreflightCheck {
        id: "grapheme_limit",
        ok: graphemes_ok,
        level: "block",
        message: if graphemes_ok {
            format!("Length OK ({graphemes} / {MAX_TEXT_GRAPHEMES} graphemes).")
        } else {
            format!("Exceeds Bluesky grapheme limit ({graphemes} / {MAX_TEXT_GRAPHEMES} graphemes).")
        },
        detail: Some(format!("{graphemes}/{MAX_TEXT_GRAPHEMES}")),
    });

    let bytes_ok = bytes <= MAX_TEXT_BYTES;
    checks.push(PreflightCheck {
        id: "byte_limit",
        ok: bytes_ok,
        level: "block",
        message: if bytes_ok {
            format!("Byte length OK ({bytes} / {MAX_TEXT_BYTES} bytes).")
        } else {
            format!("Exceeds Bluesky UTF-8 byte limit ({bytes} / {MAX_TEXT_BYTES} bytes).")
        },
        detail: Some(format!("{bytes}/{MAX_TEXT_BYTES}")),
    });

    if !links.is_empty() {
        checks.push(PreflightCheck {
            id: "links",
            ok: true,
            level: "warn",
            message: format!(
                "{} link(s) detected. Links are sent as plain text in this release (no rich-text facets yet).",
                links.len()
            ),
            detail: Some(links.len().to_string()),
        });
    }

    LocalPreflightResult {
        graphemes,
        grapheme_limit: MAX_TEXT_GRAPHEMES,
        bytes,
        byte_limit: MAX_TEXT_BYTES,
        links,
        text_sha256,
        checks,
    }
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
    Ok(Preflight {
        url_candidates: extract_url_candidates(text),
        bytes: text.len(),
    })
}

// ---------------------------------------------------------------------------
// Platform publish adapter interface (Bluesky first implementation)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AdapterConnectionStatus {
    Connected { handle: String, did: String },
    Disconnected,
    Unreachable { handle: String, did: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdapterPostResult {
    pub uri: String,
    pub cid: String,
    pub url: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AdapterPostError {
    pub kind: PublishOutcomeClass,
    pub manual_reauth: bool,
}

/// Internal platform publish adapter contract. Bluesky is the first live
/// implementation; future adapters (such as X reusing `draft_lint`'s weighted
/// 280 rule) can plug in behind the same interface.
pub trait PlatformPublishAdapter: Sync {
    fn platform_id(&self) -> &'static str;
    fn preflight_local(&self, text: &str) -> LocalPreflightResult;
    fn post_url(&self, at_uri: &str, handle: Option<&str>) -> Option<String>;
    fn classify_failure(&self, failure: &XrpcFailure) -> PublishOutcomeClass;
    fn connection_status(
        &self,
        transport: &mut dyn XrpcTransport,
        keyring: &dyn KeyringStore,
        endpoint: &str,
    ) -> Result<AdapterConnectionStatus, SessionError>;
    fn create_post(
        &self,
        transport: &mut dyn XrpcTransport,
        keyring: &dyn KeyringStore,
        endpoint: &str,
        tokens: &SessionTokens,
        params: &PostParams,
    ) -> Result<AdapterPostResult, AdapterPostError>;
    fn get_record(
        &self,
        transport: &mut dyn XrpcTransport,
        endpoint: &str,
        tokens: &SessionTokens,
        repo: &str,
        rkey: &str,
    ) -> Result<Value, XrpcFailure>;
}

struct DynTransportRef<'a>(&'a mut dyn XrpcTransport);
impl XrpcTransport for DynTransportRef<'_> {
    fn call(&mut self, call: &XrpcCall) -> Result<Value, XrpcFailure> {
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

struct DynKeyringRef<'a>(&'a dyn KeyringStore);
impl KeyringStore for DynKeyringRef<'_> {
    fn set(&self, key_ref: &str, secret: &SecretString) -> Result<(), KeyringError> {
        self.0.set(key_ref, secret)
    }
    fn get(&self, key_ref: &str) -> Result<SecretString, KeyringError> {
        self.0.get(key_ref)
    }
    fn delete(&self, key_ref: &str) -> Result<(), KeyringError> {
        self.0.delete(key_ref)
    }
}

pub struct BlueskyPublishAdapter;

pub static BLUESKY_ADAPTER: BlueskyPublishAdapter = BlueskyPublishAdapter;

pub fn adapter_for_platform(platform: &str) -> Option<&'static dyn PlatformPublishAdapter> {
    match platform.trim() {
        "bluesky" => Some(&BLUESKY_ADAPTER),
        _ => None,
    }
}

impl PlatformPublishAdapter for BlueskyPublishAdapter {
    fn platform_id(&self) -> &'static str {
        "bluesky"
    }

    fn preflight_local(&self, text: &str) -> LocalPreflightResult {
        preflight_bluesky_full(text)
    }

    fn post_url(&self, at_uri: &str, handle: Option<&str>) -> Option<String> {
        bluesky_post_url_from_at_uri(at_uri, handle)
    }

    fn classify_failure(&self, failure: &XrpcFailure) -> PublishOutcomeClass {
        classify_publish_outcome(failure)
    }

    fn connection_status(
        &self,
        transport: &mut dyn XrpcTransport,
        keyring: &dyn KeyringStore,
        endpoint: &str,
    ) -> Result<AdapterConnectionStatus, SessionError> {
        let kr = DynKeyringRef(keyring);
        let stored = match load_session(&kr) {
            Ok(session) => session,
            Err(SessionError::NoSession) => None,
            Err(err) => return Err(err),
        };
        let Some(tokens) = stored else {
            return Ok(AdapterConnectionStatus::Disconnected);
        };
        let mut tr = DynTransportRef(transport);
        match probe_session(&mut tr, &kr, endpoint, Some(&tokens)) {
            ProbeOutcome::LoggedIn => {
                let latest = load_session(&kr).ok().flatten();
                let handle = latest
                    .as_ref()
                    .map(|t| t.handle.clone())
                    .unwrap_or(tokens.handle);
                let did = latest
                    .as_ref()
                    .map(|t| t.did.clone())
                    .unwrap_or(tokens.did);
                Ok(AdapterConnectionStatus::Connected { handle, did })
            }
            ProbeOutcome::Unreachable => Ok(AdapterConnectionStatus::Unreachable {
                handle: tokens.handle,
                did: tokens.did,
            }),
            ProbeOutcome::LoggedOut => Ok(AdapterConnectionStatus::Disconnected),
        }
    }

    fn create_post(
        &self,
        transport: &mut dyn XrpcTransport,
        keyring: &dyn KeyringStore,
        endpoint: &str,
        tokens: &SessionTokens,
        params: &PostParams,
    ) -> Result<AdapterPostResult, AdapterPostError> {
        let mut tr = DynTransportRef(transport);
        let kr = DynKeyringRef(keyring);
        let body = post_body(params);
        let first = create_call(tokens, body.clone());

        let extract = |value: &Value, handle: &str| -> Result<AdapterPostResult, AdapterPostError> {
            let uri = value.get("uri").and_then(Value::as_str);
            let cid = value.get("cid").and_then(Value::as_str);
            match (uri, cid) {
                (Some(uri), Some(cid)) if !uri.is_empty() && !cid.is_empty() => {
                    Ok(AdapterPostResult {
                        url: self.post_url(uri, Some(handle)),
                        uri: uri.to_string(),
                        cid: cid.to_string(),
                    })
                }
                // 2xx missing uri/cid is an uncertain outcome — never auto-replay.
                _ => Err(AdapterPostError {
                    kind: PublishOutcomeClass::Unknown,
                    manual_reauth: false,
                }),
            }
        };

        match guarded_call(&mut tr, endpoint, first) {
            Ok(value) => extract(&value, &tokens.handle),
            Err(failure) => {
                let kind = self.classify_failure(&failure);
                if kind != PublishOutcomeClass::AuthExpired {
                    return Err(AdapterPostError {
                        kind,
                        manual_reauth: false,
                    });
                }
                let refreshed = crate::session::refresh(&mut tr, &kr, endpoint, tokens).map_err(
                    |_| AdapterPostError {
                        kind: PublishOutcomeClass::AuthExpired,
                        manual_reauth: true,
                    },
                )?;
                let replay = create_call(&refreshed, body);
                match guarded_call(&mut tr, endpoint, replay) {
                    Ok(value) => extract(&value, &refreshed.handle),
                    Err(again) => {
                        let again_kind = self.classify_failure(&again);
                        Err(AdapterPostError {
                            kind: again_kind,
                            manual_reauth: again_kind == PublishOutcomeClass::AuthExpired,
                        })
                    }
                }
            }
        }
    }

    fn get_record(
        &self,
        transport: &mut dyn XrpcTransport,
        endpoint: &str,
        tokens: &SessionTokens,
        repo: &str,
        rkey: &str,
    ) -> Result<Value, XrpcFailure> {
        let mut tr = DynTransportRef(transport);
        let call = XrpcCall {
            nsid: "com.atproto.repo.getRecord",
            verb: HttpVerb::Get,
            auth: Some(tokens.access_authorization()),
            query: Some(json!({
                "repo": repo,
                "collection": "app.bsky.feed.post",
                "rkey": rkey,
            })),
            body: None,
        };
        guarded_call(&mut tr, endpoint, call)
    }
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

    #[test]
    fn publish_outcome_distinguishes_network_vs_unknown() {
        assert_eq!(
            classify_publish_outcome(&XrpcFailure::dial()),
            PublishOutcomeClass::Network
        );
        assert_eq!(
            classify_publish_outcome(&XrpcFailure::rejected()),
            PublishOutcomeClass::Network
        );
        assert_eq!(
            classify_publish_outcome(&XrpcFailure::timeout()),
            PublishOutcomeClass::Unknown
        );
        assert_eq!(
            classify_publish_outcome(&XrpcFailure::disconnect()),
            PublishOutcomeClass::Unknown
        );
        assert_eq!(
            classify_publish_outcome(&XrpcFailure::body_read()),
            PublishOutcomeClass::Unknown
        );
        assert_eq!(
            classify_publish_outcome(&XrpcFailure::server(502)),
            PublishOutcomeClass::Unknown
        );
        assert_eq!(
            classify_publish_outcome(&XrpcFailure::xrpc("ExpiredToken", 400)),
            PublishOutcomeClass::AuthExpired
        );
        assert_eq!(
            classify_publish_outcome(&XrpcFailure::xrpc("RateLimitExceeded", 429)),
            PublishOutcomeClass::RateLimited
        );
        assert_eq!(
            classify_publish_outcome(&XrpcFailure::xrpc("InvalidRequest", 400)),
            PublishOutcomeClass::ContentRejected
        );
    }

    #[test]
    fn sha256_matches_nist_vectors() {
        assert_eq!(
            sha256_hex(""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            sha256_hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
    }

    #[test]
    fn tid_is_13_chars_base32_sortable_and_deterministic() {
        let alphabet = "234567abcdefghijklmnopqrstuvwxyz";
        let t1 = generate_tid("key-1", 1_700_000_000_000_000);
        let t1_again = generate_tid("key-1", 1_700_000_000_000_000);
        let t2 = generate_tid("key-1", 1_700_000_001_000_000);
        assert_eq!(t1.len(), 13);
        assert_eq!(t1, t1_again);
        assert!(t1 < t2, "TID must be time-sortable: {t1} vs {t2}");
        assert!(t1.chars().all(|c| alphabet.contains(c)), "invalid TID char in {t1}");
    }

    #[test]
    fn at_uri_parser_is_strict() {
        assert_eq!(
            bluesky_post_url_from_at_uri(
                "at://did:plc:abc123/app.bsky.feed.post/3lxyz",
                Some("alice.bsky.social")
            ),
            Some("https://bsky.app/profile/alice.bsky.social/post/3lxyz".to_string())
        );
        assert_eq!(
            bluesky_post_url_from_at_uri("at://did:plc:abc123/app.bsky.feed.post/3lxyz", None),
            Some("https://bsky.app/profile/did:plc:abc123/post/3lxyz".to_string())
        );
        assert_eq!(
            bluesky_post_url_from_at_uri("at://did:plc:abc123/app.bsky.feed.like/3lxyz", None),
            None
        );
        assert_eq!(
            bluesky_post_url_from_at_uri("at://did:plc:abc123/app.bsky.feed.post/a/b", None),
            None
        );
        assert_eq!(bluesky_post_url_from_at_uri("https://bsky.app/foo", None), None);
    }

    #[test]
    fn non_short_circuit_preflight_reports_grapheme_and_byte_overflow() {
        // 301 graphemes, 301 bytes -> grapheme fails, byte passes.
        let g_over = preflight_bluesky_full(&"a".repeat(301));
        assert_eq!(g_over.graphemes, 301);
        assert_eq!(g_over.grapheme_limit, 300);
        assert_eq!(g_over.bytes, 301);
        assert_eq!(g_over.byte_limit, 3000);
        assert!(!g_over.checks.iter().find(|c| c.id == "grapheme_limit").unwrap().ok);
        assert!(g_over.checks.iter().find(|c| c.id == "byte_limit").unwrap().ok);

        // 300 graphemes, 3300 bytes -> grapheme passes, byte fails.
        let b_over = preflight_bluesky_full(&"a\u{0301}\u{0301}\u{0301}\u{0301}\u{0301}".repeat(300));
        assert_eq!(b_over.graphemes, 300);
        assert_eq!(b_over.bytes, 3300);
        assert!(b_over.checks.iter().find(|c| c.id == "grapheme_limit").unwrap().ok);
        assert!(!b_over.checks.iter().find(|c| c.id == "byte_limit").unwrap().ok);

        // 301 graphemes + > 3000 bytes + link -> ALL reported simultaneously.
        let both = format!("{} https://example.com", "a\u{0301}\u{0301}\u{0301}\u{0301}\u{0301}".repeat(300));
        let res = preflight_bluesky_full(&both);
        assert!(res.graphemes > 300);
        assert!(res.bytes > 3000);
        assert_eq!(res.links.len(), 1);
        assert!(!res.checks.iter().find(|c| c.id == "grapheme_limit").unwrap().ok);
        assert!(!res.checks.iter().find(|c| c.id == "byte_limit").unwrap().ok);
        assert!(res.checks.iter().find(|c| c.id == "links").unwrap().ok);
    }
}
