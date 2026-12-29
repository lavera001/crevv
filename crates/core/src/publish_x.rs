//! X (Twitter) API v2 publishing transport, host guard, preflight, cost
//! estimation, and fail-closed error mapping.
//!
//! Both OAuth 2.0 PKCE and OAuth 1.0a User Context share this publisher; the
//! auth mode only determines how the `Authorization` header is built and
//! whether a silent token refresh can run on expiry / 401.
//!
//! All network calls go through [`XApiTransport`]. No response body, header
//! value, URL, or credential is ever echoed in a user-visible error message.

use std::collections::VecDeque;
use std::fmt;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use url::Url;

use crate::draft_lint::x_weighted_length;
use crate::publish::{sha256_hex, FacetCandidate, LocalPreflightResult, PreflightCheck, PublishOutcomeClass};
use crate::x_cost::{self, PostInput, PriceTable, X_PRICE_TABLE_V1};

/// The only API host allowed for X requests.
pub const X_API_HOST: &str = "api.x.com";
/// Weighted character limit for standard X posts in this release.
pub const MAX_X_WEIGHTED_CHARS: usize = 280;
/// Generic non-echoing rejection message.
pub const X_GENERIC_ERROR: &str = "X request could not be completed. Please try again later.";

// ---------------------------------------------------------------------------
// Host guard (HTTPS api.x.com exact, port empty or 443, no userinfo/fragment)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct XEndpointRejected;

impl fmt::Display for XEndpointRejected {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(X_GENERIC_ERROR)
    }
}

/// Fail-closed guard applied before every X API call.
pub fn validate_x_endpoint(raw: &str) -> Result<Url, XEndpointRejected> {
    if raw.is_empty() || raw.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(XEndpointRejected);
    }
    let url = Url::parse(raw).map_err(|_| XEndpointRejected)?;
    if url.scheme() != "https" {
        return Err(XEndpointRejected);
    }
    match url.host_str() {
        Some(host) if host.eq_ignore_ascii_case(X_API_HOST) => {}
        _ => return Err(XEndpointRejected),
    }
    if let Some(port) = url.port() {
        if port != 443 {
            return Err(XEndpointRejected);
        }
    }
    if !url.username().is_empty() || url.password().is_some() || url.fragment().is_some() {
        return Err(XEndpointRejected);
    }
    Ok(url)
}

// ---------------------------------------------------------------------------
// Transport contract
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum XHttpMethod {
    Get,
    Post,
}

impl XHttpMethod {
    pub fn as_str(self) -> &'static str {
        match self {
            XHttpMethod::Get => "GET",
            XHttpMethod::Post => "POST",
        }
    }
}

/// Request body variant for X API calls (JSON for `/2/tweets`, form for OAuth 2.0 token endpoints).
#[derive(Clone, PartialEq, Eq)]
pub enum XRequestBody {
    None,
    Json(Value),
    Form(Vec<(String, String)>),
}

/// One X API request. `Debug` masks `authorization` and sensitive body content.
#[derive(Clone, PartialEq, Eq)]
pub struct XApiRequest {
    pub method: XHttpMethod,
    /// Relative path starting with `/` (e.g. `/2/tweets`, `/2/users/me`).
    pub path: String,
    pub authorization: Option<String>,
    pub body: XRequestBody,
}

impl fmt::Debug for XApiRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("XApiRequest")
            .field("method", &self.method)
            .field("path", &self.path)
            .field("authorization", &self.authorization.as_ref().map(|_| "***"))
            .field(
                "body",
                &match &self.body {
                    XRequestBody::None => "None",
                    XRequestBody::Json(_) => "Json(...)",
                    XRequestBody::Form(_) => "Form(...)",
                },
            )
            .finish()
    }
}

/// Successful HTTP response (2xx) with optional numeric rate-limit metadata.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct XApiResponse {
    pub status: u16,
    pub body: Value,
    pub retry_after_secs: Option<u64>,
    pub rate_limit_reset: Option<u64>,
}

/// Transport fault separating pre-send failures (safe to retry) from
/// post-send failures (uncertain outcome — never auto-retry).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum XTransportFault {
    /// DNS / connection refused / bad URI before sending request.
    Dial,
    /// Resolve / connect timeout before request was sent.
    ConnectTimeout,
    /// Timeout after request may have been sent (send/recv/body/global).
    ResponseTimeout,
    /// Connection dropped after request was sent.
    Disconnect,
    /// Response body read failure or invalid JSON on 2xx.
    BodyRead,
    /// 5xx server error.
    Server,
    /// Non-2xx, non-5xx HTTP error response (4xx).
    Protocol,
    /// Blocked by host guard or redirect refused.
    Rejected,
}

/// Failure from an X API transport call. `detail` and `error_type` are kept
/// strictly for internal classification and are NEVER rendered to users.
#[derive(Clone, PartialEq, Eq)]
pub struct XApiFailure {
    pub http_status: Option<u16>,
    pub fault: XTransportFault,
    /// Parsed `type` / `error` / `title` classifier token (never shown to users).
    pub error_type: String,
    /// Parsed `detail` / `error_description` classifier text (never shown to users).
    pub detail: String,
    /// Parsed numeric `retry-after` header (seconds).
    pub retry_after_secs: Option<u64>,
    /// Parsed numeric `x-rate-limit-reset` header (Unix seconds).
    pub rate_limit_reset: Option<u64>,
}

impl fmt::Debug for XApiFailure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("XApiFailure")
            .field("http_status", &self.http_status)
            .field("fault", &self.fault)
            .field("error_type", &self.error_type)
            .field("detail", &"[redacted]")
            .field("retry_after_secs", &self.retry_after_secs)
            .field("rate_limit_reset", &self.rate_limit_reset)
            .finish()
    }
}

impl fmt::Display for XApiFailure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(X_GENERIC_ERROR)
    }
}

impl XApiFailure {
    pub fn dial() -> Self {
        Self::empty(None, XTransportFault::Dial)
    }

    pub fn connect_timeout() -> Self {
        Self::empty(None, XTransportFault::ConnectTimeout)
    }

    pub fn response_timeout() -> Self {
        Self::empty(None, XTransportFault::ResponseTimeout)
    }

    pub fn disconnect() -> Self {
        Self::empty(None, XTransportFault::Disconnect)
    }

    pub fn body_read() -> Self {
        Self::empty(None, XTransportFault::BodyRead)
    }

    pub fn server(http_status: u16) -> Self {
        Self::empty(Some(http_status), XTransportFault::Server)
    }

    pub fn rejected() -> Self {
        Self::empty(None, XTransportFault::Rejected)
    }

    pub fn protocol(
        http_status: u16,
        error_type: impl Into<String>,
        detail: impl Into<String>,
    ) -> Self {
        Self {
            http_status: Some(http_status),
            fault: XTransportFault::Protocol,
            error_type: error_type.into(),
            detail: detail.into(),
            retry_after_secs: None,
            rate_limit_reset: None,
        }
    }

    pub fn with_rate_headers(
        mut self,
        retry_after_secs: Option<u64>,
        rate_limit_reset: Option<u64>,
    ) -> Self {
        self.retry_after_secs = retry_after_secs;
        self.rate_limit_reset = rate_limit_reset;
        self
    }

    fn empty(http_status: Option<u16>, fault: XTransportFault) -> Self {
        Self {
            http_status,
            fault,
            error_type: String::new(),
            detail: String::new(),
            retry_after_secs: None,
            rate_limit_reset: None,
        }
    }
}

/// Parse a numeric HTTP header (`retry-after` or `x-rate-limit-reset`).
/// Non-numeric values are ignored (returns `None`).
pub fn parse_numeric_header(value: Option<&str>) -> Option<u64> {
    value
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|s| s.parse::<u64>().ok())
}

/// Extract X API error classifier fields from a JSON error body without
/// exposing the body to callers.
pub fn parse_x_error_body(status: u16, body_text: &str) -> (String, String) {
    let parsed: Value = serde_json::from_str(body_text).unwrap_or_else(|_| json!({}));
    let err_type = parsed
        .get("type")
        .or_else(|| parsed.get("error"))
        .or_else(|| parsed.get("title"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let detail = parsed
        .get("detail")
        .or_else(|| parsed.get("error_description"))
        .or_else(|| parsed.get("title"))
        .or_else(|| {
            parsed
                .get("errors")
                .and_then(Value::as_array)
                .and_then(|arr| arr.first())
                .and_then(|e| e.get("message"))
        })
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let _ = status;
    (err_type, detail)
}

/// Injected transport for X API calls. Production uses `ureq` + `rustls`;
/// tests inject [`FakeXTransport`].
pub trait XApiTransport {
    fn call(&mut self, endpoint: &str, request: &XApiRequest) -> Result<XApiResponse, XApiFailure>;
    fn dials(&self) -> usize;
    fn redirects_followed(&self) -> usize;
    fn calls(&self) -> Vec<XApiRequest>;
}

/// Single guarded dispatch point for all X API calls. Rejected endpoints
/// never reach the transport and never increment `dials`.
pub fn guarded_x_call<T: XApiTransport + ?Sized>(
    transport: &mut T,
    endpoint: &str,
    request: XApiRequest,
) -> Result<XApiResponse, XApiFailure> {
    let base = validate_x_endpoint(endpoint).map_err(|_| XApiFailure::rejected())?;
    let full = format!("{}{}", base.origin().ascii_serialization(), request.path);
    validate_x_endpoint(&full).map_err(|_| XApiFailure::rejected())?;
    transport.call(endpoint, &request)
}

// ---------------------------------------------------------------------------
// Error classification (Spec §8)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct XClassifiedError {
    pub kind: PublishOutcomeClass,
    pub manual_reauth: bool,
    pub message: String,
    pub retry_after_secs: Option<u64>,
    pub rate_limit_reset: Option<u64>,
}

/// Classify an X API failure strictly fail-closed using fixed English messages.
/// Never echoes X response bodies, headers, URLs, or credentials, and never
/// mentions Bluesky.
pub fn classify_x_failure(failure: &XApiFailure, is_oauth1: bool) -> XClassifiedError {
    let lower_type = failure.error_type.to_ascii_lowercase();
    let lower_detail = failure.detail.to_ascii_lowercase();
    let combined = format!("{lower_type} {lower_detail}");

    match failure.fault {
        XTransportFault::Dial | XTransportFault::ConnectTimeout | XTransportFault::Rejected => {
            XClassifiedError {
                kind: PublishOutcomeClass::Network,
                manual_reauth: false,
                message: "Could not reach X before sending. Check your connection and try again."
                    .to_string(),
                retry_after_secs: None,
                rate_limit_reset: None,
            }
        }
        XTransportFault::ResponseTimeout
        | XTransportFault::Disconnect
        | XTransportFault::BodyRead
        | XTransportFault::Server => XClassifiedError {
            kind: PublishOutcomeClass::Unknown,
            manual_reauth: false,
            message:
                "The publish outcome is uncertain. Check X before retrying to avoid duplicate posts."
                    .to_string(),
            retry_after_secs: None,
            rate_limit_reset: None,
        },
        XTransportFault::Protocol => match failure.http_status {
            Some(401) => {
                let message = if is_oauth1 {
                    "X rejected the saved API keys. Check the keys and that this computer's clock is correct, then reconnect X in Persona."
                } else {
                    "Your X authorization expired. Reconnect X in Persona and try again."
                };
                XClassifiedError {
                    kind: PublishOutcomeClass::AuthExpired,
                    manual_reauth: true,
                    message: message.to_string(),
                    retry_after_secs: None,
                    rate_limit_reset: None,
                }
            }
            Some(402) => XClassifiedError {
                kind: PublishOutcomeClass::CreditsDepleted,
                manual_reauth: false,
                message:
                    "Your X API credits are depleted. Add credits in the X Developer Console and try again."
                        .to_string(),
                retry_after_secs: None,
                rate_limit_reset: None,
            },
            Some(403) => {
                if combined.contains("missing-scopes") || combined.contains("missing scopes") {
                    XClassifiedError {
                        kind: PublishOutcomeClass::AuthExpired,
                        manual_reauth: true,
                        message:
                            "X authorization is missing required permissions. Reconnect X and approve posting permissions."
                                .to_string(),
                        retry_after_secs: None,
                        rate_limit_reset: None,
                    }
                } else if combined.contains("duplicate") {
                    XClassifiedError {
                        kind: PublishOutcomeClass::ContentRejected,
                        manual_reauth: false,
                        message: "X rejected this post as a duplicate. Edit the text and try again."
                            .to_string(),
                        retry_after_secs: None,
                        rate_limit_reset: None,
                    }
                } else if combined.contains("client-forbidden")
                    || combined.contains("unsupported-authentication")
                    || combined.contains("ip-allowlist")
                    || combined.contains("not permitted")
                    || combined.contains("oauth1")
                    || combined.contains("access")
                    || combined.contains("forbidden")
                {
                    XClassifiedError {
                        kind: PublishOutcomeClass::AccessDenied,
                        manual_reauth: false,
                        message:
                            "X denied this request for your developer app. Check the app's permissions and access settings."
                                .to_string(),
                        retry_after_secs: None,
                        rate_limit_reset: None,
                    }
                } else {
                    XClassifiedError {
                        kind: PublishOutcomeClass::ContentRejected,
                        manual_reauth: false,
                        message: "X rejected this post content. Edit the text and try again."
                            .to_string(),
                        retry_after_secs: None,
                        rate_limit_reset: None,
                    }
                }
            }
            Some(429) => {
                let message = if combined.contains("usage-capped") || combined.contains("usage cap")
                {
                    "Your X API usage cap has been reached. Try again after the cap resets."
                        .to_string()
                } else if let Some(secs) = failure.retry_after_secs {
                    format!("X rate-limited this request. Wait {secs} seconds and try again.")
                } else {
                    "X rate-limited this request. Wait a moment and try again.".to_string()
                };
                XClassifiedError {
                    kind: PublishOutcomeClass::RateLimited,
                    manual_reauth: false,
                    message,
                    retry_after_secs: failure.retry_after_secs,
                    rate_limit_reset: failure.rate_limit_reset,
                }
            }
            Some(400) | Some(422) => XClassifiedError {
                kind: PublishOutcomeClass::ContentRejected,
                manual_reauth: false,
                message: "X rejected this post content. Edit the text and try again.".to_string(),
                retry_after_secs: None,
                rate_limit_reset: None,
            },
            _ => XClassifiedError {
                kind: PublishOutcomeClass::Unknown,
                manual_reauth: false,
                message:
                    "The publish outcome is uncertain. Check X before retrying to avoid duplicate posts."
                        .to_string(),
                retry_after_secs: None,
                rate_limit_reset: None,
            },
        },
    }
}

// ---------------------------------------------------------------------------
// Cost table lookup & preflight
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct XEstimatedCost {
    pub total_usd_micro: u64,
    pub total_usd: f64,
    pub tier: String,
    pub table_version: u32,
    pub verified_at: String,
}

/// Resolve the X price table from the local pricing sync store, falling back
/// to the built-in read-only constant [`X_PRICE_TABLE_V1`].
pub fn estimate_x_post_cost(config_root: &Path, text: &str) -> XEstimatedCost {
    let loaded = crevv_store::x_pricing::load(config_root).ok().flatten();
    let (table_version, verified_at, price_table) = match loaded {
        Some(t) => {
            let pt = PriceTable {
                version: t.version,
                verified_at: "",
                post: t.post,
                post_with_url: t.post_with_url,
                summoned: t.summoned,
                media_metadata: t.media_metadata,
            };
            (t.version, t.verified_at, pt)
        }
        None => (
            X_PRICE_TABLE_V1.version,
            X_PRICE_TABLE_V1.verified_at.to_string(),
            X_PRICE_TABLE_V1,
        ),
    };
    let estimate = x_cost::estimate(&[PostInput::new(text, 0, false)], &price_table);
    let tier = estimate
        .per_post
        .first()
        .map(|p| p.tier.as_str().to_string())
        .unwrap_or_else(|| "post".to_string());
    XEstimatedCost {
        total_usd_micro: estimate.total_usd_micro,
        total_usd: estimate.total_usd(),
        tier,
        table_version,
        verified_at,
    }
}

/// Non-short-circuiting local X preflight. Uses `draft_lint::x_weighted_length`
/// for the 280 weighted character limit (no Bluesky 3000-byte check) and
/// `x_cost::extract_url_matches` so link warnings strictly match X billing.
pub fn preflight_x_local(text: &str) -> LocalPreflightResult {
    let weighted = x_weighted_length(text);
    let bytes = text.len();
    let url_matches = x_cost::extract_url_matches(text);
    let links: Vec<FacetCandidate> = url_matches
        .iter()
        .map(|u| {
            let start = text.find(u).unwrap_or(0);
            FacetCandidate {
                byte_start: start,
                byte_end: start + u.len(),
                uri: u.clone(),
            }
        })
        .collect();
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

    let len_ok = weighted <= MAX_X_WEIGHTED_CHARS;
    checks.push(PreflightCheck {
        id: "weighted_length",
        ok: len_ok,
        level: "block",
        message: if len_ok {
            format!("Length OK ({weighted} / {MAX_X_WEIGHTED_CHARS} weighted characters).")
        } else {
            format!(
                "Exceeds X character limit ({weighted} / {MAX_X_WEIGHTED_CHARS} weighted characters)."
            )
        },
        detail: Some(format!("{weighted}/{MAX_X_WEIGHTED_CHARS}")),
    });

    if !links.is_empty() {
        checks.push(PreflightCheck {
            id: "links",
            ok: true,
            level: "warn",
            message: format!(
                "{} link(s) detected. Links count as 23 weighted characters and posts with links are billed at a higher X API rate.",
                links.len()
            ),
            detail: Some(links.len().to_string()),
        });
    }

    LocalPreflightResult {
        graphemes: weighted,
        grapheme_limit: MAX_X_WEIGHTED_CHARS,
        bytes,
        byte_limit: MAX_X_WEIGHTED_CHARS,
        links,
        text_sha256,
        checks,
    }
}

/// Build the advisory `cost_estimate` preflight check line.
pub fn cost_estimate_check(cost: &XEstimatedCost) -> PreflightCheck {
    let label = if cost.tier == "post_with_url" {
        "with URL"
    } else {
        "standard post"
    };
    PreflightCheck {
        id: "cost_estimate",
        ok: true,
        level: "warn",
        message: format!(
            "Estimated X API cost: ${:.3} ({label}, price table v{}).",
            cost.total_usd, cost.table_version
        ),
        detail: Some(format!("${:.3}", cost.total_usd)),
    }
}

/// Build the advisory `media_not_attached` preflight check when a draft has media artifacts.
pub fn media_not_attached_check() -> PreflightCheck {
    PreflightCheck {
        id: "media_not_attached",
        ok: true,
        level: "warn",
        message: "Media is not attached to X posts in this release.".to_string(),
        detail: Some("media_not_attached".to_string()),
    }
}

// ---------------------------------------------------------------------------
// Post result & URL builder
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct XPostSuccess {
    pub post_id: String,
    pub uri: String,
    pub cid: String,
    pub url: String,
    pub handle: String,
}

/// Construct the canonical public X post URL from a numeric post ID.
pub fn x_post_url(username: Option<&str>, post_id: &str) -> String {
    let clean_handle = username
        .map(|h| h.trim().trim_start_matches('@'))
        .filter(|h| !h.is_empty() && !h.contains('/') && !h.contains('?') && !h.contains('#'));
    match clean_handle {
        Some(h) => format!("https://x.com/{h}/status/{post_id}"),
        None => format!("https://x.com/i/web/status/{post_id}"),
    }
}

/// Parse a `POST /2/tweets` 2xx JSON response strictly. Only a non-empty
/// numeric `data.id` is accepted as published; anything else is `unknown_outcome`.
pub fn parse_x_post_response(resp: &XApiResponse, username: &str) -> Result<XPostSuccess, XClassifiedError> {
    let id_opt = resp
        .body
        .get("data")
        .and_then(|d| d.get("id"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()));
    match id_opt {
        Some(post_id) => Ok(XPostSuccess {
            post_id: post_id.to_string(),
            uri: format!("x:post:{post_id}"),
            cid: post_id.to_string(),
            url: x_post_url(Some(username), post_id),
            handle: username.to_string(),
        }),
        None => Err(XClassifiedError {
            kind: PublishOutcomeClass::Unknown,
            manual_reauth: false,
            message:
                "The publish outcome is uncertain. Check X before retrying to avoid duplicate posts."
                    .to_string(),
            retry_after_secs: None,
            rate_limit_reset: None,
        }),
    }
}

// ---------------------------------------------------------------------------
// Deterministic fake transport for tests
// ---------------------------------------------------------------------------

#[derive(Debug, Default)]
pub struct FakeXTransport {
    pub script: VecDeque<Result<XApiResponse, XApiFailure>>,
    pub calls: Vec<(String, XApiRequest)>,
    pub dials: usize,
    pub redirects: usize,
}

impl FakeXTransport {
    pub fn new(responses: Vec<Result<XApiResponse, XApiFailure>>) -> Self {
        Self {
            script: responses.into_iter().collect(),
            calls: Vec::new(),
            dials: 0,
            redirects: 0,
        }
    }

    pub fn ok_json(status: u16, body: Value) -> Result<XApiResponse, XApiFailure> {
        Ok(XApiResponse {
            status,
            body,
            retry_after_secs: None,
            rate_limit_reset: None,
        })
    }
}

impl XApiTransport for FakeXTransport {
    fn call(&mut self, endpoint: &str, request: &XApiRequest) -> Result<XApiResponse, XApiFailure> {
        self.dials += 1;
        self.calls.push((endpoint.to_string(), request.clone()));
        self.script
            .pop_front()
            .unwrap_or_else(|| Err(XApiFailure::dial()))
    }

    fn dials(&self) -> usize {
        self.dials
    }

    fn redirects_followed(&self) -> usize {
        self.redirects
    }

    fn calls(&self) -> Vec<XApiRequest> {
        self.calls.iter().map(|(_, req)| req.clone()).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn x_endpoint_guard_is_exact_and_fail_closed() {
        for good in ["https://api.x.com", "https://api.x.com:443/2/tweets"] {
            assert!(validate_x_endpoint(good).is_ok(), "{good}");
        }
        for bad in [
            "http://api.x.com/2/tweets",
            "https://x.com/2/tweets",
            "https://evil-api.x.com/2/tweets",
            "https://api.x.com.evil.example/2/tweets",
            "https://api.x.com:8443/2/tweets",
            "https://user:pass@api.x.com/2/tweets",
            "https://api.x.com/2/tweets#frag",
            "not a url",
            "",
        ] {
            assert_eq!(validate_x_endpoint(bad), Err(XEndpointRejected), "{bad}");
        }
        let mut fake = FakeXTransport::default();
        let req = XApiRequest {
            method: XHttpMethod::Post,
            path: "/2/tweets".to_string(),
            authorization: Some("Bearer secret-sentinel".to_string()),
            body: XRequestBody::Json(json!({ "text": "hi" })),
        };
        assert!(guarded_x_call(&mut fake, "https://evil.example", req).is_err());
        assert_eq!(fake.dials(), 0);
    }

    #[test]
    fn parse_numeric_header_accepts_digits_only() {
        assert_eq!(parse_numeric_header(Some("60")), Some(60));
        assert_eq!(parse_numeric_header(Some(" 1700000000 ")), Some(1_700_000_000));
        assert_eq!(parse_numeric_header(Some("abc")), None);
        assert_eq!(parse_numeric_header(Some("-1")), None);
        assert_eq!(parse_numeric_header(None), None);
    }

    #[test]
    fn preflight_x_uses_weighted_length_and_cost_url_rules() {
        // 280 ASCII chars passes; 281 fails.
        let ok_280 = preflight_x_local(&"a".repeat(280));
        assert_eq!(ok_280.graphemes, 280);
        assert!(ok_280.checks.iter().find(|c| c.id == "weighted_length").unwrap().ok);

        let over_281 = preflight_x_local(&"a".repeat(281));
        assert_eq!(over_281.graphemes, 281);
        assert!(!over_281.checks.iter().find(|c| c.id == "weighted_length").unwrap().ok);

        // 140 CJK chars = 280 weighted passes; 141 = 282 fails (and never hits 3000-byte check).
        let cjk_ok = preflight_x_local(&"中".repeat(140));
        assert_eq!(cjk_ok.graphemes, 280);
        assert!(cjk_ok.checks.iter().find(|c| c.id == "weighted_length").unwrap().ok);
        assert!(cjk_ok.checks.iter().all(|c| c.id != "byte_limit"));

        // Bare domain triggers BOTH link warning and cost_estimate URL tier.
        let bare = "check out example.com today";
        let pre = preflight_x_local(bare);
        assert!(pre.checks.iter().any(|c| c.id == "links"));
        assert!(x_cost::contains_url(bare));

        // Email triggers NEITHER link warning NOR URL cost tier.
        let email = "reach out to alice.smith@example.com";
        let pre_email = preflight_x_local(email);
        assert!(!pre_email.checks.iter().any(|c| c.id == "links"));
        assert!(!x_cost::contains_url(email));
    }

    #[test]
    fn post_response_parser_requires_numeric_id() {
        let ok = XApiResponse {
            status: 201,
            body: json!({ "data": { "id": "187000123456", "text": "hello" } }),
            retry_after_secs: None,
            rate_limit_reset: None,
        };
        let parsed = parse_x_post_response(&ok, "alice").unwrap();
        assert_eq!(parsed.uri, "x:post:187000123456");
        assert_eq!(parsed.cid, "187000123456");
        assert_eq!(parsed.url, "https://x.com/alice/status/187000123456");

        let fallback = parse_x_post_response(&ok, "").unwrap();
        assert_eq!(fallback.url, "https://x.com/i/web/status/187000123456");

        let missing = XApiResponse {
            status: 200,
            body: json!({ "data": { "text": "hello" } }),
            retry_after_secs: None,
            rate_limit_reset: None,
        };
        assert_eq!(
            parse_x_post_response(&missing, "alice").unwrap_err().kind,
            PublishOutcomeClass::Unknown
        );
    }

    #[test]
    fn error_classification_matrix_never_says_bluesky_or_echoes_body() {
        let sentinel = "RAW_X_DETAIL_SENTINEL_999";
        let cases = [
            (XApiFailure::dial(), PublishOutcomeClass::Network, false),
            (XApiFailure::connect_timeout(), PublishOutcomeClass::Network, false),
            (XApiFailure::response_timeout(), PublishOutcomeClass::Unknown, false),
            (XApiFailure::disconnect(), PublishOutcomeClass::Unknown, false),
            (XApiFailure::body_read(), PublishOutcomeClass::Unknown, false),
            (XApiFailure::server(503), PublishOutcomeClass::Unknown, false),
            (XApiFailure::protocol(401, "unauthorized", sentinel), PublishOutcomeClass::AuthExpired, true),
            (XApiFailure::protocol(402, "credits-depleted", sentinel), PublishOutcomeClass::CreditsDepleted, false),
            (XApiFailure::protocol(403, "missing-scopes", sentinel), PublishOutcomeClass::AuthExpired, true),
            (XApiFailure::protocol(403, "client-forbidden", sentinel), PublishOutcomeClass::AccessDenied, false),
            (XApiFailure::protocol(403, "duplicate", sentinel), PublishOutcomeClass::ContentRejected, false),
            (XApiFailure::protocol(400, "invalid-request", sentinel), PublishOutcomeClass::ContentRejected, false),
            (XApiFailure::protocol(422, "unprocessable", sentinel), PublishOutcomeClass::ContentRejected, false),
            (XApiFailure::protocol(429, "usage-capped", sentinel), PublishOutcomeClass::RateLimited, false),
            (XApiFailure::protocol(429, "rate-limit-exceeded", sentinel).with_rate_headers(Some(45), Some(1700000045)), PublishOutcomeClass::RateLimited, false),
        ];
        for (failure, expected_kind, expected_reauth) in cases {
            let c = classify_x_failure(&failure, false);
            assert_eq!(c.kind, expected_kind, "{failure:?}");
            assert_eq!(c.manual_reauth, expected_reauth, "{failure:?}");
            assert!(!c.message.contains("Bluesky"), "{}", c.message);
            assert!(!c.message.contains(sentinel), "{}", c.message);
        }
        let oauth1_401 = classify_x_failure(&XApiFailure::protocol(401, "unauthorized", sentinel), true);
        assert!(oauth1_401.message.contains("clock"));
        let rl = classify_x_failure(
            &XApiFailure::protocol(429, "rate-limit-exceeded", sentinel).with_rate_headers(Some(45), None),
            false,
        );
        assert!(rl.message.contains("45 seconds"));
    }
}
