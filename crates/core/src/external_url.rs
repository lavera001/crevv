//! Strict allowlist validator for external URLs opened in the system browser.
//!
//! Only three exact destinations are allowed:
//! 1. `https://x.com/i/oauth2/authorize` with exact required query parameters
//!    (`response_type`, `client_id`, `redirect_uri`, `scope`, `state`,
//!    `code_challenge`, `code_challenge_method`), each appearing exactly once.
//! 2. `https://bsky.app/settings/app-passwords` (exact, no query or fragment).
//! 3. `https://developer.x.com/en/portal/dashboard` (exact, no query or fragment).
//!
//! Lives in `crevv-core` (and is re-exported by `crevv-desktop-bridge`) so
//! headless CI compiles and tests it directly; the desktop host calls this
//! before invoking the OS default browser.

use std::collections::HashMap;
use std::fmt;

use url::Url;

/// Fixed loopback callback port for X OAuth 2.0 PKCE.
pub const X_OAUTH2_CALLBACK_PORT: u16 = 53682;
/// Fixed loopback callback URL registered in the user's X Developer App.
pub const X_OAUTH2_REDIRECT_URI: &str = "http://127.0.0.1:53682/callback";
/// Official X OAuth 2.0 authorization endpoint (opened in system browser).
pub const X_OAUTH2_AUTHORIZE_URL: &str = "https://x.com/i/oauth2/authorize";
/// Official Bluesky App Passwords settings page.
pub const BLUESKY_APP_PASSWORDS_URL: &str = "https://bsky.app/settings/app-passwords";
/// Official X Developer Console dashboard page.
pub const X_DEVELOPER_CONSOLE_URL: &str = "https://developer.x.com/en/portal/dashboard";

/// Allowed OAuth 2.0 scopes for this release (no media upload scope).
pub const ALLOWED_X_SCOPES: &[&str] = &["tweet.read", "tweet.write", "users.read", "offline.access"];

/// Required query keys for the X OAuth 2.0 authorize URL. Each must appear
/// exactly once with a non-empty value.
const REQUIRED_X_AUTHORIZE_KEYS: &[&str] = &[
    "response_type",
    "client_id",
    "redirect_uri",
    "scope",
    "state",
    "code_challenge",
    "code_challenge_method",
];

/// Fixed non-echoing rejection error: never includes the rejected URL or query.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ExternalUrlRejected;

impl fmt::Display for ExternalUrlRejected {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("This external link is not allowed to open.")
    }
}

/// Validate a raw external URL against the strict 3-URL allowlist.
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
    if raw.contains('#') {
        return Err(ExternalUrlRejected);
    }

    // Check exact static help URLs first.
    if raw == BLUESKY_APP_PASSWORDS_URL || raw == X_DEVELOPER_CONSOLE_URL {
        return Ok(raw.to_string());
    }

    // Reject path anomalies on the raw string before URL parsing can normalize them.
    let (before_query, query_part) = match raw.split_once('?') {
        Some((base, q)) => (base, Some(q)),
        None => (raw, None),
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
    if !parsed.username().is_empty() || parsed.password().is_some() || parsed.fragment().is_some() {
        return Err(ExternalUrlRejected);
    }
    // Reject non-default ports (and reject explicit `:443` on raw host unless standard?
    // Spec §7.1 allows empty port or 443 on x.com authorize URL).
    if let Some(port) = parsed.port() {
        if port != 443 {
            return Err(ExternalUrlRejected);
        }
    }

    let host = parsed.host_str().ok_or(ExternalUrlRejected)?;
    if !host.eq_ignore_ascii_case("x.com") {
        return Err(ExternalUrlRejected);
    }
    // Reject trailing slash or any path other than exact `/i/oauth2/authorize`.
    if parsed.path() != "/i/oauth2/authorize" {
        return Err(ExternalUrlRejected);
    }
    // Also verify the raw base before `?` matches exact path (catches double slashes
    // or case/dot tricks after host).
    let Some(after_scheme) = before_query.strip_prefix("https://") else {
        return Err(ExternalUrlRejected);
    };
    let Some((raw_host_port, raw_path)) = after_scheme.split_once('/') else {
        return Err(ExternalUrlRejected);
    };
    if raw_host_port.contains('@') {
        return Err(ExternalUrlRejected);
    }
    let raw_host = match raw_host_port.split_once(':') {
        Some((h, "443")) => h,
        Some(_) => return Err(ExternalUrlRejected),
        None => raw_host_port,
    };
    if !raw_host.eq_ignore_ascii_case("x.com") || raw_path != "i/oauth2/authorize" {
        return Err(ExternalUrlRejected);
    }

    let query = query_part.ok_or(ExternalUrlRejected)?;
    if query.is_empty() {
        return Err(ExternalUrlRejected);
    }
    // Parse raw pairs to catch duplicate keys, empty values, and unknown keys
    // before `url::Url` decoding could obscure them. Both `%20` and `+` are
    // handled as spaces by `form_urlencoded` / `query_pairs()`.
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
        if !REQUIRED_X_AUTHORIZE_KEYS.contains(&key.as_str()) {
            return Err(ExternalUrlRejected);
        }
        if seen.insert(key, val).is_some() {
            return Err(ExternalUrlRejected);
        }
    }

    if seen.len() != REQUIRED_X_AUTHORIZE_KEYS.len() {
        return Err(ExternalUrlRejected);
    }

    if seen.get("response_type").map(String::as_str) != Some("code") {
        return Err(ExternalUrlRejected);
    }
    if seen.get("code_challenge_method").map(String::as_str) != Some("S256") {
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
        if !ALLOWED_X_SCOPES.contains(token) {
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

    Ok(raw.to_string())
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

    fn valid_authorize_url(scope: &str) -> String {
        format!(
            "https://x.com/i/oauth2/authorize?response_type=code&client_id=test_client&redirect_uri=http%3A%2F%2F127.0.0.1%3A53682%2Fcallback&scope={scope}&state=state_abc&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256"
        )
    }

    #[test]
    fn allows_exact_help_urls_and_valid_authorize_url() {
        assert_eq!(
            validate_external_url(BLUESKY_APP_PASSWORDS_URL).unwrap(),
            BLUESKY_APP_PASSWORDS_URL
        );
        assert_eq!(
            validate_external_url(X_DEVELOPER_CONSOLE_URL).unwrap(),
            X_DEVELOPER_CONSOLE_URL
        );
        let pct20 = valid_authorize_url("tweet.read%20tweet.write%20users.read%20offline.access");
        assert!(validate_external_url(&pct20).is_ok());
        let plus = valid_authorize_url("tweet.read+tweet.write+users.read+offline.access");
        assert!(validate_external_url(&plus).is_ok());
        let port443 = pct20.replace("https://x.com/", "https://x.com:443/");
        assert!(validate_external_url(&port443).is_ok());
    }

    #[test]
    fn rejects_invalid_help_urls() {
        let bad = [
            "http://bsky.app/settings/app-passwords",
            "https://bsky.app/settings/app-passwords/",
            "https://bsky.app/settings/app-passwords?x=1",
            "https://bsky.app/settings/app-passwords#frag",
            "https://bsky.app/settings/other",
            "https://developer.x.com/en/portal/dashboard/",
            "https://developer.x.com/en/portal/dashboard?foo=bar",
            "https://developer.x.com/en/portal/dashboard#top",
            "https://developer.x.com/en/docs",
            "https://user:pass@bsky.app/settings/app-passwords",
            "https://bsky.app:8443/settings/app-passwords",
            "https://evil.example/https://bsky.app/settings/app-passwords",
            "javascript:alert(1)",
            "",
        ];
        for url in bad {
            assert_eq!(validate_external_url(url), Err(ExternalUrlRejected), "{url}");
        }
    }

    #[test]
    fn rejects_invalid_authorize_urls() {
        let base = valid_authorize_url("tweet.read%20tweet.write%20users.read%20offline.access");
        let bad = [
            base.replace("https://", "http://"),
            base.replace("https://x.com/", "https://evil-x.com/"),
            base.replace("https://x.com/", "https://x.com.evil.example/"),
            base.replace("https://x.com/", "https://user:pw@x.com/"),
            base.replace("https://x.com/", "https://x.com:8443/"),
            base.replace("/i/oauth2/authorize", "/i/oauth2/authorize/"),
            base.replace("/i/oauth2/authorize", "/i/oauth2/../oauth2/authorize"),
            base.replace("/i/oauth2/authorize", "/i/./oauth2/authorize"),
            format!("{base}#frag"),
            format!("{base}&extra=1"),
            format!("{base}&state=dup"),
            base.replace("response_type=code", "response_type=token"),
            base.replace("code_challenge_method=S256", "code_challenge_method=plain"),
            base.replace("code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", "code_challenge=bad+chars="),
            base.replace("client_id=test_client", "client_id="),
            base.replace("&state=state_abc", ""),
            base.replace("127.0.0.1%3A53682", "127.0.0.1%3A9999"),
            base.replace("127.0.0.1%3A53682", "localhost%3A53682"),
            base.replace("%2Fcallback", "%2Fother"),
            valid_authorize_url("tweet.read%20media.write"),
            valid_authorize_url("tweet.read%20dm.read"),
            format!(" {base}"),
            format!("{base}\n"),
        ];
        for url in &bad {
            assert_eq!(validate_external_url(url), Err(ExternalUrlRejected), "{url}");
        }
    }
}
