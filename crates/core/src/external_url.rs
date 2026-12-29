//! Strict allowlist validator for external URLs opened in the system browser.
//!
//! Allows:
//! 1. Exact static official credential/setup pages for all supported platforms.
//! 2. Dynamic OAuth 2.0 PKCE authorize URLs for X, Tumblr, and Mastodon (each
//!    with its own strict rule, `response_type=code`, `code_challenge_method=S256`,
//!    fixed loopback `redirect_uri`, and platform-specific `scope` allowlist).
//! 3. Controlled dynamic instance setup templates for self-hosted platforms
//!    (Mastodon, WordPress, Ghost, Lemmy), validating host syntax, rejecting
//!    private/loopback/link-local literal IPs via `crevv_adapters::is_ip_allowed`,
//!    and permitting ONLY exact documented fragments on WordPress and Ghost.

use std::collections::HashMap;
use std::fmt;
use std::net::IpAddr;

use crevv_adapters::is_ip_allowed;
use url::Url;

/// Fixed loopback callback port for OAuth 2.0 PKCE across platforms.
pub const X_OAUTH2_CALLBACK_PORT: u16 = 53682;
/// Fixed loopback callback URL registered in the user's OAuth 2.0 app.
pub const X_OAUTH2_REDIRECT_URI: &str = "http://127.0.0.1:53682/callback";
/// Official X OAuth 2.0 authorization endpoint (opened in system browser).
pub const X_OAUTH2_AUTHORIZE_URL: &str = "https://x.com/i/oauth2/authorize";
/// Official Tumblr OAuth 2.0 authorization endpoint.
pub const TUMBLR_OAUTH2_AUTHORIZE_URL: &str = "https://www.tumblr.com/oauth2/authorize";

/// Official static credential/setup URLs.
pub const BLUESKY_APP_PASSWORDS_URL: &str = "https://bsky.app/settings/app-passwords";
pub const X_DEVELOPER_CONSOLE_URL: &str = "https://developer.x.com/en/portal/dashboard";
pub const DEVTO_API_KEYS_URL: &str = "https://dev.to/settings/extensions";
pub const HASHNODE_TOKENS_URL: &str = "https://hashnode.com/settings/developer";
pub const MEDIUM_IMPORT_URL: &str = "https://medium.com/p/import";
pub const TUMBLR_APPS_URL: &str = "https://www.tumblr.com/oauth/apps";
pub const TELEGRAM_BOTFATHER_URL: &str = "https://t.me/BotFather";
pub const DISCORD_WEBHOOK_GUIDE_URL: &str =
    "https://support.discord.com/hc/en-us/articles/228383668-Intro-to-Webhooks";
pub const DISCORD_DEV_PORTAL_URL: &str = "https://discord.com/developers/applications";
pub const SLACK_APPS_URL: &str = "https://api.slack.com/apps";
pub const FARCASTER_NEYNAR_URL: &str = "https://dev.neynar.com/";
pub const NOSTR_GUIDE_URL: &str = "https://nostr.how/en/get-started";

const STATIC_ALLOWLIST: &[&str] = &[
    BLUESKY_APP_PASSWORDS_URL,
    X_DEVELOPER_CONSOLE_URL,
    DEVTO_API_KEYS_URL,
    HASHNODE_TOKENS_URL,
    MEDIUM_IMPORT_URL,
    TUMBLR_APPS_URL,
    TELEGRAM_BOTFATHER_URL,
    DISCORD_WEBHOOK_GUIDE_URL,
    DISCORD_DEV_PORTAL_URL,
    SLACK_APPS_URL,
    FARCASTER_NEYNAR_URL,
    NOSTR_GUIDE_URL,
];

/// Allowed OAuth 2.0 scopes for X (no media upload scope).
pub const ALLOWED_X_SCOPES: &[&str] = &["tweet.read", "tweet.write", "users.read", "offline.access"];
/// Allowed OAuth 2.0 scopes for Tumblr.
pub const ALLOWED_TUMBLR_SCOPES: &[&str] = &["basic", "write", "offline_access"];
/// Allowed OAuth 2.0 scopes for Mastodon.
pub const ALLOWED_MASTODON_SCOPES: &[&str] = &["read", "read:accounts", "write:statuses"];

/// Required query keys for OAuth 2.0 PKCE authorize URLs. Each must appear
/// exactly once with a non-empty value.
const REQUIRED_OAUTH2_KEYS: &[&str] = &[
    "response_type",
    "client_id",
    "redirect_uri",
    "scope",
    "state",
    "code_challenge",
    "code_challenge_method",
];

struct OAuth2AuthorizeRule {
    allowed_scopes: &'static [&'static str],
    require_pkce: bool,
}

/// Fixed non-echoing rejection error: never includes the rejected URL or query.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ExternalUrlRejected;

impl fmt::Display for ExternalUrlRejected {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("This external link is not allowed to open.")
    }
}

/// Validate a raw external URL against the strict allowlist.
///
/// Raw-string checks run before `url::Url::parse` because URL parsers can
/// normalize dot-segments, trailing slashes, or whitespace/control bytes.
pub fn validate_external_url(raw: &str) -> Result<String, ExternalUrlRejected> {
    if raw.is_empty() {
        return Err(ExternalUrlRejected);
    }
    if raw.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(ExternalUrlRejected);
    }

    // Check exact static help URLs first (no query, no fragment).
    if STATIC_ALLOWLIST.contains(&raw) {
        return Ok(raw.to_string());
    }

    // Split optional fragment and query strictly from raw string.
    let (before_frag, raw_fragment) = match raw.split_once('#') {
        Some((b, f)) => (b, Some(f)),
        None => (raw, None),
    };
    let (before_query, query_part) = match before_frag.split_once('?') {
        Some((base, q)) => (base, Some(q)),
        None => (before_frag, None),
    };

    if before_query.contains("/./")
        || before_query.contains("/../")
        || before_query.ends_with("/.")
        || before_query.ends_with("/..")
        || before_query.contains('\\')
    {
        return Err(ExternalUrlRejected);
    }

    let parsed = Url::parse(raw).map_err(|_| ExternalUrlRejected)?;
    if parsed.scheme() != "https" {
        return Err(ExternalUrlRejected);
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(ExternalUrlRejected);
    }
    if let Some(port) = parsed.port() {
        if port != 443 {
            return Err(ExternalUrlRejected);
        }
    }

    let Some(after_scheme) = before_query.strip_prefix("https://") else {
        return Err(ExternalUrlRejected);
    };
    let Some((raw_host_port, raw_path)) = after_scheme.split_once('/') else {
        return Err(ExternalUrlRejected);
    };
    if raw_host_port.contains('@') || raw_path.contains("//") || raw_path.contains('@') {
        return Err(ExternalUrlRejected);
    }
    let raw_host = match raw_host_port.split_once(':') {
        Some((h, "443")) => h,
        Some(_) => return Err(ExternalUrlRejected),
        None => raw_host_port,
    };
    if !is_valid_public_host(&parsed, raw_host) {
        return Err(ExternalUrlRejected);
    }

    // 1. Dynamic OAuth 2.0 authorize URLs (never allow fragments).
    if raw_host.eq_ignore_ascii_case("x.com") && raw_path == "i/oauth2/authorize" {
        if raw_fragment.is_some() {
            return Err(ExternalUrlRejected);
        }
        validate_oauth2_query(
            query_part,
            OAuth2AuthorizeRule {
                allowed_scopes: ALLOWED_X_SCOPES,
                require_pkce: true,
            },
        )?;
        return Ok(raw.to_string());
    }
    if raw_host.eq_ignore_ascii_case("www.tumblr.com") && raw_path == "oauth2/authorize" {
        if raw_fragment.is_some() {
            return Err(ExternalUrlRejected);
        }
        validate_oauth2_query(
            query_part,
            OAuth2AuthorizeRule {
                allowed_scopes: ALLOWED_TUMBLR_SCOPES,
                require_pkce: true,
            },
        )?;
        return Ok(raw.to_string());
    }
    if raw_path == "oauth/authorize" {
        if raw_fragment.is_some() {
            return Err(ExternalUrlRejected);
        }
        validate_oauth2_query(
            query_part,
            OAuth2AuthorizeRule {
                allowed_scopes: ALLOWED_MASTODON_SCOPES,
                require_pkce: true,
            },
        )?;
        return Ok(raw.to_string());
    }

    // 2. Controlled dynamic instance setup templates (no query allowed).
    if query_part.is_some() {
        return Err(ExternalUrlRejected);
    }

    // Mastodon: https://<valid-host>/settings/applications
    if raw_path == "settings/applications" && raw_fragment.is_none() {
        return Ok(raw.to_string());
    }
    // Lemmy: https://<valid-host>/login
    if raw_path == "login" && raw_fragment.is_none() {
        return Ok(raw.to_string());
    }
    // WordPress (supports optional clean subpath):
    // https://<valid-host>[/<subpath>]/wp-admin/profile.php#application-passwords-section
    if let Some(prefix) = raw_path.strip_suffix("wp-admin/profile.php") {
        if raw_fragment == Some("application-passwords-section")
            && (prefix.is_empty() || is_clean_base_path_prefix(prefix))
        {
            return Ok(raw.to_string());
        }
        return Err(ExternalUrlRejected);
    }
    // Ghost (supports optional clean subpath):
    // https://<valid-host>[/<subpath>]/ghost/#/settings/integrations
    if let Some(prefix) = raw_path.strip_suffix("ghost/") {
        if raw_fragment == Some("/settings/integrations")
            && (prefix.is_empty() || is_clean_base_path_prefix(prefix))
        {
            return Ok(raw.to_string());
        }
        return Err(ExternalUrlRejected);
    }

    Err(ExternalUrlRejected)
}

fn is_clean_base_path_prefix(prefix: &str) -> bool {
    if !prefix.ends_with('/') {
        return false;
    }
    let trimmed = &prefix[..prefix.len() - 1];
    if trimmed.is_empty() || trimmed.starts_with('/') || trimmed.contains("//") {
        return false;
    }
    trimmed.split('/').all(|seg| {
        !seg.is_empty()
            && seg != "."
            && seg != ".."
            && seg
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    })
}

fn is_valid_public_host(parsed: &Url, raw_host: &str) -> bool {
    if raw_host.is_empty() || raw_host.eq_ignore_ascii_case("localhost") {
        return false;
    }
    let lower = raw_host.to_ascii_lowercase();
    if lower.ends_with(".local") || lower.ends_with(".localhost") || lower.ends_with(".internal") {
        return false;
    }
    let literal_ip = match parsed.host() {
        Some(url::Host::Ipv4(ip)) => Some(IpAddr::V4(ip)),
        Some(url::Host::Ipv6(ip)) => Some(IpAddr::V6(ip)),
        _ => None,
    };
    if let Some(ip) = literal_ip {
        return is_ip_allowed(ip, false, false);
    }
    // Require a valid DNS hostname with at least one dot and safe ASCII characters.
    let stripped = raw_host.trim_end_matches('.');
    if !stripped.contains('.') {
        return false;
    }
    stripped.split('.').all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    })
}

fn validate_oauth2_query(
    query_part: Option<&str>,
    rule: OAuth2AuthorizeRule,
) -> Result<(), ExternalUrlRejected> {
    let query = query_part.ok_or(ExternalUrlRejected)?;
    if query.is_empty() {
        return Err(ExternalUrlRejected);
    }
    let mut seen: HashMap<String, String> = HashMap::new();
    for segment in query.split('&') {
        if segment.is_empty() {
            return Err(ExternalUrlRejected);
        }
        let Some((raw_k, raw_v)) = segment.split_once('=') else {
            return Err(ExternalUrlRejected);
        };
        if raw_k.is_empty() || raw_v.is_empty() {
            return Err(ExternalUrlRejected);
        }
        let key = percent_decode_form(raw_k).ok_or(ExternalUrlRejected)?;
        let val = percent_decode_form(raw_v).ok_or(ExternalUrlRejected)?;
        if key.is_empty() || val.is_empty() {
            return Err(ExternalUrlRejected);
        }
        if !REQUIRED_OAUTH2_KEYS.contains(&key.as_str()) {
            return Err(ExternalUrlRejected);
        }
        if seen.insert(key, val).is_some() {
            return Err(ExternalUrlRejected);
        }
    }

    if seen.len() != REQUIRED_OAUTH2_KEYS.len() {
        return Err(ExternalUrlRejected);
    }
    if seen.get("response_type").map(String::as_str) != Some("code") {
        return Err(ExternalUrlRejected);
    }
    if rule.require_pkce && seen.get("code_challenge_method").map(String::as_str) != Some("S256") {
        return Err(ExternalUrlRejected);
    }

    let redirect_uri = seen.get("redirect_uri").ok_or(ExternalUrlRejected)?;
    if redirect_uri.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(ExternalUrlRejected);
    }
    let parsed_redirect = Url::parse(redirect_uri).map_err(|_| ExternalUrlRejected)?;
    if parsed_redirect.scheme() != "http"
        || parsed_redirect.host_str() != Some("127.0.0.1")
        || parsed_redirect.port() != Some(X_OAUTH2_CALLBACK_PORT)
        || parsed_redirect.path() != "/callback"
        || parsed_redirect.query().is_some()
        || parsed_redirect.fragment().is_some()
        || !parsed_redirect.username().is_empty()
        || parsed_redirect.password().is_some()
        || redirect_uri != X_OAUTH2_REDIRECT_URI
    {
        return Err(ExternalUrlRejected);
    }

    let scope = seen.get("scope").ok_or(ExternalUrlRejected)?;
    let scope_tokens: Vec<&str> = scope.split(' ').filter(|s| !s.is_empty()).collect();
    if scope_tokens.is_empty() {
        return Err(ExternalUrlRejected);
    }
    for token in &scope_tokens {
        if !rule.allowed_scopes.contains(token) {
            return Err(ExternalUrlRejected);
        }
    }

    let client_id = seen.get("client_id").ok_or(ExternalUrlRejected)?;
    if client_id.trim().is_empty() {
        return Err(ExternalUrlRejected);
    }

    let state = seen.get("state").ok_or(ExternalUrlRejected)?;
    if state.trim().is_empty() {
        return Err(ExternalUrlRejected);
    }

    let code_challenge = seen.get("code_challenge").ok_or(ExternalUrlRejected)?;
    if code_challenge.is_empty()
        || !code_challenge
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(ExternalUrlRejected);
    }

    Ok(())
}

/// Decode `application/x-www-form-urlencoded` bytes (`+` -> space, `%XX` -> byte).
fn percent_decode_form(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' => {
                if i + 2 >= bytes.len() {
                    return None;
                }
                let hi = hex_val(bytes[i + 1])?;
                let lo = hex_val(bytes[i + 2])?;
                out.push((hi << 4) | lo);
                i += 3;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8(out).ok()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn valid_authorize_url(base: &str, scope: &str) -> String {
        format!(
            "{base}?response_type=code&client_id=test_client&redirect_uri=http%3A%2F%2F127.0.0.1%3A53682%2Fcallback&scope={scope}&state=state_abc&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256"
        )
    }

    #[test]
    fn allows_all_static_official_urls() {
        for url in STATIC_ALLOWLIST {
            assert_eq!(validate_external_url(url).unwrap(), *url, "failed for {url}");
        }
    }

    #[test]
    fn allows_valid_oauth2_authorize_urls_for_x_tumblr_and_mastodon() {
        let x_url = valid_authorize_url(
            X_OAUTH2_AUTHORIZE_URL,
            "tweet.read%20tweet.write%20users.read%20offline.access",
        );
        assert!(validate_external_url(&x_url).is_ok());
        assert!(validate_external_url(&x_url.replace("https://x.com/", "https://x.com:443/")).is_ok());

        let tumblr_url = valid_authorize_url(
            TUMBLR_OAUTH2_AUTHORIZE_URL,
            "basic%20write%20offline_access",
        );
        assert!(validate_external_url(&tumblr_url).is_ok());

        let mastodon_url = valid_authorize_url(
            "https://mastodon.social/oauth/authorize",
            "read%20write:statuses",
        );
        assert!(validate_external_url(&mastodon_url).is_ok());
    }

    #[test]
    fn allows_controlled_instance_templates_and_exact_fragments() {
        let good = [
            "https://mastodon.social/settings/applications",
            "https://lemmy.world/login",
            "https://blog.example.com/wp-admin/profile.php#application-passwords-section",
            "https://example.com/blog/wp-admin/profile.php#application-passwords-section",
            "https://news.example.com/ghost/#/settings/integrations",
            "https://example.com/pub/ghost/#/settings/integrations",
        ];
        for url in good {
            assert_eq!(validate_external_url(url).unwrap(), url, "should allow {url}");
        }
    }

    #[test]
    fn rejects_invalid_static_fragment_ssrf_and_port_urls() {
        let bad = [
            "http://bsky.app/settings/app-passwords",
            "https://bsky.app/settings/app-passwords/",
            "https://bsky.app/settings/app-passwords?x=1",
            "https://bsky.app/settings/app-passwords#frag",
            "https://developer.x.com/en/docs",
            "https://user:pass@bsky.app/settings/app-passwords",
            "https://bsky.app:8443/settings/app-passwords",
            "https://evil.example/https://bsky.app/settings/app-passwords",
            "https://127.0.0.1/settings/applications",
            "https://10.0.0.5/settings/applications",
            "https://192.168.1.1/login",
            "https://169.254.169.254/login",
            "https://localhost/login",
            "https://mastodon.local/settings/applications",
            "https://blog.example.com/wp-admin/profile.php#wrong",
            "https://blog.example.com/wp-admin/profile.php",
            "https://news.example.com/ghost/#/settings/staff",
            "https://example.com/../blog/wp-admin/profile.php#application-passwords-section",
            "https://example.com/blog/wp-admin/profile.php?a=1#application-passwords-section",
            "https://mastodon.social:8443/settings/applications",
            "javascript:alert(1)",
            "",
        ];
        for url in bad {
            assert_eq!(validate_external_url(url), Err(ExternalUrlRejected), "should reject {url}");
        }
    }

    #[test]
    fn rejects_invalid_oauth2_authorize_urls() {
        let base = valid_authorize_url(
            X_OAUTH2_AUTHORIZE_URL,
            "tweet.read%20tweet.write%20users.read%20offline.access",
        );
        let bad = [
            base.replace("https://", "http://"),
            base.replace("https://x.com/", "https://evil-x.com/"),
            base.replace("https://x.com/", "https://user:pw@x.com/"),
            base.replace("https://x.com/", "https://x.com:8443/"),
            base.replace("/i/oauth2/authorize", "/i/oauth2/authorize/"),
            base.replace("/i/oauth2/authorize", "/i/oauth2/../oauth2/authorize"),
            format!("{base}#frag"),
            format!("{base}&extra=1"),
            format!("{base}&state=dup"),
            base.replace("response_type=code", "response_type=token"),
            base.replace("code_challenge_method=S256", "code_challenge_method=plain"),
            base.replace("127.0.0.1%3A53682", "127.0.0.1%3A9999"),
            valid_authorize_url(X_OAUTH2_AUTHORIZE_URL, "tweet.read%20media.write"),
            valid_authorize_url(TUMBLR_OAUTH2_AUTHORIZE_URL, "basic%20admin"),
            valid_authorize_url("https://127.0.0.1/oauth/authorize", "read"),
            valid_authorize_url("https://mastodon.social/oauth/authorize", "admin:read"),
        ];
        for url in &bad {
            assert_eq!(validate_external_url(url), Err(ExternalUrlRejected), "should reject {url}");
        }
    }
}
