//! Synchronous HTTPS transport seam for batch-1 social adapters.
//!
//! Production transport strictly reuses `crevv_adapters::validate_public_url_443`
//! and `crevv_adapters::build_public_https_agent` (`allow_private = false`,
//! `literal_loopback = false`, port 443 only, no proxy, no redirects).
//! Errors never echo request URLs (which may contain bot tokens or webhook secrets)
//! or authorization headers.

use std::io::Read;
use std::time::Duration;

use serde_json::Value;
use ureq::http::header::{AUTHORIZATION, CONTENT_TYPE, USER_AGENT};

const DEFAULT_TIMEOUT: Duration = Duration::from_secs(15);
const UPLOAD_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
pub const SOCIAL_USER_AGENT: &str = "Crevv/0.1 (desktop publisher)";

#[derive(Debug, Clone, Default)]
pub struct SocialHttpRequest {
    pub method: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<String>,
    pub form_encoded: bool,
    /// Optional per-request response body cap in bytes. Defaults to 2 MB when `None`.
    pub max_response_bytes: Option<usize>,
}

#[derive(Debug, Clone)]
pub struct SocialHttpBytesRequest {
    pub method: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct SocialHttpResponse {
    pub status: u16,
    pub body: String,
}

impl SocialHttpResponse {
    pub fn json(&self) -> Option<Value> {
        serde_json::from_str(&self.body).ok()
    }
}

#[derive(Debug, Clone)]
pub struct SocialHttpResponseWithHeaders {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: String,
}

impl SocialHttpResponseWithHeaders {
    pub fn json(&self) -> Option<Value> {
        serde_json::from_str(&self.body).ok()
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SocialHttpErrorKind {
    InvalidUrl,
    Network,
    Timeout,
    ResponseTooLarge,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SocialHttpError {
    pub kind: SocialHttpErrorKind,
    /// Fixed secret-free message (never contains request URL or headers).
    pub message: &'static str,
}

pub trait SocialHttpTransport: Send {
    fn execute(&mut self, req: &SocialHttpRequest) -> Result<SocialHttpResponse, SocialHttpError>;

    /// Execute an HTTP request and return selected safe response headers
    /// (`location`, `x-ratelimit-*`, `ratelimit-*`, `retry-after`,
    /// `accept-ranges`, `content-type`, `content-length`).
    fn execute_with_headers(
        &mut self,
        req: &SocialHttpRequest,
    ) -> Result<SocialHttpResponseWithHeaders, SocialHttpError> {
        let resp = self.execute(req)?;
        Ok(SocialHttpResponseWithHeaders {
            status: resp.status,
            headers: Vec::new(),
            body: resp.body,
        })
    }

    /// Execute an HTTP request carrying raw binary bytes without string conversion.
    fn execute_bytes(
        &mut self,
        req: &SocialHttpBytesRequest,
    ) -> Result<SocialHttpResponse, SocialHttpError> {
        let _ = req;
        Err(SocialHttpError {
            kind: SocialHttpErrorKind::InvalidUrl,
            message: "Binary request body is not supported by this transport.",
        })
    }
}

/// Production HTTP transport backed by `crevv_adapters::build_public_https_agent`.
pub struct PinnedSocialHttpTransport;

impl PinnedSocialHttpTransport {
    fn extract_safe_headers(
        headers: &ureq::http::HeaderMap,
    ) -> Vec<(String, String)> {
        let mut out = Vec::new();
        for (name, val) in headers.iter() {
            let lower = name.as_str().to_ascii_lowercase();
            let keep = lower == "location"
                || lower == "retry-after"
                || lower == "accept-ranges"
                || lower == "content-type"
                || lower == "content-length"
                || lower.starts_with("x-ratelimit-")
                || lower.starts_with("ratelimit-");
            if !keep {
                continue;
            }
            if let Ok(s) = val.to_str() {
                out.push((lower, s.to_string()));
            }
        }
        out
    }

    fn read_response_with_headers(
        response: ureq::http::Response<ureq::Body>,
        max_bytes: usize,
    ) -> Result<SocialHttpResponseWithHeaders, SocialHttpError> {
        let status = response.status().as_u16();
        let headers = Self::extract_safe_headers(response.headers());
        let mut reader = response
            .into_body()
            .into_reader()
            .take((max_bytes + 1) as u64);
        let mut buf = Vec::new();
        reader.read_to_end(&mut buf).map_err(|_| SocialHttpError {
            kind: SocialHttpErrorKind::Network,
            message: "Failed reading server response.",
        })?;
        if buf.len() > max_bytes {
            return Err(SocialHttpError {
                kind: SocialHttpErrorKind::ResponseTooLarge,
                message: "Server response exceeded size limit.",
            });
        }
        let body = String::from_utf8_lossy(&buf).into_owned();
        Ok(SocialHttpResponseWithHeaders {
            status,
            headers,
            body,
        })
    }

    fn read_response(
        response: ureq::http::Response<ureq::Body>,
        max_bytes: usize,
    ) -> Result<SocialHttpResponse, SocialHttpError> {
        let r = Self::read_response_with_headers(response, max_bytes)?;
        Ok(SocialHttpResponse {
            status: r.status,
            body: r.body,
        })
    }

    fn map_ureq_error(err: ureq::Error) -> SocialHttpError {
        if matches!(err, ureq::Error::Timeout(_)) {
            SocialHttpError {
                kind: SocialHttpErrorKind::Timeout,
                message: "Request timed out.",
            }
        } else {
            SocialHttpError {
                kind: SocialHttpErrorKind::Network,
                message: "Network request failed.",
            }
        }
    }
}

impl PinnedSocialHttpTransport {
    fn send_request(
        req: &SocialHttpRequest,
    ) -> Result<ureq::http::Response<ureq::Body>, SocialHttpError> {
        let (_parsed, literal_ip) = crevv_adapters::validate_public_url_443(&req.url, "https")
            .map_err(|_| SocialHttpError {
                kind: SocialHttpErrorKind::InvalidUrl,
                message: "Endpoint must be a public HTTPS URL on port 443.",
            })?;

        let agent = crevv_adapters::build_public_https_agent(literal_ip, DEFAULT_TIMEOUT);

        let result = match req.method.as_str() {
            "GET" => {
                let mut builder = agent.get(&req.url).header(USER_AGENT, SOCIAL_USER_AGENT);
                for (k, v) in &req.headers {
                    builder = builder.header(k.as_str(), v.as_str());
                }
                builder.call()
            }
            "HEAD" => {
                let mut builder = agent.head(&req.url).header(USER_AGENT, SOCIAL_USER_AGENT);
                for (k, v) in &req.headers {
                    builder = builder.header(k.as_str(), v.as_str());
                }
                builder.call()
            }
            "POST" => {
                let mut builder = agent.post(&req.url).header(USER_AGENT, SOCIAL_USER_AGENT);
                let mut has_ct = false;
                for (k, v) in &req.headers {
                    if k.eq_ignore_ascii_case("content-type") {
                        has_ct = true;
                    }
                    if k.eq_ignore_ascii_case("authorization") {
                        builder = builder.header(AUTHORIZATION, v.as_str());
                    } else {
                        builder = builder.header(k.as_str(), v.as_str());
                    }
                }
                if !has_ct {
                    let ct = if req.form_encoded {
                        "application/x-www-form-urlencoded"
                    } else {
                        "application/json"
                    };
                    builder = builder.header(CONTENT_TYPE, ct);
                }
                let payload = req.body.as_deref().unwrap_or("");
                builder.send(payload)
            }
            _ => {
                return Err(SocialHttpError {
                    kind: SocialHttpErrorKind::InvalidUrl,
                    message: "Unsupported HTTP method.",
                });
            }
        };

        result.map_err(Self::map_ureq_error)
    }
}

impl SocialHttpTransport for PinnedSocialHttpTransport {
    fn execute(&mut self, req: &SocialHttpRequest) -> Result<SocialHttpResponse, SocialHttpError> {
        let response = Self::send_request(req)?;
        Self::read_response(response, req.max_response_bytes.unwrap_or(MAX_RESPONSE_BYTES))
    }

    fn execute_with_headers(
        &mut self,
        req: &SocialHttpRequest,
    ) -> Result<SocialHttpResponseWithHeaders, SocialHttpError> {
        let response = Self::send_request(req)?;
        Self::read_response_with_headers(
            response,
            req.max_response_bytes.unwrap_or(MAX_RESPONSE_BYTES),
        )
    }

    fn execute_bytes(
        &mut self,
        req: &SocialHttpBytesRequest,
    ) -> Result<SocialHttpResponse, SocialHttpError> {
        let (_parsed, literal_ip) = crevv_adapters::validate_public_url_443(&req.url, "https")
            .map_err(|_| SocialHttpError {
                kind: SocialHttpErrorKind::InvalidUrl,
                message: "Endpoint must be a public HTTPS URL on port 443.",
            })?;

        let agent = crevv_adapters::build_public_https_agent(literal_ip, UPLOAD_TIMEOUT);

        let result = match req.method.as_str() {
            "POST" => {
                let mut builder = agent.post(&req.url).header(USER_AGENT, SOCIAL_USER_AGENT);
                for (k, v) in &req.headers {
                    if k.eq_ignore_ascii_case("authorization") {
                        builder = builder.header(AUTHORIZATION, v.as_str());
                    } else if k.eq_ignore_ascii_case("content-type") {
                        builder = builder.header(CONTENT_TYPE, v.as_str());
                    } else {
                        builder = builder.header(k.as_str(), v.as_str());
                    }
                }
                builder.send(req.body.as_slice())
            }
            "PUT" => {
                let mut builder = agent.put(&req.url).header(USER_AGENT, SOCIAL_USER_AGENT);
                for (k, v) in &req.headers {
                    if k.eq_ignore_ascii_case("authorization") {
                        builder = builder.header(AUTHORIZATION, v.as_str());
                    } else if k.eq_ignore_ascii_case("content-type") {
                        builder = builder.header(CONTENT_TYPE, v.as_str());
                    } else {
                        builder = builder.header(k.as_str(), v.as_str());
                    }
                }
                builder.send(req.body.as_slice())
            }
            _ => {
                return Err(SocialHttpError {
                    kind: SocialHttpErrorKind::InvalidUrl,
                    message: "Unsupported HTTP method.",
                });
            }
        };

        let response = result.map_err(Self::map_ureq_error)?;
        Self::read_response(response, MAX_RESPONSE_BYTES)
    }
}

/// Normalize and strictly validate a user-entered self-hosted instance/site URL.
/// Rejects non-HTTPS, non-443 ports, userinfo, private/loopback/local hosts,
/// queries, and fragments. Returns `(origin_without_trailing_slash, host)`.
pub fn normalize_public_instance_url(raw: &str) -> Result<(String, String), &'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Instance domain is required.");
    }
    let with_scheme = if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("https://{trimmed}")
    };
    let (parsed, _literal_ip) = crevv_adapters::validate_public_url_443(&with_scheme, "https")
        .map_err(|_| "Only public HTTPS domains on port 443 are allowed.")?;
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("Instance URL must not include query parameters or fragments.");
    }
    let host = parsed
        .host_str()
        .ok_or("Instance domain is required.")?
        .to_ascii_lowercase();
    if host == "localhost"
        || host.ends_with(".local")
        || host.ends_with(".localhost")
        || host.ends_with(".internal")
        || !host.contains('.')
    {
        return Err("Instance must be a public domain name.");
    }
    let path = parsed.path().trim_end_matches('/');
    if path.contains("..") || path.contains('\\') {
        return Err("Invalid instance path.");
    }
    let base = if path.is_empty() {
        format!("https://{host}")
    } else {
        format!("https://{host}{path}")
    };
    Ok((base, host))
}

/// Validate a Discord incoming webhook URL strictly.
pub fn validate_discord_webhook_url(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim();
    let (parsed, _) = crevv_adapters::validate_public_url_443(trimmed, "https")
        .map_err(|_| "Webhook URL must be a valid Discord HTTPS webhook.")?;
    let host = parsed
        .host_str()
        .map(|h| h.to_ascii_lowercase())
        .unwrap_or_default();
    if !matches!(
        host.as_str(),
        "discord.com" | "ptb.discord.com" | "canary.discord.com"
    ) {
        return Err("Webhook URL must point to discord.com.");
    }
    if !parsed.path().starts_with("/api/webhooks/") || parsed.path().len() <= "/api/webhooks/".len() {
        return Err("Webhook URL must start with /api/webhooks/.");
    }
    if let Some(q) = parsed.query() {
        if q != "wait=true" {
            return Err("Webhook URL may only include ?wait=true.");
        }
    }
    if parsed.fragment().is_some() {
        return Err("Webhook URL must not include a fragment.");
    }
    Ok(trimmed.to_string())
}

/// Validate a Slack incoming webhook URL strictly.
pub fn validate_slack_webhook_url(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim();
    let (parsed, _) = crevv_adapters::validate_public_url_443(trimmed, "https")
        .map_err(|_| "Webhook URL must be a valid Slack HTTPS webhook.")?;
    if parsed.host_str().map(|h| h.to_ascii_lowercase()).as_deref() != Some("hooks.slack.com") {
        return Err("Webhook URL must point to hooks.slack.com.");
    }
    if !parsed.path().starts_with("/services/") || parsed.path().len() <= "/services/".len() {
        return Err("Webhook URL must start with /services/.");
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("Webhook URL must not include query parameters or fragments.");
    }
    Ok(trimmed.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_safe_headers_keeps_podcast_and_ratelimit_headers_only() {
        let mut map = ureq::http::HeaderMap::new();
        map.insert("accept-ranges", "bytes".parse().unwrap());
        map.insert("content-type", "audio/mpeg".parse().unwrap());
        map.insert("content-length", "123456".parse().unwrap());
        map.insert("location", "https://feeds.example.com/final.xml".parse().unwrap());
        map.insert("retry-after", "30".parse().unwrap());
        map.insert("x-ratelimit-remaining", "9".parse().unwrap());
        map.insert("set-cookie", "session=secret".parse().unwrap());
        map.insert("authorization", "Bearer secret".parse().unwrap());

        let kept = PinnedSocialHttpTransport::extract_safe_headers(&map);
        let has = |k: &str, v: &str| kept.iter().any(|(hk, hv)| hk == k && hv == v);
        assert!(has("accept-ranges", "bytes"));
        assert!(has("content-type", "audio/mpeg"));
        assert!(has("content-length", "123456"));
        assert!(has("location", "https://feeds.example.com/final.xml"));
        assert!(has("retry-after", "30"));
        assert!(has("x-ratelimit-remaining", "9"));
        assert!(!kept.iter().any(|(hk, _)| hk == "set-cookie" || hk == "authorization"));
    }

    #[test]
    fn read_response_enforces_default_and_custom_max_response_bytes() {
        let body = "a".repeat(64);
        let ok_resp = ureq::http::Response::builder()
            .status(200)
            .header("accept-ranges", "bytes")
            .body(ureq::Body::builder().data(body.clone()))
            .unwrap();
        let parsed = PinnedSocialHttpTransport::read_response_with_headers(ok_resp, 64).unwrap();
        assert_eq!(parsed.status, 200);
        assert_eq!(parsed.header("accept-ranges"), Some("bytes"));
        assert_eq!(parsed.body.len(), 64);

        let too_big = ureq::http::Response::builder()
            .status(200)
            .body(ureq::Body::builder().data(body))
            .unwrap();
        let err = PinnedSocialHttpTransport::read_response_with_headers(too_big, 63).unwrap_err();
        assert_eq!(err.kind, SocialHttpErrorKind::ResponseTooLarge);
    }

    #[test]
    fn head_request_rejects_private_or_http_url_without_echoing_secret() {
        let mut transport = PinnedSocialHttpTransport;
        let err = transport
            .execute_with_headers(&SocialHttpRequest {
                method: "HEAD".into(),
                url: "http://127.0.0.1/private-audio.mp3?token=secret".into(),
                headers: vec![("Range".into(), "bytes=0-1".into())],
                ..Default::default()
            })
            .unwrap_err();
        assert_eq!(err.kind, SocialHttpErrorKind::InvalidUrl);
        assert!(!err.message.contains("secret"));
    }
}
