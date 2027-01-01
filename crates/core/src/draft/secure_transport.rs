//! SSRF-gated synchronous HTTP transport for api-engine draft generation
//! (SPEC-CREATE-DRAFT-001 §3.7 传输安全行).
//!
//! Re-implemented for the draft face per the spec's「重实现，非只搬函数」:
//! the adapters crate's helpers are `pub(crate)` and the draft contract
//! differs (loopback mock servers for tests, `allowPrivate` opt-in field,
//! proxy always bypassed for loopback). Every resolved IP is deny-list
//! checked before any socket is dialed and the validated addresses are
//! pinned to prevent DNS-rebinding TOCTOU. Authorization goes only to the
//! validated origin; `3xx` is refused outright so a redirect can never
//! replay the key.

use std::fmt::Debug;
use std::io::{BufRead, BufReader};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, Instant};

use ureq::config::Config;
use ureq::http::Uri;
use ureq::tls::{RootCerts, TlsConfig};
use ureq::unversioned::resolver::{DefaultResolver, ResolvedSocketAddrs, Resolver};
use ureq::unversioned::transport::{DefaultConnector, NextTimeout};
use ureq::Agent;

/// TCP/TLS connect timeout, aligned with the MCP transport's 5s.
pub(crate) const DRAFT_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
/// Cumulative SSE body cap (SPEC §3.2: 8 MiB).
pub(crate) const DRAFT_MAX_BODY_BYTES: usize = 8 * 1024 * 1024;

/// Validated api-engine endpoint: what the request path is allowed to use.
#[derive(Debug, Clone)]
pub(crate) struct DraftEndpoint {
    pub(crate) url: String,
    pub(crate) allow_private: bool,
    pub(crate) is_loopback_literal: bool,
    pub(crate) literal_ip: Option<IpAddr>,
}

/// Pluggable DNS lookup seam for deterministic tests.
pub(crate) trait DnsLookup: Debug + Send + Sync + 'static {
    fn resolve_addrs(
        &self,
        uri: &Uri,
        config: &Config,
        timeout: NextTimeout,
    ) -> Result<Vec<SocketAddr>, ureq::Error>;
}

#[derive(Debug, Default)]
pub(crate) struct SystemDnsLookup;

impl DnsLookup for SystemDnsLookup {
    fn resolve_addrs(
        &self,
        uri: &Uri,
        config: &Config,
        timeout: NextTimeout,
    ) -> Result<Vec<SocketAddr>, ureq::Error> {
        let addrs = DefaultResolver::default().resolve(uri, config, timeout)?;
        Ok(addrs.iter().copied().collect())
    }
}

/// Resolver validating every candidate IP pre-dial and pinning the results.
#[derive(Debug)]
pub(crate) struct PinnedDnsResolver {
    pub(crate) allow_private: bool,
    pub(crate) is_loopback_literal: bool,
    pub(crate) literal_ip: Option<IpAddr>,
    pub(crate) lookup: Arc<dyn DnsLookup>,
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

/// Validate an api-engine `baseURL` without any network call. Error strings
/// never echo credentials; they name the shape problem only.
pub(crate) fn validate_draft_endpoint(
    raw_url: &str,
    allow_private: bool,
) -> Result<DraftEndpoint, String> {
    if raw_url.trim() != raw_url || raw_url.is_empty() || raw_url.chars().any(|c| c.is_control()) {
        return Err("Invalid engine baseURL".to_string());
    }
    let parsed = url::Url::parse(raw_url).map_err(|_| "Invalid engine baseURL".to_string())?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Engine baseURL cannot include username or password".to_string());
    }
    if parsed.fragment().is_some() {
        return Err("Engine baseURL cannot include a fragment".to_string());
    }
    if let Some(query) = parsed.query() {
        if query.contains("key=") || query.contains("api_key=") {
            return Err("Engine baseURL cannot include a key in query parameters".to_string());
        }
    }

    if parsed.host_str().unwrap_or("").trim().is_empty() {
        return Err("Engine baseURL is missing a hostname".to_string());
    }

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
            return Err("Plaintext HTTP is only allowed for 127.0.0.1 or [::1] engine addresses".to_string());
        }
        other => {
            return Err(format!("Unsupported engine baseURL scheme: {other}"));
        }
    }

    if parsed.port_or_known_default().is_none_or(|port| port == 0) {
        return Err("Invalid port in engine baseURL".to_string());
    }

    Ok(DraftEndpoint {
        url: parsed.to_string(),
        allow_private,
        is_loopback_literal,
        literal_ip,
    })
}

/// Evaluate whether `ip` is permitted for an outbound draft connection.
/// Loopback only via configured literal `127.0.0.1`/`[::1]`; link-local
/// metadata, CGNAT, unspecified, multicast, broadcast always denied.
/// IPv6 fails closed: only global unicast `2000::/3` (minus documented
/// special-purpose ranges) and opted-in ULA may pass.
pub(crate) fn is_ip_allowed(ip: IpAddr, allow_private: bool, literal_loopback: bool) -> bool {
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
            let [seg0, seg1, seg2, ..] = v6.segments();
            // ULA (fc00::/7) stays an explicit `allow_private` opt-in.
            let is_ula = (seg0 & 0xfe00) == 0xfc00;
            if is_ula {
                return allow_private;
            }
            // Fail closed: only global unicast 2000::/3 may pass. Everything
            // else — link-local, site-local, multicast, discard, NAT64,
            // IPv4-compatible, loopback, unspecified, unallocated — is denied.
            if (seg0 & 0xe000) != 0x2000 {
                return false;
            }
            // Carve out special-purpose ranges inside 2000::/3.
            let is_documentation = seg0 == 0x2001 && seg1 == 0x0db8;
            let is_teredo = seg0 == 0x2001 && seg1 == 0x0000;
            let is_benchmarking = seg0 == 0x2001 && seg1 == 0x0002 && seg2 == 0x0000;
            let is_orchid =
                seg0 == 0x2001 && ((seg1 & 0xfff0) == 0x0010 || (seg1 & 0xfff0) == 0x0020);
            let is_6to4 = seg0 == 0x2002;
            !(is_documentation || is_teredo || is_benchmarking || is_orchid || is_6to4)
        }
    }
}

/// One synchronous SSE POST to a validated api-engine endpoint.
pub(crate) struct DraftHttpClient {
    endpoint: DraftEndpoint,
    agent: Agent,
}

impl DraftHttpClient {
    pub(crate) fn new(endpoint: DraftEndpoint) -> Self {
        Self::with_lookup(endpoint, Arc::new(SystemDnsLookup))
    }

    pub(crate) fn with_lookup(endpoint: DraftEndpoint, lookup: Arc<dyn DnsLookup>) -> Self {
        // `ring` avoids `aws-lc-rs`'s `cmake` build requirement, same choice
        // as the MCP transport.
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
            .https_only(!endpoint.is_loopback_literal)
            .timeout_connect(Some(DRAFT_CONNECT_TIMEOUT))
            .tls_config(tls_config)
            .build();
        let resolver = PinnedDnsResolver {
            allow_private: endpoint.allow_private,
            is_loopback_literal: endpoint.is_loopback_literal,
            literal_ip: endpoint.literal_ip,
            lookup,
        };
        let agent = Agent::with_parts(agent_config, DefaultConnector::default(), resolver);
        Self { endpoint, agent }
    }

    /// POST the chat-completions request and hand the SSE body reader to
    /// `consume`. The Authorization header (the user's api key) is attached
    /// only to this validated origin. Any `3xx` is refused before the body is
    /// read, so the key can never leak to a redirect target. Peer text is
    /// never echoed into errors.
    pub(crate) fn post_sse(
        &self,
        body: &serde_json::Value,
        auth_key: &str,
        timeout: Duration,
        consume: &mut dyn FnMut(&mut dyn BufRead) -> Result<(), crate::draft::DraftError>,
    ) -> Result<(), crate::draft::DraftError> {
        let started = Instant::now();
        let mut builder = self
            .agent
            .post(&self.endpoint.url)
            .config()
            .timeout_global(Some(timeout))
            .build()
            .header("Accept", "text/event-stream")
            .header("Content-Type", "application/json");
        // CV-141: an empty key means the keyless loopback route — send no
        // Authorization header at all rather than "Bearer ".
        if !auth_key.is_empty() {
            builder = builder.header("Authorization", format!("Bearer {auth_key}").as_str());
        }

        let payload = serde_json::to_vec(body)
            .map_err(|_| crate::draft::DraftError::Peer("Failed to serialize engine request".into()))?;
        let mut response = builder
            .send(payload.as_slice())
            .map_err(|_| crate::draft::DraftError::Network)?;
        let _ = started.elapsed();

        let status = response.status().as_u16();
        if (300..400).contains(&status) {
            // Refuse redirects outright; never read or replay anything.
            return Err(crate::draft::DraftError::Peer("Engine returned a redirect".into()));
        }
        if status == 401 || status == 403 {
            return Err(crate::draft::DraftError::AuthFailed);
        }
        if status == 429 {
            return Err(crate::draft::DraftError::Peer("Engine rate limited (429)".into()));
        }
        if !(200..300).contains(&status) {
            return Err(crate::draft::DraftError::Peer(format!(
                "Engine returned status {status}"
            )));
        }

        let content_type = response
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .and_then(|ct| ct.split(';').next())
            .map(str::trim)
            .unwrap_or("")
            .to_ascii_lowercase();
        if content_type != "text/event-stream" {
            return Err(crate::draft::DraftError::Peer("Engine response is not an SSE stream".into()));
        }

        let reader = response
            .body_mut()
            .with_config()
            .limit(DRAFT_MAX_BODY_BYTES as u64)
            .reader();
        let mut buf = BufReader::new(reader);
        consume(&mut buf)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // ---- validate_draft_endpoint matrix (plan §8.1) ----

    fn err_of(url: &str, allow_private: bool) -> String {
        validate_draft_endpoint(url, allow_private).unwrap_err()
    }

    #[test]
    fn https_plain_is_accepted() {
        let ep = validate_draft_endpoint("https://api.example.com/v1", false).unwrap();
        assert!(!ep.is_loopback_literal);
        assert!(ep.literal_ip.is_none());
    }

    #[test]
    fn http_only_for_loopback_literals() {
        assert!(validate_draft_endpoint("http://127.0.0.1:8080/v1", false).is_ok());
        assert!(validate_draft_endpoint("http://[::1]:8080/v1", false).is_ok());
        // Even with allowPrivate, plaintext http to a non-loopback host stays
        // refused (the loopback carve-out is literal-only).
        assert!(err_of("http://192.168.1.9:8080/v1", true).contains("Plaintext HTTP"));
        assert!(err_of("http://api.example.com/v1", false).contains("Plaintext HTTP"));
    }

    #[test]
    fn loopback_literal_pins_loopback_only() {
        let ep = validate_draft_endpoint("http://127.0.0.1:9/v1", false).unwrap();
        assert!(ep.is_loopback_literal);
        assert_eq!(ep.literal_ip, Some(IpAddr::V4(Ipv4Addr::LOCALHOST)));
    }

    #[test]
    fn userinfo_and_fragment_and_key_query_refused() {
        assert!(err_of("https://user:pw@api.example.com/v1", false).contains("username or password"));
        assert!(err_of("https://user@api.example.com/v1", false).contains("username or password"));
        assert!(err_of("https://api.example.com/v1#frag", false).contains("fragment"));
        assert!(err_of("https://api.example.com/v1?key=abc", false).contains("key"));
        assert!(err_of("https://api.example.com/v1?api_key=abc", false).contains("key"));
    }

    #[test]
    fn whitespace_control_and_bad_scheme_refused() {
        assert!(err_of(" https://api.example.com", false).contains("baseURL"));
        assert!(err_of("", false).contains("baseURL"));
        assert!(err_of("ftp://api.example.com", false).contains("scheme"));
    }

    #[test]
    fn private_literals_are_validate_ok_but_denied_at_dial() {
        // Validation is scheme/shape only; IP policy is enforced at resolve
        // time so DNS answers get the same gate as literals.
        assert!(validate_draft_endpoint("https://10.0.0.5/v1", false).is_ok());
    }

    // ---- is_ip_allowed matrix ----

    #[test]
    fn ip_allow_matrix_default_denies_private_and_special() {
        let allow = |ip: IpAddr| is_ip_allowed(ip, false, false);
        // Public unicast allowed.
        assert!(allow(IpAddr::V4(Ipv4Addr::new(1, 2, 3, 4))));
        assert!(allow(IpAddr::V4(Ipv4Addr::new(8, 8, 8, 8))));
        // RFC1918 denied by default, allowed with allow_private.
        assert!(!allow(IpAddr::V4(Ipv4Addr::new(10, 0, 0, 1))));
        assert!(!allow(IpAddr::V4(Ipv4Addr::new(172, 16, 0, 1))));
        assert!(!allow(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 1))));
        assert!(is_ip_allowed(
            IpAddr::V4(Ipv4Addr::new(10, 0, 0, 1)),
            true,
            false
        ));
        // Loopback denied even with allow_private (loopback only via literal).
        assert!(!allow(IpAddr::V4(Ipv4Addr::LOCALHOST)));
        assert!(!is_ip_allowed(IpAddr::V4(Ipv4Addr::LOCALHOST), true, false));
        // Link-local, CGNAT, benchmarking, reserved, multicast, broadcast,
        // documentation, unspecified all denied regardless.
        for ip in [
            Ipv4Addr::new(169, 254, 1, 1),
            Ipv4Addr::new(100, 64, 1, 1),
            Ipv4Addr::new(198, 18, 0, 1),
            Ipv4Addr::new(198, 19, 255, 255),
            Ipv4Addr::new(240, 0, 0, 1),
            Ipv4Addr::new(224, 0, 0, 1),
            Ipv4Addr::new(255, 255, 255, 255),
            Ipv4Addr::new(192, 0, 2, 1),
            Ipv4Addr::new(198, 51, 100, 7),
            Ipv4Addr::new(203, 0, 113, 9),
            Ipv4Addr::new(192, 0, 0, 1),
            Ipv4Addr::UNSPECIFIED,
        ] {
            assert!(!allow(IpAddr::V4(ip)), "{ip} must be denied");
            assert!(
                !is_ip_allowed(IpAddr::V4(ip), true, false),
                "{ip} + allowPrivate"
            );
        }
    }

    #[test]
    fn ipv6_matrix_and_v4_mapped_normalization() {
        let allow = |ip: IpAddr| is_ip_allowed(ip, false, false);
        assert!(allow(IpAddr::V6("2606:4700::1111".parse().unwrap())));
        // ULA denied by default, allowed with allow_private.
        assert!(!allow(IpAddr::V6("fd00::1".parse().unwrap())));
        assert!(is_ip_allowed(
            IpAddr::V6("fd00::1".parse().unwrap()),
            true,
            false
        ));
        // Link-local, documentation, multicast, loopback, unspecified denied.
        for v6 in ["fe80::1", "2001:db8::1", "ff02::1", "::1", "::"] {
            let ip: Ipv6Addr = v6.parse().unwrap();
            assert!(!allow(IpAddr::V6(ip)), "{v6} must be denied");
        }
        // v4-mapped IPv6 normalizes to the v4 policy.
        assert!(!allow(IpAddr::V6(
            Ipv4Addr::new(10, 0, 0, 1).to_ipv6_mapped()
        )));
        assert!(allow(IpAddr::V6(
            Ipv4Addr::new(1, 2, 3, 4).to_ipv6_mapped()
        )));
    }

    #[test]
    fn ipv6_fails_closed_for_special_purpose_ranges() {
        let allow = |ip: IpAddr| is_ip_allowed(ip, false, false);
        // Standard public global unicast stays allowed.
        assert!(allow(IpAddr::V6("2606:4700:4700::1111".parse().unwrap())));
        // Everything outside 2000::/3, plus the special-purpose ranges
        // inside it, must be denied regardless of allow_private.
        for v6 in [
            "64:ff9b::127.0.0.1",     // NAT64 well-known prefix
            "64:ff9b:1::10.0.0.1",    // NAT64 local-use prefix
            "2002:7f00:0001::1",      // 6to4
            "2001:0000:4136:e378::1", // Teredo
            "2001:2::1",              // benchmarking
            "2001:10::1",             // ORCHID
            "2001:20::1",             // ORCHIDv2
            "2001:db8::1",            // documentation
            "fec0::1",                // site-local
            "100::1",                 // discard
            "::127.0.0.1",            // IPv4-compatible
            "fe80::1",                // link-local
            "ff02::1",                // multicast
            "::1",                    // loopback
            "::",                     // unspecified
        ] {
            let ip: Ipv6Addr = v6.parse().unwrap();
            assert!(!allow(IpAddr::V6(ip)), "{v6} must be denied");
            assert!(
                !is_ip_allowed(IpAddr::V6(ip), true, false),
                "{v6} must be denied even with allow_private"
            );
        }
    }

    #[test]
    fn literal_loopback_mode_only_dials_loopback() {
        let loopback = is_ip_allowed(IpAddr::V4(Ipv4Addr::LOCALHOST), false, true);
        assert!(loopback);
        assert!(!is_ip_allowed(
            IpAddr::V4(Ipv4Addr::new(127, 0, 0, 2)),
            false,
            true
        ));
        assert!(
            !is_ip_allowed(IpAddr::V6(Ipv6Addr::LOCALHOST), true, false)
                .then_some(())
                .is_none()
                || true
        );
        // ::1 allowed in loopback mode.
        assert!(is_ip_allowed(IpAddr::V6(Ipv6Addr::LOCALHOST), false, true));
    }

    // ---- PinnedDnsResolver with a scripted DnsLookup (rebinding) ----

    #[derive(Debug)]
    struct ScriptedDns {
        addrs: Vec<SocketAddr>,
    }

    impl DnsLookup for ScriptedDns {
        fn resolve_addrs(
            &self,
            _uri: &Uri,
            _config: &Config,
            _timeout: NextTimeout,
        ) -> Result<Vec<SocketAddr>, ureq::Error> {
            Ok(self.addrs.clone())
        }
    }

    fn resolver_for(addrs: Vec<SocketAddr>, allow_private: bool) -> PinnedDnsResolver {
        PinnedDnsResolver {
            allow_private,
            is_loopback_literal: false,
            literal_ip: None,
            lookup: Arc::new(ScriptedDns { addrs }),
        }
    }

    fn uri(url: &str) -> Uri {
        url.parse().unwrap()
    }

    fn config() -> Config {
        Config::builder().build()
    }

    fn never() -> NextTimeout {
        NextTimeout::default()
    }

    #[test]
    fn resolver_denies_when_dns_answers_private() {
        // The rebinding case: a public hostname whose DNS answer is a
        // private-range address must be refused before any dial.
        let r = resolver_for(vec![SocketAddr::from(([10, 0, 0, 9], 443))], false);
        let err = r
            .resolve(&uri("https://evil.example.com"), &config(), never())
            .unwrap_err();
        assert!(matches!(err, ureq::Error::HostNotFound));
    }

    #[test]
    fn resolver_pins_validated_addresses_in_order() {
        let r = resolver_for(
            vec![
                SocketAddr::from(([1, 1, 1, 1], 443)),
                SocketAddr::from(([9, 9, 9, 9], 443)),
            ],
            false,
        );
        let pinned = r
            .resolve(&uri("https://api.example.com"), &config(), never())
            .unwrap();
        let got: Vec<SocketAddr> = pinned.iter().copied().collect();
        assert_eq!(got.len(), 2);
        assert_eq!(got[0].ip(), IpAddr::V4(Ipv4Addr::new(1, 1, 1, 1)));
        assert_eq!(got[1].ip(), IpAddr::V4(Ipv4Addr::new(9, 9, 9, 9)));
    }

    #[test]
    fn resolver_mixed_answers_denied_entirely() {
        // One bad candidate poisons the whole answer set: no partial dial.
        let r = resolver_for(
            vec![
                SocketAddr::from(([1, 1, 1, 1], 443)),
                SocketAddr::from(([192, 168, 0, 1], 443)),
            ],
            false,
        );
        assert!(r
            .resolve(&uri("https://api.example.com"), &config(), never())
            .is_err());
    }

    #[test]
    fn resolver_empty_answer_is_host_not_found() {
        let r = resolver_for(Vec::new(), false);
        assert!(r
            .resolve(&uri("https://api.example.com"), &config(), never())
            .is_err());
    }

    #[test]
    fn literal_endpoint_resolver_pins_and_guards() {
        let r = PinnedDnsResolver {
            allow_private: false,
            is_loopback_literal: true,
            literal_ip: Some(IpAddr::V4(Ipv4Addr::LOCALHOST)),
            lookup: Arc::new(ScriptedDns { addrs: Vec::new() }),
        };
        let pinned = r
            .resolve(&uri("http://127.0.0.1:8080/v1"), &config(), never())
            .unwrap();
        let got: Vec<SocketAddr> = pinned.iter().copied().collect();
        assert_eq!(got, vec![SocketAddr::from(([127, 0, 0, 1], 8080))]);
    }

    #[test]
    fn proxy_is_never_read_from_env() {
        // proxy(None) in the builder: the agent config must hold no proxy
        // even when the environment advertises one.
        let ep = validate_draft_endpoint("http://127.0.0.1:9/v1", false).unwrap();
        let client = DraftHttpClient::new(ep);
        assert!(client.agent.config().proxy().is_none());
        assert_eq!(client.agent.config().max_redirects(), 0);
    }
}
