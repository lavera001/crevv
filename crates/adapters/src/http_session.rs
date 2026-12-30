//! Synchronous Streamable HTTP (`2026-07-28`) client transport for MCP.
//!
//! Client-only: never opens a listening socket, never follows `3xx` redirects,
//! ignores proxy environment variables, enforces HTTPS outside literal
//! `127.0.0.1`/`[::1]` endpoints, checks every resolved IP against the SSRF
//! deny-list (with private RFC1918/ULA ranges denied by default), caps both
//! JSON and SSE response bodies, and never echoes credentials or raw HTTP
//! peer errors.

use std::fmt::Debug;
use std::io::{BufRead, BufReader, Read};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, Instant};

use std::collections::HashMap;

use ureq::config::Config;
use ureq::http::HeaderValue;
use ureq::http::Uri;
use ureq::tls::{RootCerts, TlsConfig};
use ureq::unversioned::resolver::{DefaultResolver, ResolvedSocketAddrs, Resolver};
use ureq::unversioned::transport::{DefaultConnector, NextTimeout};
use ureq::Agent;

use super::peer_error_from;
use crate::AdapterError;

/// TCP/TLS connect timeout for remote MCP HTTP endpoints (SPEC D6).
pub(crate) const HTTP_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);

/// Maximum decoded JSON or cumulative SSE response body size (8 MiB, SPEC D6).
pub(crate) const DEFAULT_HTTP_MAX_BODY_BYTES: usize = 8 * 1024 * 1024;

/// Supported protocol version carried by `MCP-Protocol-Version` and `_meta`.
pub(crate) const HTTP_PROTOCOL_VERSION: &str = "2026-07-28";

/// Legacy protocol version for the `2025-11-25` HTTP session handshake.
pub(crate) const LEGACY_PROTOCOL_VERSION: &str = "2025-11-25";

/// Reserved header names that must never appear in `x-mcp-header` (case-insensitive).
/// Per SPEC-MCP-HTTP-EXT-001 v0.4 §2.3 and D1.
pub(crate) const RESERVED_HEADERS: &[&str] = &[
    "host",
    "authorization",
    "proxy-authorization",
    "accept",
    "accept-encoding",
    "content-type",
    "content-length",
    "transfer-encoding",
    "connection",
    "te",
    "trailer",
    "upgrade",
    "user-agent",
    "cookie",
    "set-cookie",
    "referer",
    "origin",
    "x-forwarded-for",
    "x-forwarded-proto",
    "x-forwarded-host",
    "x-real-ip",
    "mcp-protocol-version",
    "mcp-session-id",
    "mcp-method",
    "mcp-name",
    "last-event-id",
    "x-mcp-header",
];

/// Maximum number of custom headers allowed in `x-mcp-header`.
pub(crate) const MAX_CUSTOM_HEADERS: usize = 16;
/// Maximum length of a single header name (RFC 9110 token).
pub(crate) const MAX_HEADER_NAME_LEN: usize = 128;
/// Maximum length of a single header value.
pub(crate) const MAX_HEADER_VALUE_LEN: usize = 4096;

/// Validate `x-mcp-header` params object.
///
/// Returns `Ok(Vec<(String, String)>)` of validated (name, value) pairs on success,
/// or `Err(String)` with a redacted error message (never echoes header values).
pub fn validate_mcp_headers(params: &serde_json::Value) -> Result<Vec<(String, String)>, String> {
    let obj = params
        .as_object()
        .ok_or_else(|| "invalid x-mcp-header: must be a JSON object".to_string())?;

    if obj.len() > MAX_CUSTOM_HEADERS {
        return Err(format!(
            "invalid x-mcp-header: too many headers (max {})",
            MAX_CUSTOM_HEADERS
        ));
    }

    let mut seen = HashMap::new();
    let mut result = Vec::with_capacity(obj.len());

    for (k, v) in obj {
        let key_lower = k.to_ascii_lowercase();

        // Check reserved headers (case-insensitive)
        if RESERVED_HEADERS.iter().any(|r| r.eq_ignore_ascii_case(k)) {
            return Err(format!(
                "invalid x-mcp-header: reserved header name '{}'",
                k
            ));
        }

        // RFC 9110 token validation for header name
        if k.is_empty() || k.len() > MAX_HEADER_NAME_LEN {
            return Err(format!(
                "invalid x-mcp-header: header name length must be 1..{}",
                MAX_HEADER_NAME_LEN
            ));
        }
        if !k
            .chars()
            .all(|c| c.is_ascii_graphic() && !"()<>@,;:\\\"/[]?={}".contains(c))
        {
            return Err(format!(
                "invalid x-mcp-header: header name '{}' is not a valid token",
                k
            ));
        }

        // Case-insensitive duplicate detection
        if seen.contains_key(&key_lower) {
            return Err(format!(
                "invalid x-mcp-header: duplicate header name '{}' (case-insensitive)",
                k
            ));
        }
        seen.insert(key_lower, ());

        // Value must be a string
        let value = v
            .as_str()
            .ok_or_else(|| format!("invalid x-mcp-header: value for '{}' must be a string", k))?;

        // No control characters except horizontal tab/space (but we trim later)
        if value.chars().any(|c| c.is_control() && c != '\t') {
            return Err(format!(
                "invalid x-mcp-header: value for '{}' contains control characters",
                k
            ));
        }

        // No CR/LF/NUL
        if value.contains('\r') || value.contains('\n') || value.contains('\0') {
            return Err(format!(
                "invalid x-mcp-header: value for '{}' contains CR/LF/NUL",
                k
            ));
        }

        // Length limit
        if value.len() > MAX_HEADER_VALUE_LEN {
            return Err(format!(
                "invalid x-mcp-header: value for '{}' too long (max {})",
                k, MAX_HEADER_VALUE_LEN
            ));
        }

        // Trim leading/trailing whitespace (per HTTP field value semantics)
        let trimmed = value.trim().to_string();
        result.push((k.clone(), trimmed));
    }

    Ok(result)
}

/// Validated remote MCP Streamable HTTP endpoint configuration.
#[derive(Debug, Clone)]
pub(crate) struct HttpEndpointConfig {
    pub(crate) url: String,
    pub(crate) authorization: Option<String>,
    pub(crate) allow_private: bool,
    pub(crate) is_loopback_literal: bool,
    pub(crate) literal_ip: Option<IpAddr>,
}

/// Pluggable DNS lookup seam so tests can inject deterministic IP lists.
pub trait DnsLookup: Debug + Send + Sync + 'static {
    fn resolve_addrs(
        &self,
        uri: &Uri,
        config: &Config,
        timeout: NextTimeout,
    ) -> Result<Vec<SocketAddr>, ureq::Error>;
}

#[derive(Debug, Default)]
struct SystemDnsLookup;

impl DnsLookup for SystemDnsLookup {
    fn resolve_addrs(
        &self,
        uri: &Uri,
        config: &Config,
        timeout: NextTimeout,
    ) -> Result<Vec<SocketAddr>, ureq::Error> {
        let addrs = DefaultResolver::default().resolve(uri, config, timeout)?;
        Ok(addrs.into_iter().copied().collect())
    }
}

/// Resolver that validates every candidate IP before any socket is dialed and
/// pins the validated addresses to prevent DNS-rebinding TOCTOU.
#[derive(Debug)]
pub struct PinnedDnsResolver {
    pub allow_private: bool,
    pub is_loopback_literal: bool,
    pub literal_ip: Option<IpAddr>,
    pub lookup: Arc<dyn DnsLookup>,
}

impl Resolver for PinnedDnsResolver {
    fn resolve(
        &self,
        uri: &Uri,
        config: &Config,
        timeout: NextTimeout,
    ) -> Result<ResolvedSocketAddrs, ureq::Error> {
        let port = uri
            .port_u16()
            .or_else(|| match uri.scheme_str() {
                Some("https") => Some(443),
                Some("http") => Some(80),
                _ => None,
            })
            .ok_or(ureq::Error::HostNotFound)?;

        if let Some(ip) = self.literal_ip {
            if !is_ip_allowed(ip, self.allow_private, self.is_loopback_literal) {
                return Err(ureq::Error::HostNotFound);
            }
            let mut pinned = self.empty();
            pinned.push(SocketAddr::new(ip, port));
            return Ok(pinned);
        }

        let candidates = self.lookup.resolve_addrs(uri, config, timeout)?;
        if candidates.is_empty() {
            return Err(ureq::Error::HostNotFound);
        }
        // Reject the whole resolution if *any* candidate belongs to a denied
        // range (metadata, link-local, loopback via DNS, or unapproved private).
        for addr in &candidates {
            if !is_ip_allowed(addr.ip(), self.allow_private, false) {
                return Err(ureq::Error::HostNotFound);
            }
        }
        let mut pinned = self.empty();
        for addr in candidates.into_iter().take(16) {
            pinned.push(addr);
        }
        if pinned.is_empty() {
            return Err(ureq::Error::HostNotFound);
        }
        Ok(pinned)
    }
}

/// Validate endpoint URL and optional authorization value without making any
/// network call or echoing secrets in error messages.
pub(crate) fn validate_http_config(
    raw_url: &str,
    auth: Option<&str>,
    allow_private: bool,
) -> Result<HttpEndpointConfig, String> {
    let authorization = match auth {
        Some(raw_auth) => Some(validate_http_auth(raw_auth)?),
        None => None,
    };

    if raw_url.trim() != raw_url || raw_url.is_empty() || raw_url.chars().any(|c| c.is_control()) {
        return Err("invalid HTTP adapter endpoint URL".to_string());
    }

    let parsed =
        url::Url::parse(raw_url).map_err(|_| "invalid HTTP adapter endpoint URL".to_string())?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("HTTP adapter endpoint must not include userinfo".to_string());
    }
    if parsed.fragment().is_some() {
        return Err("HTTP adapter endpoint must not include a fragment".to_string());
    }

    let host_str = parsed
        .host_str()
        .filter(|h| !h.is_empty())
        .ok_or_else(|| "HTTP adapter endpoint must include a host".to_string())?;

    let literal_ip = match parsed.host() {
        Some(url::Host::Ipv4(ip)) => Some(IpAddr::V4(ip)),
        Some(url::Host::Ipv6(ip)) => Some(IpAddr::V6(ip)),
        _ => None,
    };
    let is_loopback_literal = matches!(
        literal_ip,
        Some(IpAddr::V4(v4)) if v4 == Ipv4Addr::LOCALHOST
    ) || matches!(
        literal_ip,
        Some(IpAddr::V6(v6)) if v6 == Ipv6Addr::LOCALHOST
    );

    match parsed.scheme() {
        "https" => {}
        "http" if is_loopback_literal => {}
        "http" => {
            return Err(format!(
                "plain HTTP endpoint is only allowed for 127.0.0.1 or [::1], got host {host_str}"
            ));
        }
        other => {
            return Err(format!(
                "unsupported HTTP adapter URL scheme: {other} (expected https)"
            ));
        }
    }

    if parsed.port_or_known_default().is_none_or(|port| port == 0) {
        return Err("HTTP adapter endpoint must specify a valid port".to_string());
    }

    Ok(HttpEndpointConfig {
        url: parsed.to_string(),
        authorization,
        allow_private,
        is_loopback_literal,
        literal_ip,
    })
}

fn validate_http_auth(raw: &str) -> Result<String, String> {
    if raw.chars().any(|c| c.is_control()) {
        return Err("HTTP adapter authorization header contains control characters".to_string());
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("HTTP adapter authorization header must not be empty".to_string());
    }
    let formatted = if trimmed.contains(char::is_whitespace) {
        let parts: Vec<&str> = trimmed.split(' ').collect();
        if parts.len() != 2
            || parts[0].is_empty()
            || parts[1].is_empty()
            || parts[0].contains(char::is_whitespace)
            || parts[1].contains(char::is_whitespace)
        {
            return Err("invalid HTTP adapter authorization header format".to_string());
        }
        trimmed.to_string()
    } else {
        format!("Bearer {trimmed}")
    };
    if HeaderValue::from_str(&formatted).is_err() {
        return Err("invalid HTTP adapter authorization header".to_string());
    }
    Ok(formatted)
}

/// Evaluate whether `ip` is permitted for outbound connection.
///
/// Loopback is permitted *only* when the endpoint was configured as a literal
/// `127.0.0.1` or `[::1]`. Link-local metadata (`169.254/16`, `fe80::/10`),
/// CGNAT (`100.64/10`), unspecified, multicast, and broadcast addresses are
/// always denied regardless of `allow_private`.
pub fn is_ip_allowed(ip: IpAddr, allow_private: bool, literal_loopback: bool) -> bool {
    let normalized = match ip {
        IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => IpAddr::V4(v4),
            None => IpAddr::V6(v6),
        },
        v4 => v4,
    };

    if literal_loopback {
        return match normalized {
            IpAddr::V4(v4) => v4 == Ipv4Addr::LOCALHOST,
            IpAddr::V6(v6) => v6 == Ipv6Addr::LOCALHOST,
        };
    }

    match normalized {
        IpAddr::V4(v4) => {
            let [a, b, c, _d] = v4.octets();
            if v4.is_unspecified()
                || v4.is_loopback()
                || v4.is_link_local()
                || v4.is_multicast()
                || v4.is_broadcast()
                || v4.is_documentation()
                // 100.64.0.0/10 CGNAT
                || (a == 100 && (b & 0b1100_0000) == 64)
                // 192.0.0.0/24 IETF protocol assignments
                || (a == 192 && b == 0 && c == 0)
                // 198.18.0.0/15 benchmarking
                || (a == 198 && (b == 18 || b == 19))
                // 240.0.0.0/4 reserved
                || a >= 240
            {
                return false;
            }
            if v4.is_private() {
                return allow_private;
            }
            true
        }
        IpAddr::V6(v6) => {
            let seg0 = v6.segments()[0];
            let seg1 = v6.segments()[1];
            let is_link_local = (seg0 & 0xffc0) == 0xfe80;
            let is_documentation = seg0 == 0x2001 && seg1 == 0x0db8;
            if v6.is_unspecified()
                || v6.is_loopback()
                || v6.is_multicast()
                || is_link_local
                || is_documentation
            {
                return false;
            }
            let is_ula = (seg0 & 0xfe00) == 0xfc00;
            if is_ula {
                return allow_private;
            }
            true
        }
    }
}

/// Validate a public HTTPS or WSS URL strictly for port 443 with no userinfo,
/// no private/loopback/link-local literal IPs, and no control characters.
pub fn validate_public_url_443(
    raw: &str,
    allowed_scheme: &str,
) -> Result<(url::Url, Option<IpAddr>), String> {
    if raw.is_empty() || raw.trim() != raw || raw.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("invalid endpoint URL".to_string());
    }
    let parsed = url::Url::parse(raw).map_err(|_| "invalid endpoint URL".to_string())?;
    if parsed.scheme() != allowed_scheme {
        return Err(format!("endpoint scheme must be {allowed_scheme}"));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("endpoint URL must not include credentials".to_string());
    }
    if let Some(port) = parsed.port() {
        if port != 443 {
            return Err("endpoint port must be 443".to_string());
        }
    }
    if parsed.host_str().is_none_or(|h| h.is_empty()) {
        return Err("endpoint URL must include a host".to_string());
    }
    let literal_ip = match parsed.host() {
        Some(url::Host::Ipv4(ip)) => Some(IpAddr::V4(ip)),
        Some(url::Host::Ipv6(ip)) => Some(IpAddr::V6(ip)),
        _ => None,
    };
    if let Some(ip) = literal_ip {
        if !is_ip_allowed(ip, false, false) {
            return Err("endpoint host is not a public address".to_string());
        }
    }
    Ok((parsed, literal_ip))
}

/// Build a strict public-only HTTPS `ureq::Agent` pinned to port 443 with
/// `allow_private = false`, `literal_loopback = false`, no proxy, and no redirects.
pub fn build_public_https_agent(literal_ip: Option<IpAddr>, timeout: Duration) -> Agent {
    build_public_https_agent_with_lookup(literal_ip, timeout, Arc::new(SystemDnsLookup))
}

/// Testable variant of [`build_public_https_agent`] accepting a custom DNS lookup.
pub fn build_public_https_agent_with_lookup(
    literal_ip: Option<IpAddr>,
    timeout: Duration,
    lookup: Arc<dyn DnsLookup>,
) -> Agent {
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let tls_config = TlsConfig::builder()
        .root_certs(RootCerts::WebPki)
        .unversioned_rustls_crypto_provider(provider)
        .build();
    let agent_config = Config::builder()
        .proxy(None)
        .max_redirects(0)
        .http_status_as_error(false)
        .https_only(true)
        .timeout_connect(Some(timeout))
        .timeout_global(Some(timeout))
        .tls_config(tls_config)
        .build();
    let resolver = PinnedDnsResolver {
        allow_private: false,
        is_loopback_literal: false,
        literal_ip,
        lookup,
    };
    Agent::with_parts(agent_config, DefaultConnector::default(), resolver)
}

/// Resolve a public hostname strictly on port 443, rejecting the entire
/// resolution if any returned address is private, loopback, link-local, or reserved.
pub fn resolve_public_host_443(host: &str, literal_ip: Option<IpAddr>) -> Result<Vec<SocketAddr>, String> {
    if let Some(ip) = literal_ip {
        if !is_ip_allowed(ip, false, false) {
            return Err("host resolves to a disallowed IP address".to_string());
        }
        return Ok(vec![SocketAddr::new(ip, 443)]);
    }
    use std::net::ToSocketAddrs;
    let addrs: Vec<SocketAddr> = (host, 443u16)
        .to_socket_addrs()
        .map_err(|_| "failed to resolve host".to_string())?
        .collect();
    if addrs.is_empty() {
        return Err("host resolved to no addresses".to_string());
    }
    for addr in &addrs {
        if !is_ip_allowed(addr.ip(), false, false) {
            return Err("host resolves to a disallowed IP address".to_string());
        }
    }
    Ok(addrs.into_iter().take(16).collect())
}

/// Synchronous Streamable HTTP client bound to one validated endpoint.
#[derive(Debug)]
pub(crate) struct HttpClient {
    config: HttpEndpointConfig,
    agent: Agent,
    max_body_bytes: usize,
    /// Negotiated protocol version for this session (default: 2026-07-28).
    protocol_version: String,
    /// Session ID from `Mcp-Session-Id` header (None for stateless 2026-07-28 mode).
    session_id: Option<String>,
}

impl HttpClient {
    pub(crate) fn new(config: HttpEndpointConfig) -> Self {
        Self::new_with_lookup(config, Arc::new(SystemDnsLookup))
    }

    pub(crate) fn new_with_lookup(config: HttpEndpointConfig, lookup: Arc<dyn DnsLookup>) -> Self {
        // `ring` avoids `aws-lc-rs`'s `cmake` build requirement on minimal hosts.
        #[allow(deprecated)]
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let tls_config = TlsConfig::builder()
            .root_certs(RootCerts::WebPki)
            .unversioned_rustls_crypto_provider(provider)
            .build();
        let agent_config = Config::builder()
            .proxy(None)
            .max_redirects(0)
            .http_status_as_error(false)
            .https_only(!config.is_loopback_literal)
            .timeout_connect(Some(HTTP_CONNECT_TIMEOUT))
            .tls_config(tls_config)
            .build();
        let resolver = PinnedDnsResolver {
            allow_private: config.allow_private,
            is_loopback_literal: config.is_loopback_literal,
            literal_ip: config.literal_ip,
            lookup,
        };
        let agent = Agent::with_parts(agent_config, DefaultConnector::default(), resolver);
        Self {
            config,
            agent,
            max_body_bytes: DEFAULT_HTTP_MAX_BODY_BYTES,
            protocol_version: HTTP_PROTOCOL_VERSION.to_string(),
            session_id: None,
        }
    }

    #[cfg(test)]
    pub(crate) fn set_max_body_bytes(&mut self, max_body_bytes: usize) {
        self.max_body_bytes = max_body_bytes;
    }

    /// Get the current protocol version.
    #[allow(dead_code)]
    pub(crate) fn protocol_version(&self) -> &str {
        &self.protocol_version
    }

    /// Get the current session ID.
    #[allow(dead_code)]
    pub(crate) fn session_id(&self) -> Option<&str> {
        self.session_id.as_deref()
    }

    /// Set the session ID (called after successful legacy handshake).
    #[allow(dead_code)]
    pub(crate) fn set_session_id(&mut self, session_id: String) {
        self.session_id = Some(session_id);
    }

    /// Set the protocol version (called after successful legacy handshake).
    #[allow(dead_code)]
    pub(crate) fn set_protocol_version(&mut self, version: String) {
        self.protocol_version = version;
    }

    /// Clear session state (called on close/reap).
    #[allow(dead_code)]
    pub(crate) fn clear_session(&mut self) {
        self.session_id = None;
        self.protocol_version = HTTP_PROTOCOL_VERSION.to_string();
    }

    /// Perform one synchronous JSON-RPC exchange over Streamable HTTP POST.
    ///
    /// Returns `Err(AdapterError::McpCold)` on any transport failure, SSRF/IP
    /// refusal, `3xx` redirect, `401`/`403`/`405`/`429`/`5xx`, `202`, body
    /// limit violation, or malformed response, without echoing credentials or
    /// HTTP peer text. Returns `Err(AdapterError::McpToolError(...))` for
    /// JSON-RPC `error` payloads (including `400`/`404` JSON-RPC errors).
    pub(crate) fn post_json_rpc(
        &self,
        request: &serde_json::Value,
        expected_id: u64,
        timeout: Duration,
        on_notification: &mut dyn FnMut(&serde_json::Value),
    ) -> Result<serde_json::Value, AdapterError> {
        let body_bytes = serde_json::to_vec(request).map_err(|_| AdapterError::McpCold)?;
        let method = request
            .get("method")
            .and_then(|v| v.as_str())
            .ok_or(AdapterError::McpCold)?;

        let mut builder = self
            .agent
            .post(&self.config.url)
            .config()
            .timeout_global(Some(timeout))
            .build()
            .header("Accept", "application/json, text/event-stream")
            .header("Content-Type", "application/json")
            .header("MCP-Protocol-Version", HTTP_PROTOCOL_VERSION)
            .header("Mcp-Method", method);

        if let Some(mcp_name) = mcp_name_for(method, request.get("params")) {
            builder = builder.header("Mcp-Name", mcp_name);
        }
        if let Some(auth) = &self.config.authorization {
            builder = builder.header("Authorization", auth.as_str());
        }

        let mut response = builder
            .send(body_bytes.as_slice())
            .map_err(|_| AdapterError::McpCold)?;

        let status = response.status().as_u16();
        let content_type = response
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .and_then(|ct| ct.split(';').next())
            .map(str::trim)
            .unwrap_or("")
            .to_ascii_lowercase();

        if let Some(len) = response.body().content_length() {
            if len > self.max_body_bytes as u64 {
                return Err(AdapterError::McpCold);
            }
        }

        if status == 400 || status == 404 {
            let text = read_capped_string(response.body_mut(), self.max_body_bytes)?;
            let value: serde_json::Value =
                serde_json::from_str(&text).map_err(|_| AdapterError::McpCold)?;
            if !id_matches_or_null(&value, expected_id) {
                return Err(AdapterError::McpCold);
            }
            let error = value.get("error").ok_or(AdapterError::McpCold)?;
            if !is_valid_json_rpc_error(error) {
                return Err(AdapterError::McpCold);
            }
            return Err(peer_error_from(error));
        }

        if status != 200 {
            return Err(AdapterError::McpCold);
        }

        match content_type.as_str() {
            "application/json" => {
                let text = read_capped_string(response.body_mut(), self.max_body_bytes)?;
                let value: serde_json::Value =
                    serde_json::from_str(&text).map_err(|_| AdapterError::McpCold)?;
                classify_response_frame(value, expected_id)
            }
            "text/event-stream" => {
                let deadline = Instant::now() + timeout;
                let reader = response
                    .body_mut()
                    .with_config()
                    .limit(self.max_body_bytes as u64)
                    .reader();
                read_sse_response(reader, expected_id, deadline, on_notification)
            }
            _ => Err(AdapterError::McpCold),
        }
    }

    /// Perform a JSON-RPC exchange with additional custom headers.
    ///
    /// Used for `x-mcp-header` passthrough and legacy handshake requests.
    pub(crate) fn post_json_rpc_with_headers(
        &self,
        request: &serde_json::Value,
        expected_id: u64,
        timeout: Duration,
        on_notification: &mut dyn FnMut(&serde_json::Value),
        custom_headers: &[(String, String)],
    ) -> Result<serde_json::Value, AdapterError> {
        let body_bytes = serde_json::to_vec(request).map_err(|_| AdapterError::McpCold)?;
        let method = request
            .get("method")
            .and_then(|v| v.as_str())
            .ok_or(AdapterError::McpCold)?;

        let mut builder = self
            .agent
            .post(&self.config.url)
            .config()
            .timeout_global(Some(timeout))
            .build()
            .header("Accept", "application/json, text/event-stream")
            .header("Content-Type", "application/json")
            .header("MCP-Protocol-Version", self.protocol_version.as_str())
            .header("Mcp-Method", method);

        if let Some(mcp_name) = mcp_name_for(method, request.get("params")) {
            builder = builder.header("Mcp-Name", mcp_name);
        }
        if let Some(session_id) = &self.session_id {
            builder = builder.header("Mcp-Session-Id", session_id.as_str());
        }
        if let Some(auth) = &self.config.authorization {
            builder = builder.header("Authorization", auth.as_str());
        }
        for (name, value) in custom_headers {
            builder = builder.header(name.as_str(), value.as_str());
        }

        let mut response = builder
            .send(body_bytes.as_slice())
            .map_err(|_| AdapterError::McpCold)?;

        let status = response.status().as_u16();
        let content_type = response
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .and_then(|ct| ct.split(';').next())
            .map(str::trim)
            .unwrap_or("")
            .to_ascii_lowercase();

        if let Some(len) = response.body().content_length() {
            if len > self.max_body_bytes as u64 {
                return Err(AdapterError::McpCold);
            }
        }

        // Session-bound 404: with an active `Mcp-Session-Id` (legacy
        // `2025-11-25` stateful mode) any 404 means the session expired, so
        // it is checked before the JSON-RPC error branch below. Otherwise a
        // JSON-RPC error body on 404 would be returned as a live-session peer
        // error and the expiry would be missed.
        if status == 404 && self.session_id.is_some() {
            return Err(AdapterError::McpCold);
        }

        if status == 400 || status == 404 {
            let text = read_capped_string(response.body_mut(), self.max_body_bytes)?;
            let value: serde_json::Value =
                serde_json::from_str(&text).map_err(|_| AdapterError::McpCold)?;
            if !id_matches_or_null(&value, expected_id) {
                return Err(AdapterError::McpCold);
            }
            let error = value.get("error").ok_or(AdapterError::McpCold)?;
            if !is_valid_json_rpc_error(error) {
                return Err(AdapterError::McpCold);
            }
            return Err(peer_error_from(error));
        }

        if status != 200 {
            return Err(AdapterError::McpCold);
        }

        match content_type.as_str() {
            "application/json" => {
                let text = read_capped_string(response.body_mut(), self.max_body_bytes)?;
                let value: serde_json::Value =
                    serde_json::from_str(&text).map_err(|_| AdapterError::McpCold)?;
                classify_response_frame(value, expected_id)
            }
            "text/event-stream" => {
                let deadline = Instant::now() + timeout;
                let reader = response
                    .body_mut()
                    .with_config()
                    .limit(self.max_body_bytes as u64)
                    .reader();
                read_sse_response(reader, expected_id, deadline, on_notification)
            }
            _ => Err(AdapterError::McpCold),
        }
    }

    /// Perform the `2025-11-25` legacy handshake: POST `initialize` -> POST `notifications/initialized`.
    ///
    /// Returns `Ok(())` on success with `session_id` and `protocol_version` updated internally.
    /// Returns `Err(AdapterError::McpCold)` on any failure (transport, validation, peer error).
    pub(crate) fn handshake_legacy_2025_11_25(
        &mut self,
        timeout: Duration,
        custom_headers: &[(String, String)],
    ) -> Result<(), AdapterError> {
        let id = crate::next_session_id();
        let initialize_req = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "initialize",
            "params": {
                "protocolVersion": LEGACY_PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": { "name": "crevv", "version": "0.0.0" },
            },
        });

        let mut notes = Vec::new();
        let _initialize_resp = self.post_json_rpc_with_headers(
            &initialize_req,
            id,
            timeout,
            &mut |frame| notes.push(frame.clone()),
            custom_headers,
        )?;

        // Extract Mcp-Session-Id from response headers (ureq doesn't expose response headers easily here).
        // The handshake is performed via post_json_rpc_with_headers which sends the request
        // but we need to capture the response headers. Since ureq's response is consumed,
        // we need a different approach. For now, we'll do a direct request to capture headers.
        // This is a limitation - we'll need to re-implement the handshake with header capture.

        // For the handshake, we need to capture the Mcp-Session-Id from the initialize response.
        // Let's do a raw request for the initialize step to get headers.
        let body_bytes = serde_json::to_vec(&initialize_req).map_err(|_| AdapterError::McpCold)?;
        let mut builder = self
            .agent
            .post(&self.config.url)
            .config()
            .timeout_global(Some(timeout))
            .build()
            .header("Accept", "application/json, text/event-stream")
            .header("Content-Type", "application/json")
            .header("MCP-Protocol-Version", LEGACY_PROTOCOL_VERSION)
            .header("Mcp-Method", "initialize");
        if let Some(auth) = &self.config.authorization {
            builder = builder.header("Authorization", auth.as_str());
        }
        for (name, value) in custom_headers {
            builder = builder.header(name.as_str(), value.as_str());
        }

        let mut response = builder
            .send(body_bytes.as_slice())
            .map_err(|_| AdapterError::McpCold)?;

        let status = response.status().as_u16();
        if status != 200 {
            return Err(AdapterError::McpCold);
        }

        // Capture Mcp-Session-Id from response headers
        let session_id = response
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_string());

        // Validate session_id if present
        if let Some(ref sid) = session_id {
            if sid.is_empty() || sid.len() > 256 || !sid.bytes().all(|b| (0x21..=0x7E).contains(&b))
            {
                return Err(AdapterError::McpCold);
            }
        }

        // Consume response body
        let _ = read_capped_string(response.body_mut(), self.max_body_bytes)?;

        // Step 2: POST notifications/initialized
        let _init_id = crate::next_session_id();
        let initialized_req = serde_json::json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized",
        });

        let mut builder2 = self
            .agent
            .post(&self.config.url)
            .config()
            .timeout_global(Some(timeout))
            .build()
            .header("Accept", "application/json, text/event-stream")
            .header("Content-Type", "application/json")
            .header("MCP-Protocol-Version", LEGACY_PROTOCOL_VERSION)
            .header("Mcp-Method", "notifications/initialized");
        if let Some(sid) = &session_id {
            builder2 = builder2.header("Mcp-Session-Id", sid.as_str());
        }
        if let Some(auth) = &self.config.authorization {
            builder2 = builder2.header("Authorization", auth.as_str());
        }

        let response2 = builder2
            .send(
                serde_json::to_vec(&initialized_req)
                    .map_err(|_| AdapterError::McpCold)?
                    .as_slice(),
            )
            .map_err(|_| AdapterError::McpCold)?;

        let status2 = response2.status().as_u16();
        if ![200, 202, 204].contains(&status2) {
            return Err(AdapterError::McpCold);
        }

        // Success: update internal state
        if let Some(sid) = session_id {
            self.session_id = Some(sid);
        }
        self.protocol_version = LEGACY_PROTOCOL_VERSION.to_string();

        Ok(())
    }

    /// Send `HTTP DELETE` to close the session (bounded by timeout, ignores 405).
    ///
    /// Best-effort: the deadline bounds the call and every outcome (transport
    /// error, timeout, any HTTP status including `405 Method Not Allowed`) is
    /// ignored. Session state is always cleared, so a misbehaving peer never
    /// fails close / reap / reconfigure cleanup.
    pub(crate) fn close_session(&mut self, timeout: Duration) {
        if let Some(session_id) = self.session_id.clone() {
            let mut builder = self
                .agent
                .delete(&self.config.url)
                .config()
                .timeout_global(Some(timeout))
                .build()
                .header("MCP-Protocol-Version", self.protocol_version.as_str())
                .header("Mcp-Session-Id", session_id.as_str());
            if let Some(auth) = &self.config.authorization {
                builder = builder.header("Authorization", auth.as_str());
            }

            let _ = builder.call();
        }

        // Clear session state regardless of response.
        self.clear_session();
    }
}

fn mcp_name_for<'a>(method: &str, params: Option<&'a serde_json::Value>) -> Option<&'a str> {
    let params = params?;
    match method {
        "tools/call" | "prompts/get" => params
            .get("name")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty()),
        "resources/read" | "resources/subscribe" | "resources/unsubscribe" => params
            .get("uri")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty()),
        _ => None,
    }
}

fn read_capped_string(
    body: &mut ureq::Body,
    max_body_bytes: usize,
) -> Result<String, AdapterError> {
    let mut reader = body.with_config().limit(max_body_bytes as u64).reader();
    let mut out = String::new();
    reader
        .read_to_string(&mut out)
        .map_err(|_| AdapterError::McpCold)?;
    Ok(out)
}

fn read_sse_response<R: Read>(
    reader: R,
    expected_id: u64,
    deadline: Instant,
    on_notification: &mut dyn FnMut(&serde_json::Value),
) -> Result<serde_json::Value, AdapterError> {
    let mut buf = BufReader::new(reader);
    let mut data_lines: Vec<String> = Vec::new();
    let mut line = String::new();

    loop {
        if Instant::now() >= deadline {
            return Err(AdapterError::McpCold);
        }
        line.clear();
        let read = buf
            .read_line(&mut line)
            .map_err(|_| AdapterError::McpCold)?;
        if read == 0 {
            if !data_lines.is_empty() {
                if let Some(reply) = flush_sse_event(&mut data_lines, expected_id, on_notification)?
                {
                    return Ok(reply);
                }
            }
            return Err(AdapterError::McpCold);
        }

        let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
        if trimmed.is_empty() {
            if !data_lines.is_empty() {
                if let Some(reply) = flush_sse_event(&mut data_lines, expected_id, on_notification)?
                {
                    return Ok(reply);
                }
            }
            continue;
        }
        if trimmed.starts_with(':') {
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("data:") {
            let payload = rest.strip_prefix(' ').unwrap_or(rest);
            data_lines.push(payload.to_string());
        }
        // Other SSE control fields (`event:`, `id:`, `retry:`) control framing
        // only and are never surfaced or logged per SPEC §4.8.
    }
}

fn flush_sse_event(
    data_lines: &mut Vec<String>,
    expected_id: u64,
    on_notification: &mut dyn FnMut(&serde_json::Value),
) -> Result<Option<serde_json::Value>, AdapterError> {
    let payload = data_lines.join("\n");
    data_lines.clear();
    if payload.trim().is_empty() {
        return Ok(None);
    }
    let value: serde_json::Value =
        serde_json::from_str(&payload).map_err(|_| AdapterError::McpCold)?;
    if value.get("id").is_none() {
        on_notification(&value);
        return Ok(None);
    }
    classify_response_frame(value, expected_id).map(Some)
}

fn classify_response_frame(
    value: serde_json::Value,
    expected_id: u64,
) -> Result<serde_json::Value, AdapterError> {
    if value.get("id").and_then(|id| id.as_u64()) != Some(expected_id) {
        return Err(AdapterError::McpCold);
    }
    if let Some(error) = value.get("error") {
        if !is_valid_json_rpc_error(error) {
            return Err(AdapterError::McpCold);
        }
        return Err(peer_error_from(error));
    }
    if value.get("result").is_some() {
        return Ok(value);
    }
    Err(AdapterError::McpCold)
}

fn id_matches_or_null(value: &serde_json::Value, expected_id: u64) -> bool {
    match value.get("id") {
        Some(serde_json::Value::Null) => true,
        Some(id) => id.as_u64() == Some(expected_id),
        None => false,
    }
}

fn is_valid_json_rpc_error(error: &serde_json::Value) -> bool {
    error.get("code").and_then(|c| c.as_i64()).is_some()
        && error.get("message").and_then(|m| m.as_str()).is_some()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::thread;

    #[derive(Debug)]
    struct StubDnsLookup {
        addrs: Vec<IpAddr>,
        calls: Arc<AtomicUsize>,
    }

    impl DnsLookup for StubDnsLookup {
        fn resolve_addrs(
            &self,
            uri: &Uri,
            _config: &Config,
            _timeout: NextTimeout,
        ) -> Result<Vec<SocketAddr>, ureq::Error> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            let port = uri.port_u16().unwrap_or(443);
            Ok(self
                .addrs
                .iter()
                .map(|ip| SocketAddr::new(*ip, port))
                .collect())
        }
    }

    fn read_http_request(stream: &mut std::net::TcpStream) -> String {
        let mut reader = BufReader::new(stream.try_clone().expect("clone stream"));
        let mut head = String::new();
        let mut content_len = 0usize;
        loop {
            let mut line = String::new();
            let n = reader.read_line(&mut line).expect("read header line");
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
        format!("{head}\r\n{}", String::from_utf8_lossy(&body))
    }

    type ScriptedResponse = Box<dyn FnOnce(String) -> Vec<u8> + Send>;

    fn spawn_scripted_http_server(
        responses: Vec<ScriptedResponse>,
    ) -> (String, Arc<AtomicUsize>, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().unwrap().port();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_bg = Arc::clone(&hits);
        listener
            .set_nonblocking(true)
            .expect("nonblocking listener");
        let handle = thread::spawn(move || {
            for make_resp in responses {
                // Bounded accept (CV-31 AC-HTS-2): a client that reuses a
                // keep-alive connection instead of dialing again must fail
                // this harness loudly, not hang the whole test run.
                let deadline = std::time::Instant::now() + Duration::from_secs(10);
                let mut stream = loop {
                    match listener.accept() {
                        Ok((stream, _)) => break stream,
                        Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                            assert!(
                                std::time::Instant::now() < deadline,
                                "scripted server: no connection within 10s (client reused keep-alive?)"
                            );
                            thread::sleep(Duration::from_millis(5));
                        }
                        Err(err) => panic!("accept: {err}"),
                    }
                };
                // macOS: accepted stream inherits O_NONBLOCK from the
                // listener; restore blocking or read_http_request races
                // WouldBlock (CV-31 verification NO-GO, Ada/DeepSeek).
                stream
                    .set_nonblocking(false)
                    .expect("restore blocking stream");
                hits_bg.fetch_add(1, Ordering::SeqCst);
                let req = read_http_request(&mut stream);
                let bytes = make_resp(req);
                let _ = stream.write_all(&bytes);
                let _ = stream.flush();
            }
        });
        (format!("http://127.0.0.1:{port}/mcp"), hits, handle)
    }

    fn ping_request(id: u64) -> serde_json::Value {
        serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "ping",
            "params": {
                "_meta": {
                    "io.modelcontextprotocol/protocolVersion": HTTP_PROTOCOL_VERSION,
                    "io.modelcontextprotocol/clientInfo": { "name": "crevv", "version": "0.0.0" },
                    "io.modelcontextprotocol/clientCapabilities": {},
                }
            }
        })
    }

    /// AC-HTTP-1: plain HTTP is refused at config time for non-loopback hosts,
    /// localhost names, and 0.0.0.0, with zero network calls.
    #[test]
    fn rejects_non_https_non_loopback_urls_before_network() {
        for bad in [
            "http://example.com/mcp",
            "http://localhost:8080/mcp",
            "http://0.0.0.0:8080/mcp",
            "http://127.0.0.2:8080/mcp",
            "ftp://127.0.0.1:8080/mcp",
            "",
        ] {
            assert!(
                validate_http_config(bad, None, false).is_err(),
                "must reject non-https non-loopback endpoint: {bad}"
            );
        }
    }

    /// AC-HTTP-5: userinfo, fragment, and malformed/control-char auth headers
    /// are rejected at config time without echoing the secret.
    #[test]
    fn rejects_userinfo_fragment_and_bad_auth_without_echoing_secret() {
        let err_user =
            validate_http_config("https://user:supersecret@example.com/mcp", None, false)
                .unwrap_err();
        assert!(
            !err_user.contains("supersecret"),
            "no secret echo: {err_user}"
        );

        assert!(validate_http_config("https://example.com/mcp#frag", None, false).is_err());

        for bad_auth in [
            "",
            "   ",
            "tok\r\nEvil: 1",
            "Bearer  extra space",
            "Bearer a b",
        ] {
            let err =
                validate_http_config("https://example.com/mcp", Some(bad_auth), false).unwrap_err();
            assert!(!err.contains("Evil"), "no control auth echo: {err}");
        }
    }

    /// AC-HTTP-4: SSRF, metadata, CGNAT, and domain-to-loopback are denied
    /// before dialing; multi-record `[allowed, denied]` rejects the whole call.
    #[test]
    fn denies_ssrf_reserved_metadata_and_dns_loopback_ips() {
        // Direct IP literals for metadata/unspecified/loopback-via-https-non-local
        assert!(validate_http_config("https://169.254.169.254/mcp", None, false).is_ok());
        for bad_ip in [
            "169.254.169.254",
            "fe80::1",
            "224.0.0.1",
            "0.0.0.0",
            "100.64.0.1",
            "::ffff:169.254.169.254",
            "127.0.0.1",
            "::1",
        ] {
            let ip: IpAddr = bad_ip.parse().unwrap();
            assert!(
                !is_ip_allowed(ip, true, false),
                "must deny {bad_ip} even when allow_private=true"
            );
        }

        // Literal IP endpoint `https://169.254.169.254/mcp` fails before dial (0 DNS calls)
        let cfg_lit = validate_http_config("https://169.254.169.254/mcp", None, true).unwrap();
        let calls_lit = Arc::new(AtomicUsize::new(0));
        let client_lit = HttpClient::new_with_lookup(
            cfg_lit,
            Arc::new(StubDnsLookup {
                addrs: vec![],
                calls: Arc::clone(&calls_lit),
            }),
        );
        assert_eq!(
            client_lit.post_json_rpc(&ping_request(1), 1, Duration::from_secs(2), &mut |_| {}),
            Err(AdapterError::McpCold)
        );
        assert_eq!(calls_lit.load(Ordering::SeqCst), 0);

        // Multi-record DNS containing `[public_ip, metadata_ip]` must fail whole connection.
        let cfg = validate_http_config("https://mcp.example.com/mcp", None, false).unwrap();
        let dns_calls = Arc::new(AtomicUsize::new(0));
        let client = HttpClient::new_with_lookup(
            cfg,
            Arc::new(StubDnsLookup {
                addrs: vec![
                    "93.184.216.34".parse().unwrap(),
                    "169.254.169.254".parse().unwrap(),
                ],
                calls: Arc::clone(&dns_calls),
            }),
        );
        assert_eq!(
            client.post_json_rpc(&ping_request(2), 2, Duration::from_secs(2), &mut |_| {}),
            Err(AdapterError::McpCold)
        );
        assert_eq!(dns_calls.load(Ordering::SeqCst), 1);

        // Domain resolving to loopback is refused (literal-only loopback exception).
        let cfg_dom = validate_http_config("https://evil.example.com/mcp", None, true).unwrap();
        let client_dom = HttpClient::new_with_lookup(
            cfg_dom,
            Arc::new(StubDnsLookup {
                addrs: vec!["127.0.0.1".parse().unwrap()],
                calls: Arc::new(AtomicUsize::new(0)),
            }),
        );
        assert_eq!(
            client_dom.post_json_rpc(&ping_request(3), 3, Duration::from_secs(2), &mut |_| {}),
            Err(AdapterError::McpCold)
        );
    }

    /// AC-HTTP-4 (D5): RFC1918 and IPv6 ULA are denied by default and allowed
    /// only when `allow_private` is true, while metadata remains denied.
    #[test]
    fn denies_private_ips_by_default_and_allows_with_opt_in() {
        for priv_ip in [
            "10.0.0.1",
            "172.16.0.1",
            "192.168.1.1",
            "fc00::1",
            "::ffff:10.0.0.1",
        ] {
            let ip: IpAddr = priv_ip.parse().unwrap();
            assert!(!is_ip_allowed(ip, false, false), "default deny {priv_ip}");
            assert!(is_ip_allowed(ip, true, false), "opt-in allow {priv_ip}");
        }
        assert!(!is_ip_allowed(
            "169.254.169.254".parse().unwrap(),
            true,
            false
        ));
    }

    /// AC-HTTP-2: literal `127.0.0.1` and `[::1]` allow plain `http://` and
    /// bypass OS DNS.
    #[test]
    fn allows_http_loopback_ip_literals_only() {
        let v4 = validate_http_config("http://127.0.0.1:8080/mcp", None, false).unwrap();
        assert!(v4.is_loopback_literal);
        assert_eq!(v4.literal_ip, Some("127.0.0.1".parse().unwrap()));

        let v6 = validate_http_config("http://[::1]:8080/mcp", None, false).unwrap();
        assert!(v6.is_loopback_literal);
        assert_eq!(v6.literal_ip, Some("::1".parse().unwrap()));
    }

    /// AC-HTTP-3: `3xx` redirects are never followed (even to another valid
    /// loopback URL) and `Location` is never echoed.
    #[test]
    fn does_not_follow_3xx_redirects_or_echo_location() {
        let target = TcpListener::bind("127.0.0.1:0").expect("bind redirect target");
        let target_port = target.local_addr().unwrap().port();
        target.set_nonblocking(true).expect("nonblocking");
        let target_url = format!("http://127.0.0.1:{target_port}/next");

        let (url, hits, handle) = spawn_scripted_http_server(vec![
            Box::new(|_req| {
                b"HTTP/1.1 302 Found\r\nLocation: http://169.254.169.254/latest\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
                    .to_vec()
            }),
            Box::new(move |_req| {
                format!("HTTP/1.1 302 Found\r\nLocation: {target_url}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
                    .into_bytes()
            }),
        ]);
        let cfg = validate_http_config(&url, None, false).unwrap();
        let client = HttpClient::new(cfg);
        let err = client
            .post_json_rpc(&ping_request(1), 1, Duration::from_secs(2), &mut |_| {})
            .unwrap_err();
        assert_eq!(err, AdapterError::McpCold);
        assert!(!err.to_string().contains("169.254"));

        let err2 = client
            .post_json_rpc(&ping_request(2), 2, Duration::from_secs(2), &mut |_| {})
            .unwrap_err();
        assert_eq!(err2, AdapterError::McpCold);
        assert!(
            target.accept().is_err(),
            "redirect target must never be dialed"
        );
        assert_eq!(hits.load(Ordering::SeqCst), 2);
        handle.join().unwrap();
    }

    /// AC-HTTP-6 & AC-HTTP-7: `401`, `403`, and `500` close as `McpCold` and
    /// never leak credentials echoed by the peer.
    #[test]
    fn treats_401_403_and_500_as_cold_without_echoing_credentials() {
        let secret = "topsecret_http_token_value";
        let (url, _hits, handle) = spawn_scripted_http_server(vec![
            Box::new(move |req| {
                format!(
                    "HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{req}",
                    req.len()
                )
                .into_bytes()
            }),
            Box::new(move |req| {
                format!(
                    "HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{req}",
                    req.len()
                )
                .into_bytes()
            }),
            Box::new(move |req| {
                format!(
                    "HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{req}",
                    req.len()
                )
                .into_bytes()
            }),
        ]);
        let cfg = validate_http_config(&url, Some(secret), false).unwrap();
        let client = HttpClient::new(cfg);
        for id in [1, 2, 3] {
            let err = client
                .post_json_rpc(&ping_request(id), id, Duration::from_secs(2), &mut |_| {})
                .unwrap_err();
            assert_eq!(err, AdapterError::McpCold);
            assert!(!err.to_string().contains(secret));
        }
        handle.join().unwrap();
    }

    /// AC-HTTP-13: verifies `MCP-Protocol-Version`/`Mcp-Method`/`Mcp-Name` on
    /// `tools/call`, `resources/read`, `prompts/get`, `logging/setLevel`; maps
    /// `400 -32020 (id: null)` & `404 -32601` to `McpToolError`; maps `202` and
    /// non-JSON 404 to `McpCold`.
    #[test]
    fn sends_metadata_headers_and_handles_400_404_and_202_per_spec() {
        let seen_headers: Arc<std::sync::Mutex<Vec<String>>> =
            Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen_bg = Arc::clone(&seen_headers);
        let ok_json = |id: u64| {
            let body = format!(r#"{{"jsonrpc":"2.0","id":{id},"result":{{"ok":true}}}}"#);
            format!(
                "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            )
            .into_bytes()
        };
        let (url, _hits, handle) = spawn_scripted_http_server(vec![
            {
                let seen = Arc::clone(&seen_bg);
                Box::new(move |req: String| {
                    seen.lock().unwrap().push(req);
                    ok_json(1)
                })
            },
            {
                let seen = Arc::clone(&seen_bg);
                Box::new(move |req: String| {
                    seen.lock().unwrap().push(req);
                    ok_json(2)
                })
            },
            {
                let seen = Arc::clone(&seen_bg);
                Box::new(move |req: String| {
                    seen.lock().unwrap().push(req);
                    ok_json(3)
                })
            },
            {
                let seen = Arc::clone(&seen_bg);
                Box::new(move |req: String| {
                    seen.lock().unwrap().push(req);
                    ok_json(4)
                })
            },
            Box::new(|_req: String| {
                let body = r#"{"jsonrpc":"2.0","id":null,"error":{"code":-32020,"message":"HeaderMismatch"}}"#;
                format!(
                    "HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                )
                .into_bytes()
            }),
            Box::new(|_req: String| {
                let body = r#"{"jsonrpc":"2.0","id":6,"error":{"code":-32601,"message":"method not found"}}"#;
                format!(
                    "HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                )
                .into_bytes()
            }),
            Box::new(|_req: String| {
                b"HTTP/1.1 202 Accepted\r\nConnection: close\r\nContent-Length: 0\r\n\r\n".to_vec()
            }),
            Box::new(|_req: String| {
                b"HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Type: text/html\r\nContent-Length: 9\r\n\r\nnot found"
                    .to_vec()
            }),
        ]);

        let cfg = validate_http_config(&url, None, false).unwrap();
        let client = HttpClient::new(cfg);
        let requests = [
            serde_json::json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": "echo", "arguments": {} } }),
            serde_json::json!({ "jsonrpc": "2.0", "id": 2, "method": "resources/read", "params": { "uri": "file:///a.txt" } }),
            serde_json::json!({ "jsonrpc": "2.0", "id": 3, "method": "prompts/get", "params": { "name": "greet" } }),
            serde_json::json!({ "jsonrpc": "2.0", "id": 4, "method": "logging/setLevel", "params": { "level": "info" } }),
        ];
        for (idx, req) in requests.iter().enumerate() {
            let id = (idx + 1) as u64;
            client
                .post_json_rpc(req, id, Duration::from_secs(2), &mut |_| {})
                .expect("200 ok");
        }
        let captured = seen_headers.lock().unwrap();
        assert!(captured[0]
            .to_ascii_lowercase()
            .contains("mcp-method: tools/call"));
        assert!(captured[0].to_ascii_lowercase().contains("mcp-name: echo"));
        assert!(captured[0]
            .to_ascii_lowercase()
            .contains("mcp-protocol-version: 2026-07-28"));
        assert!(captured[1]
            .to_ascii_lowercase()
            .contains("mcp-method: resources/read"));
        assert!(captured[1]
            .to_ascii_lowercase()
            .contains("mcp-name: file:///a.txt"));
        assert!(captured[2]
            .to_ascii_lowercase()
            .contains("mcp-method: prompts/get"));
        assert!(captured[2].to_ascii_lowercase().contains("mcp-name: greet"));
        assert!(captured[3]
            .to_ascii_lowercase()
            .contains("mcp-method: logging/setlevel"));

        let err_400 = client
            .post_json_rpc(&ping_request(5), 5, Duration::from_secs(2), &mut |_| {})
            .unwrap_err();
        assert!(matches!(err_400, AdapterError::McpToolError(ref v) if v["code"] == -32020));

        let err_404 = client
            .post_json_rpc(&ping_request(6), 6, Duration::from_secs(2), &mut |_| {})
            .unwrap_err();
        assert!(matches!(err_404, AdapterError::McpToolError(ref v) if v["code"] == -32601));

        assert_eq!(
            client.post_json_rpc(&ping_request(7), 7, Duration::from_secs(2), &mut |_| {}),
            Err(AdapterError::McpCold)
        );
        assert_eq!(
            client.post_json_rpc(&ping_request(8), 8, Duration::from_secs(2), &mut |_| {}),
            Err(AdapterError::McpCold)
        );
        handle.join().unwrap();
    }

    /// AC-HTTP-8: responses exceeding the configured limit (both JSON and
    /// cumulative SSE) fail as `McpCold` without returning truncated output.
    #[test]
    fn aborts_oversized_json_and_sse_responses_and_reaps() {
        let big_json = format!(
            r#"{{"jsonrpc":"2.0","id":1,"result":{{"text":"{}"}}}}"#,
            "x".repeat(256)
        );
        let big_sse = format!(
            "data: {{\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{{\"progressToken\":\"t1\",\"progress\":10,\"pad\":\"{}\"}}}}\n\ndata: {{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{{}}}}\n\n",
            "y".repeat(256)
        );
        let (url, _hits, handle) = spawn_scripted_http_server(vec![
            Box::new(move |_req| {
                format!(
                    "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{big_json}",
                    big_json.len()
                )
                .into_bytes()
            }),
            Box::new(move |_req| {
                format!(
                    "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: text/event-stream; charset=utf-8\r\nContent-Length: {}\r\n\r\n{big_sse}",
                    big_sse.len()
                )
                .into_bytes()
            }),
        ]);
        let cfg = validate_http_config(&url, None, false).unwrap();
        let mut client = HttpClient::new(cfg);
        client.set_max_body_bytes(128);
        assert_eq!(
            client.post_json_rpc(&ping_request(1), 1, Duration::from_secs(2), &mut |_| {}),
            Err(AdapterError::McpCold)
        );
        assert_eq!(
            client.post_json_rpc(&ping_request(2), 2, Duration::from_secs(2), &mut |_| {}),
            Err(AdapterError::McpCold)
        );
        handle.join().unwrap();
    }

    /// AC-HTTP-9: exceeding the per-call timeout closes as `McpCold` without
    /// retrying (server observes exactly 1 request).
    #[test]
    fn enforces_call_timeout_without_retry_and_reaps() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().unwrap().port();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_bg = Arc::clone(&hits);
        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            hits_bg.fetch_add(1, Ordering::SeqCst);
            let _ = read_http_request(&mut stream);
            let _ = stream.write_all(
                b"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: text/event-stream\r\n\r\n: keepalive\n\n",
            );
            let _ = stream.flush();
            thread::sleep(Duration::from_millis(250));
        });
        let url = format!("http://127.0.0.1:{port}/mcp");
        let cfg = validate_http_config(&url, None, false).unwrap();
        let client = HttpClient::new(cfg);
        let err = client
            .post_json_rpc(&ping_request(1), 1, Duration::from_millis(60), &mut |_| {})
            .unwrap_err();
        assert_eq!(err, AdapterError::McpCold);
        assert_eq!(hits.load(Ordering::SeqCst), 1);
        handle.join().unwrap();
    }

    /// AC-HTTP-10 / CV-21: SSE frames deliver `notifications/progress`,
    /// `notifications/message`, and `notifications/roots/list_changed` before
    /// the final JSON-RPC response.
    #[test]
    fn sse_stream_routes_progress_log_and_roots_notifications() {
        let sse = concat!(
            ": comment ignored\n\n",
            "id: 1\nretry: 1000\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{\"progressToken\":\"t1\",\"progress\":25}}\n\n",
            "event: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/message\",",
            "\ndata: \"params\":{\"level\":\"info\",\"data\":\"hi\"}}\n\n",
            "data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/roots/list_changed\"}\n\n",
            "data: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"done\"}]}}\n\n",
        );
        let (url, _hits, handle) = spawn_scripted_http_server(vec![Box::new(move |_req| {
            format!(
                "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: Text/Event-Stream ; charset=utf-8\r\nContent-Length: {}\r\n\r\n{sse}",
                sse.len()
            )
            .into_bytes()
        })]);
        let cfg = validate_http_config(&url, None, false).unwrap();
        let client = HttpClient::new(cfg);
        let mut notes = Vec::new();
        let reply = client
            .post_json_rpc(&ping_request(1), 1, Duration::from_secs(2), &mut |n| {
                notes.push(n.clone());
            })
            .expect("sse result");
        assert_eq!(reply["result"]["content"][0]["text"], "done");
        assert_eq!(notes.len(), 3);
        assert_eq!(notes[0]["method"], "notifications/progress");
        assert_eq!(notes[1]["method"], "notifications/message");
        assert_eq!(notes[2]["method"], "notifications/roots/list_changed");
        handle.join().unwrap();
    }

    /// Security boundary: `Config::builder().proxy(None)` guarantees proxy env
    /// variables are never used when dialing.
    #[test]
    fn proxy_env_is_ignored_even_when_set() {
        let (url, hits, handle) = spawn_scripted_http_server(vec![Box::new(|_req| {
            let body = r#"{"jsonrpc":"2.0","id":1,"result":{}}"#;
            format!(
                "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            )
            .into_bytes()
        })]);
        let cfg = validate_http_config(&url, None, false).unwrap();
        let client = HttpClient::new(cfg);
        assert!(client.agent.config().proxy().is_none());
        client
            .post_json_rpc(&ping_request(1), 1, Duration::from_secs(2), &mut |_| {})
            .expect("direct connection ignores proxy config");
        assert_eq!(hits.load(Ordering::SeqCst), 1);
        handle.join().unwrap();
    }

    #[test]
    fn mcp_name_for_covers_subscribe_and_unsubscribe() {
        let sub_params = serde_json::json!({ "uri": "file:///watched/doc.md" });
        let empty_params = serde_json::json!({ "uri": "" });
        assert_eq!(
            mcp_name_for("resources/subscribe", Some(&sub_params)),
            Some("file:///watched/doc.md")
        );
        assert_eq!(
            mcp_name_for("resources/unsubscribe", Some(&sub_params)),
            Some("file:///watched/doc.md")
        );
        assert_eq!(
            mcp_name_for("resources/subscribe", Some(&empty_params)),
            None
        );
        assert_eq!(mcp_name_for("resources/subscribe", None), None);
    }

    // ========================================================================
    // T1: validate_mcp_headers tests (AC-HXT-1 traceability)
    // ========================================================================

    /// validate_mcp_headers: accepts empty object
    #[test]
    fn validate_mcp_headers_empty_object() {
        let params = serde_json::json!({});
        let result = validate_mcp_headers(&params).unwrap();
        assert!(result.is_empty());
    }

    /// validate_mcp_headers: accepts valid custom headers
    #[test]
    fn validate_mcp_headers_accepts_valid_headers() {
        let params = serde_json::json!({
            "X-Custom-Header": "value1",
            "X-Another": "value2"
        });
        let result = validate_mcp_headers(&params).unwrap();
        assert_eq!(result.len(), 2);
        // Header order is not semantically significant; check presence
        assert!(result.contains(&("X-Custom-Header".to_string(), "value1".to_string())));
        assert!(result.contains(&("X-Another".to_string(), "value2".to_string())));
    }

    /// validate_mcp_headers: rejects reserved header names (case-insensitive)
    #[test]
    fn validate_mcp_headers_rejects_reserved_names() {
        for reserved in [
            "host",
            "authorization",
            "proxy-authorization",
            "accept",
            "accept-encoding",
            "content-type",
            "content-length",
            "transfer-encoding",
            "connection",
            "upgrade",
            "cookie",
            "set-cookie",
            "referer",
            "origin",
            "x-forwarded-for",
            "x-forwarded-proto",
            "x-forwarded-host",
            "x-real-ip",
            "x-mcp-header",
        ] {
            let params = serde_json::json!({ reserved: "value" });
            let err = validate_mcp_headers(&params).unwrap_err();
            assert!(
                err.contains("reserved header name"),
                "failed for {reserved}: {err}"
            );
        }
    }

    /// validate_mcp_headers: rejects reserved header names case-insensitively
    #[test]
    fn validate_mcp_headers_rejects_reserved_names_case_insensitive() {
        let params = serde_json::json!({ "Host": "example.com" });
        let err = validate_mcp_headers(&params).unwrap_err();
        assert!(err.contains("reserved header name"));
    }

    /// validate_mcp_headers: rejects header name not a valid RFC 9110 token
    #[test]
    fn validate_mcp_headers_rejects_invalid_token() {
        for invalid in ["", "a b", "a\tb", "a\nb", "a(b)", "a[b]", "a@b", "a:b"] {
            let params = serde_json::json!({ invalid: "value" });
            let err = validate_mcp_headers(&params).unwrap_err();
            assert!(
                err.contains("not a valid token") || err.contains("length must be"),
                "failed for {invalid:?}: {err}"
            );
        }
    }

    /// validate_mcp_headers: rejects header name too long (>128)
    #[test]
    fn validate_mcp_headers_rejects_long_name() {
        let long_name = "x".repeat(129);
        let params = serde_json::json!({ long_name: "value" });
        let err = validate_mcp_headers(&params).unwrap_err();
        assert!(err.contains("length must be 1..128"));
    }

    /// validate_mcp_headers: rejects header value too long (>4096)
    #[test]
    fn validate_mcp_headers_rejects_long_value() {
        let long_value = "x".repeat(4097);
        let params = serde_json::json!({ "X-Custom": long_value });
        let err = validate_mcp_headers(&params).unwrap_err();
        assert!(err.contains("too long (max 4096)"));
    }

    /// validate_mcp_headers: rejects control characters in value
    #[test]
    fn validate_mcp_headers_rejects_control_chars() {
        for ctrl in ["\x00", "\x01", "\x1f", "\x7f", "\r", "\n"] {
            let params = serde_json::json!({ "X-Custom": format!("value{}", ctrl) });
            let err = validate_mcp_headers(&params).unwrap_err();
            assert!(
                err.contains("control characters") || err.contains("CR/LF/NUL"),
                "failed for {:?}: {}",
                ctrl,
                err
            );
        }
    }

    /// validate_mcp_headers: trims whitespace from header values
    #[test]
    fn validate_mcp_headers_trims_whitespace() {
        let params = serde_json::json!({ "X-Custom": "  value  " });
        let result = validate_mcp_headers(&params).unwrap();
        assert_eq!(result[0].1, "value");
    }

    /// validate_mcp_headers: rejects non-string values
    #[test]
    fn validate_mcp_headers_rejects_non_string_value() {
        let params = serde_json::json!({ "X-Custom": 123 });
        let err = validate_mcp_headers(&params).unwrap_err();
        assert!(err.contains("must be a string"));
    }

    /// validate_mcp_headers: rejects duplicate header names (case-insensitive)
    #[test]
    fn validate_mcp_headers_rejects_duplicates_case_insensitive() {
        let params = serde_json::json!({ "X-Custom": "v1", "x-custom": "v2" });
        let err = validate_mcp_headers(&params).unwrap_err();
        assert!(err.contains("duplicate header name"));
    }

    /// validate_mcp_headers: rejects too many headers (>16)
    #[test]
    fn validate_mcp_headers_rejects_too_many() {
        let mut obj = serde_json::Map::new();
        for i in 0..17 {
            obj.insert(
                format!("X-H{}", i),
                serde_json::Value::String("v".to_string()),
            );
        }
        let params = serde_json::Value::Object(obj);
        let err = validate_mcp_headers(&params).unwrap_err();
        assert!(err.contains("too many headers (max 16)"));
    }

    /// validate_mcp_headers: must be a JSON object
    #[test]
    fn validate_mcp_headers_rejects_non_object() {
        let params = serde_json::json!("not an object");
        let err = validate_mcp_headers(&params).unwrap_err();
        assert!(err.contains("must be a JSON object"));
    }

    /// AC-HXT-3 (M3): a session-bound client (`Mcp-Session-Id` present, legacy
    /// `2025-11-25` stateful mode) treats any 404 — even a JSON-RPC error body
    /// — as session expiry (`McpCold`), while the stateless `2026-07-28` mode
    /// keeps the JSON-RPC error mapping (`McpToolError`, mapped to `-32003`).
    #[test]
    fn session_bound_404_is_cold_while_stateless_json_404_stays_peer_error() {
        let json_404 = |req_id: u64| {
            let body = format!(
                r#"{{"jsonrpc":"2.0","id":{req_id},"error":{{"code":-32601,"message":"method not found"}}}}"#
            );
            format!(
                "HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            )
            .into_bytes()
        };
        let (url, hits, handle) = spawn_scripted_http_server(vec![
            Box::new(move |_req| json_404(1)),
            Box::new(move |_req| json_404(2)),
        ]);
        let cfg = validate_http_config(&url, None, false).unwrap();

        // Bound session: 404 wins over the JSON-RPC error payload.
        let mut bound = HttpClient::new(cfg.clone());
        bound.set_session_id("sess-expired".to_string());
        let err_bound = bound
            .post_json_rpc_with_headers(
                &ping_request(1),
                1,
                Duration::from_secs(2),
                &mut |_| {},
                &[],
            )
            .unwrap_err();
        assert_eq!(
            err_bound,
            AdapterError::McpCold,
            "a 404 on a session-bound client must map to McpCold"
        );

        // Stateless session: a JSON-RPC error on 404 is still the peer's own
        // error (AC-HTTP-13, mapped to -32003 by dispatch).
        let stateless = HttpClient::new(cfg);
        assert_eq!(stateless.session_id(), None);
        let err_stateless = stateless
            .post_json_rpc_with_headers(
                &ping_request(2),
                2,
                Duration::from_secs(2),
                &mut |_| {},
                &[],
            )
            .unwrap_err();
        assert!(
            matches!(err_stateless, AdapterError::McpToolError(ref v) if v["code"] == -32601),
            "a stateless 404 JSON-RPC error must stay a peer error, got {err_stateless:?}"
        );

        assert_eq!(hits.load(Ordering::SeqCst), 2);
        handle.join().unwrap();
    }

    /// AC-HXT-4 (M4): `close_session` sends `HTTP DELETE` with the protocol
    /// version and `Mcp-Session-Id`, ignores `405 Method Not Allowed`, and
    /// clears the session state afterwards.
    #[test]
    fn close_session_sends_delete_ignores_405_and_clears_state() {
        let seen: Arc<std::sync::Mutex<String>> = Arc::new(std::sync::Mutex::new(String::new()));
        let seen_bg = Arc::clone(&seen);
        let (url, hits, handle) = spawn_scripted_http_server(vec![Box::new(move |req| {
            *seen_bg.lock().unwrap() = req;
            b"HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
                .to_vec()
        })]);
        let cfg = validate_http_config(&url, None, false).unwrap();
        let mut client = HttpClient::new(cfg);
        client.set_session_id("sess-close".to_string());
        client.set_protocol_version(LEGACY_PROTOCOL_VERSION.to_string());

        client.close_session(Duration::from_secs(2));

        let req = seen.lock().unwrap().clone();
        assert!(req.starts_with("DELETE "), "expected DELETE, got: {req}");
        let lower = req.to_ascii_lowercase();
        assert!(
            lower.contains("mcp-session-id: sess-close"),
            "DELETE must carry Mcp-Session-Id: {req}"
        );
        assert!(
            lower.contains("mcp-protocol-version: 2025-11-25"),
            "DELETE must carry the negotiated protocol version: {req}"
        );
        assert_eq!(client.session_id(), None);
        assert_eq!(client.protocol_version(), HTTP_PROTOCOL_VERSION);
        assert_eq!(hits.load(Ordering::SeqCst), 1);
        handle.join().unwrap();
    }

    /// AC-HXT-4: without a session id there is nothing to DELETE, so no
    /// connection is made at all.
    #[test]
    fn close_session_without_session_id_sends_nothing() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().unwrap().port();
        listener.set_nonblocking(true).expect("nonblocking");
        let url = format!("http://127.0.0.1:{port}/mcp");
        let cfg = validate_http_config(&url, None, false).unwrap();
        let mut client = HttpClient::new(cfg);

        client.close_session(Duration::from_secs(2));

        assert_eq!(client.session_id(), None);
        assert!(
            listener.accept().is_err(),
            "a stateless client must not send DELETE"
        );
    }

    /// AC-HXT-4: the DELETE is bounded by the supplied timeout — a peer that
    /// accepts the request and never answers cannot hold cleanup open.
    #[test]
    fn close_session_delete_is_bounded_by_timeout() {
        let (url, hits, handle) = spawn_scripted_http_server(vec![Box::new(|req| {
            assert!(req.starts_with("DELETE "));
            thread::sleep(Duration::from_millis(1200));
            b"HTTP/1.1 204 No Content\r\nConnection: close\r\nContent-Length: 0\r\n\r\n".to_vec()
        })]);
        let cfg = validate_http_config(&url, None, false).unwrap();
        let mut client = HttpClient::new(cfg);
        client.set_session_id("sess-slow".to_string());

        let started = Instant::now();
        client.close_session(Duration::from_millis(150));
        let elapsed = started.elapsed();

        assert!(
            elapsed < Duration::from_millis(900),
            "close_session must be bounded by its timeout, took {elapsed:?}"
        );
        assert_eq!(client.session_id(), None);
        assert_eq!(hits.load(Ordering::SeqCst), 1);
        handle.join().unwrap();
    }
}
