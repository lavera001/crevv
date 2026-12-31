//! Parameterized loopback OAuth 2.0/2.1 runner and token refresh helper.
//!
//! Shares the single global callback port 53682 across Mastodon, Tumblr,
//! LinkedIn (Native PKCE), Pinterest v5, Dribbble v2, Twitch Helix, and Reddit
//! (legacy approved installed apps only).

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::external_url::{
    validate_external_url, ALLOWED_BILIBILI_SCOPES, ALLOWED_DOUYIN_SCOPES, ALLOWED_DRIBBBLE_SCOPES,
    ALLOWED_KUAISHOU_SCOPES, ALLOWED_LINKEDIN_SCOPES, ALLOWED_MASTODON_SCOPES,
    ALLOWED_PINTEREST_SCOPES, ALLOWED_REDDIT_SCOPES, ALLOWED_SOUNDCLOUD_SCOPES,
    ALLOWED_TIKTOK_SCOPES, ALLOWED_TUMBLR_SCOPES, ALLOWED_TWITCH_SCOPES, ALLOWED_WEIBO_SCOPES,
    ALLOWED_YOUTUBE_SCOPES, BILIBILI_OAUTH2_AUTHORIZE_URL, DOUYIN_OAUTH2_AUTHORIZE_URL,
    DRIBBBLE_OAUTH2_AUTHORIZE_URL, KUAISHOU_OAUTH2_AUTHORIZE_URL, LINKEDIN_OAUTH2_AUTHORIZE_URL,
    PINTEREST_OAUTH2_AUTHORIZE_URL, REDDIT_OAUTH2_AUTHORIZE_URL, SOUNDCLOUD_OAUTH2_AUTHORIZE_URL,
    TIKTOK_OAUTH2_AUTHORIZE_URL, TUMBLR_OAUTH2_AUTHORIZE_URL, TWITCH_OAUTH2_AUTHORIZE_URL,
    WEIBO_OAUTH2_AUTHORIZE_URL, X_OAUTH2_REDIRECT_URI, YOUTUBE_OAUTH2_AUTHORIZE_URL,
};
use crate::keyring::KeyringStore;
use crate::publish::sha256_bytes;
use crate::social::http::{
    normalize_public_instance_url, PinnedSocialHttpTransport, SocialHttpRequest,
    SocialHttpTransport,
};
use crate::social::platforms::connect_platform;
use crate::social::{load_secret, save_secret_bounded, SocialAdapterError, SocialStatusInfo};
use crate::x_auth::{bind_oauth2_callback_listener, parse_oauth2_callback_request};
use crate::x_crypto::{base64_encode, base64url_encode, fill_random, hex_encode, percent_encode};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PkceEncoding {
    /// RFC 7636 default (`base64url(sha256(verifier))`).
    Base64Url,
    /// TikTok Desktop Login Kit (`hex_lower(sha256(verifier))`).
    HexLower,
}

impl PkceEncoding {
    pub fn compute_challenge(self, verifier: &str) -> String {
        let digest = sha256_bytes(verifier.as_bytes());
        match self {
            Self::Base64Url => base64url_encode(&digest),
            Self::HexLower => hex_encode(&digest),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenAuthScheme {
    /// Standard `Authorization: Bearer <token>`.
    Bearer,
    /// SoundCloud `Authorization: OAuth <token>`.
    OAuth,
}

impl TokenAuthScheme {
    pub fn format_header(self, token: &str) -> String {
        match self {
            Self::Bearer => format!("Bearer {token}"),
            Self::OAuth => format!("OAuth {token}"),
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct OAuth2ProviderConfig {
    pub platform: &'static str,
    pub authorize_url: &'static str,
    pub token_url: &'static str,
    pub client_id_param: &'static str,
    pub pkce_encoding: Option<PkceEncoding>,
    pub requires_client_secret: bool,
    pub scope_separator: &'static str,
    pub allowed_scopes: &'static [&'static str],
    pub default_scopes: &'static [&'static str],
    pub token_auth_scheme: TokenAuthScheme,
    pub rotating_refresh_token: bool,
    /// Use HTTP Basic auth (`client_id:client_secret`) on token requests (Reddit / Pinterest).
    pub use_basic_auth_token_exchange: bool,
    /// Optional extra authorize query param, e.g. Reddit `duration=permanent`.
    pub extra_authorize_param: Option<(&'static str, &'static str)>,
}

/// Declarative OAuth2 configs for static-endpoint providers.
pub fn static_oauth2_provider_config(platform: &str) -> Option<OAuth2ProviderConfig> {
    match platform {
        "tumblr" => Some(OAuth2ProviderConfig {
            platform: "tumblr",
            authorize_url: TUMBLR_OAUTH2_AUTHORIZE_URL,
            token_url: "https://api.tumblr.com/v2/oauth2/token",
            client_id_param: "client_id",
            pkce_encoding: Some(PkceEncoding::Base64Url),
            requires_client_secret: false,
            scope_separator: " ",
            allowed_scopes: ALLOWED_TUMBLR_SCOPES,
            default_scopes: &["basic", "write", "offline_access"],
            token_auth_scheme: TokenAuthScheme::Bearer,
            rotating_refresh_token: false,
            use_basic_auth_token_exchange: false,
            extra_authorize_param: None,
        }),
        "linkedin" => Some(OAuth2ProviderConfig {
            platform: "linkedin",
            authorize_url: LINKEDIN_OAUTH2_AUTHORIZE_URL,
            token_url: "https://www.linkedin.com/oauth/v2/accessToken",
            client_id_param: "client_id",
            pkce_encoding: Some(PkceEncoding::Base64Url),
            requires_client_secret: false,
            scope_separator: " ",
            allowed_scopes: ALLOWED_LINKEDIN_SCOPES,
            default_scopes: &["openid", "profile", "w_member_social"],
            token_auth_scheme: TokenAuthScheme::Bearer,
            rotating_refresh_token: false,
            use_basic_auth_token_exchange: false,
            extra_authorize_param: None,
        }),
        "pinterest" => Some(OAuth2ProviderConfig {
            platform: "pinterest",
            authorize_url: PINTEREST_OAUTH2_AUTHORIZE_URL,
            token_url: "https://api.pinterest.com/v5/oauth/token",
            client_id_param: "client_id",
            pkce_encoding: None,
            requires_client_secret: true,
            scope_separator: " ",
            allowed_scopes: ALLOWED_PINTEREST_SCOPES,
            default_scopes: &["boards:read", "pins:read", "pins:write", "user_accounts:read"],
            token_auth_scheme: TokenAuthScheme::Bearer,
            rotating_refresh_token: false,
            use_basic_auth_token_exchange: true,
            extra_authorize_param: None,
        }),
        "dribbble" => Some(OAuth2ProviderConfig {
            platform: "dribbble",
            authorize_url: DRIBBBLE_OAUTH2_AUTHORIZE_URL,
            token_url: "https://dribbble.com/oauth/token",
            client_id_param: "client_id",
            pkce_encoding: None,
            requires_client_secret: true,
            scope_separator: " ",
            allowed_scopes: ALLOWED_DRIBBBLE_SCOPES,
            default_scopes: &["public", "upload"],
            token_auth_scheme: TokenAuthScheme::Bearer,
            rotating_refresh_token: false,
            use_basic_auth_token_exchange: false,
            extra_authorize_param: None,
        }),
        "twitch" => Some(OAuth2ProviderConfig {
            platform: "twitch",
            authorize_url: TWITCH_OAUTH2_AUTHORIZE_URL,
            token_url: "https://id.twitch.tv/oauth2/token",
            client_id_param: "client_id",
            pkce_encoding: Some(PkceEncoding::Base64Url),
            requires_client_secret: false,
            scope_separator: " ",
            allowed_scopes: ALLOWED_TWITCH_SCOPES,
            default_scopes: &["moderator:manage:announcements", "clips:edit"],
            token_auth_scheme: TokenAuthScheme::Bearer,
            rotating_refresh_token: false,
            use_basic_auth_token_exchange: false,
            extra_authorize_param: None,
        }),
        "reddit" => Some(OAuth2ProviderConfig {
            platform: "reddit",
            authorize_url: REDDIT_OAUTH2_AUTHORIZE_URL,
            token_url: "https://www.reddit.com/api/v1/access_token",
            client_id_param: "client_id",
            pkce_encoding: Some(PkceEncoding::Base64Url),
            requires_client_secret: false,
            scope_separator: " ",
            allowed_scopes: ALLOWED_REDDIT_SCOPES,
            default_scopes: &["submit", "identity", "read"],
            token_auth_scheme: TokenAuthScheme::Bearer,
            rotating_refresh_token: false,
            use_basic_auth_token_exchange: true,
            extra_authorize_param: Some(("duration", "permanent")),
        }),
        "youtube" => Some(OAuth2ProviderConfig {
            platform: "youtube",
            authorize_url: YOUTUBE_OAUTH2_AUTHORIZE_URL,
            token_url: "https://oauth2.googleapis.com/token",
            client_id_param: "client_id",
            pkce_encoding: Some(PkceEncoding::Base64Url),
            requires_client_secret: false,
            scope_separator: " ",
            allowed_scopes: ALLOWED_YOUTUBE_SCOPES,
            default_scopes: ALLOWED_YOUTUBE_SCOPES,
            token_auth_scheme: TokenAuthScheme::Bearer,
            rotating_refresh_token: false,
            use_basic_auth_token_exchange: false,
            extra_authorize_param: Some(("access_type", "offline")),
        }),
        "tiktok" => Some(OAuth2ProviderConfig {
            platform: "tiktok",
            authorize_url: TIKTOK_OAUTH2_AUTHORIZE_URL,
            token_url: "https://open.tiktokapis.com/v2/oauth/token/",
            client_id_param: "client_key",
            pkce_encoding: Some(PkceEncoding::HexLower),
            requires_client_secret: true,
            scope_separator: ",",
            allowed_scopes: ALLOWED_TIKTOK_SCOPES,
            default_scopes: &["user.info.basic", "video.publish"],
            token_auth_scheme: TokenAuthScheme::Bearer,
            rotating_refresh_token: false,
            use_basic_auth_token_exchange: false,
            extra_authorize_param: None,
        }),
        "soundcloud" => Some(OAuth2ProviderConfig {
            platform: "soundcloud",
            authorize_url: SOUNDCLOUD_OAUTH2_AUTHORIZE_URL,
            token_url: "https://secure.soundcloud.com/oauth/token",
            client_id_param: "client_id",
            pkce_encoding: Some(PkceEncoding::Base64Url),
            requires_client_secret: false,
            scope_separator: " ",
            allowed_scopes: ALLOWED_SOUNDCLOUD_SCOPES,
            default_scopes: &[],
            token_auth_scheme: TokenAuthScheme::OAuth,
            rotating_refresh_token: true,
            use_basic_auth_token_exchange: false,
            extra_authorize_param: None,
        }),
        "weibo" => Some(OAuth2ProviderConfig {
            platform: "weibo",
            authorize_url: WEIBO_OAUTH2_AUTHORIZE_URL,
            token_url: "https://api.weibo.com/oauth2/access_token",
            client_id_param: "client_id",
            pkce_encoding: None,
            requires_client_secret: true,
            scope_separator: ",",
            allowed_scopes: ALLOWED_WEIBO_SCOPES,
            default_scopes: &[],
            token_auth_scheme: TokenAuthScheme::Bearer,
            rotating_refresh_token: false,
            use_basic_auth_token_exchange: false,
            extra_authorize_param: None,
        }),
        "kuaishou" => Some(OAuth2ProviderConfig {
            platform: "kuaishou",
            authorize_url: KUAISHOU_OAUTH2_AUTHORIZE_URL,
            token_url: "https://open.kuaishou.com/oauth2/access_token",
            client_id_param: "app_id",
            pkce_encoding: None,
            requires_client_secret: true,
            scope_separator: ",",
            allowed_scopes: ALLOWED_KUAISHOU_SCOPES,
            default_scopes: &["user_info", "user_video_publish"],
            token_auth_scheme: TokenAuthScheme::Bearer,
            rotating_refresh_token: false,
            use_basic_auth_token_exchange: false,
            extra_authorize_param: None,
        }),
        "bilibili" => Some(OAuth2ProviderConfig {
            platform: "bilibili",
            authorize_url: BILIBILI_OAUTH2_AUTHORIZE_URL,
            token_url: "https://api.bilibili.com/x/account-oauth2/v1/token",
            client_id_param: "client_id",
            pkce_encoding: None,
            requires_client_secret: true,
            scope_separator: ",",
            allowed_scopes: ALLOWED_BILIBILI_SCOPES,
            default_scopes: &["USER_INFO", "ARC_BASE"],
            token_auth_scheme: TokenAuthScheme::Bearer,
            rotating_refresh_token: false,
            use_basic_auth_token_exchange: false,
            extra_authorize_param: None,
        }),
        "douyin" => Some(OAuth2ProviderConfig {
            platform: "douyin",
            authorize_url: DOUYIN_OAUTH2_AUTHORIZE_URL,
            token_url: "https://open.douyin.com/oauth/access_token/",
            client_id_param: "client_key",
            pkce_encoding: None,
            requires_client_secret: true,
            scope_separator: ",",
            allowed_scopes: ALLOWED_DOUYIN_SCOPES,
            default_scopes: &["user_info", "video.create.bind"],
            token_auth_scheme: TokenAuthScheme::Bearer,
            rotating_refresh_token: false,
            use_basic_auth_token_exchange: false,
            extra_authorize_param: None,
        }),
        _ => None,
    }
}

/// Build an OAuth 2.0 authorization URL from a declarative config.
pub fn build_authorize_url(
    config: &OAuth2ProviderConfig,
    client_id: &str,
    redirect_uri: &str,
    state: &str,
    code_verifier: Option<&str>,
    scopes: Option<&[&str]>,
) -> Result<String, String> {
    let chosen = scopes.unwrap_or(config.default_scopes);
    if chosen.is_empty() && !matches!(config.platform, "soundcloud" | "weibo") {
        return Err("At least one OAuth scope is required.".into());
    }
    for s in chosen {
        if !config.allowed_scopes.contains(s) {
            return Err("Requested OAuth scope is not allowed.".into());
        }
    }
    let scope_str = chosen.join(config.scope_separator);
    let mut url = format!(
        "{}?response_type=code&{}={}&redirect_uri={}&state={}",
        config.authorize_url,
        config.client_id_param,
        percent_encode(client_id),
        percent_encode(redirect_uri),
        percent_encode(state),
    );
    if !scope_str.is_empty() {
        url.push_str(&format!("&scope={}", percent_encode(&scope_str)));
    }
    if let Some(enc) = config.pkce_encoding {
        let verifier = code_verifier
            .ok_or_else(|| "PKCE code verifier is required for this platform.".to_string())?;
        let challenge = enc.compute_challenge(verifier);
        url.push_str(&format!(
            "&code_challenge={}&code_challenge_method=S256",
            percent_encode(&challenge)
        ));
    }
    if let Some((k, v)) = config.extra_authorize_param {
        url.push_str(&format!("&{}={}", percent_encode(k), percent_encode(v)));
    }
    Ok(url)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RefreshedOAuth2Token {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_at: Option<u64>,
}

/// Refresh an OAuth 2.0/2.1 access token using the stored `refresh` slot.
///
/// For providers with `rotating_refresh_token == true` (e.g. SoundCloud), both
/// the new `access` and new `refresh` tokens are persisted atomically (and we
/// refuse empty/missing replacements) before returning so crashes/retries do not
/// drop the user's single-use refresh token.
pub fn refresh_oauth2_token(
    config: &OAuth2ProviderConfig,
    client_id: &str,
    now_secs: u64,
    keyring: &dyn KeyringStore,
    http: &mut dyn SocialHttpTransport,
) -> Result<RefreshedOAuth2Token, SocialAdapterError> {
    let refresh_token = load_secret(keyring, config.platform, "refresh")?
        .map(|s| s.expose().to_string())
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| {
            SocialAdapterError::new(
                "auth_expired",
                "Saved session expired and no refresh token is available. Reconnect your account.",
            )
        })?;
    let client_secret = load_secret(keyring, config.platform, "client_secret")?
        .map(|s| s.expose().to_string())
        .filter(|s| !s.trim().is_empty());

    let mut form = format!(
        "grant_type=refresh_token&refresh_token={}",
        percent_encode(&refresh_token)
    );
    let mut headers = Vec::new();
    if config.use_basic_auth_token_exchange {
        let secret = client_secret.as_deref().unwrap_or("");
        let basic = base64_encode(format!("{client_id}:{secret}").as_bytes());
        headers.push(("Authorization".to_string(), format!("Basic {basic}")));
    } else {
        form.push_str(&format!(
            "&{}={}",
            config.client_id_param,
            percent_encode(client_id)
        ));
        if let Some(ref secret) = client_secret {
            form.push_str(&format!("&client_secret={}", percent_encode(secret)));
        }
    }

    let resp = http
        .execute(&SocialHttpRequest {
            method: "POST".into(),
            url: config.token_url.to_string(),
            headers,
            body: Some(form),
            form_encoded: true, max_response_bytes: None,
        })
        .map_err(|e| SocialAdapterError::new("network", e.message))?;

    if !(200..300).contains(&resp.status) {
        return Err(SocialAdapterError::new(
            "auth_expired",
            "Token refresh failed. Reconnect your account.",
        ));
    }

    let data = resp.json().ok_or_else(|| {
        SocialAdapterError::new("invalid_response", "Invalid token refresh response.")
    })?;
    let new_access = data
        .get("access_token")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .ok_or_else(|| {
            SocialAdapterError::new(
                "invalid_response",
                "Token refresh did not return an access token.",
            )
        })?;
    let new_refresh = data
        .get("refresh_token")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    if config.rotating_refresh_token && new_refresh.is_none() {
        return Err(SocialAdapterError::new(
            "invalid_response",
            "Token refresh did not return a rotated refresh token.",
        ));
    }

    let expires_at = data
        .get("expires_in")
        .and_then(Value::as_u64)
        .map(|secs| now_secs.saturating_add(secs));

    // Persist rotated refresh token first if rotating, then access token.
    if let Some(ref r) = new_refresh {
        save_secret_bounded(keyring, config.platform, "refresh", r)?;
    }
    save_secret_bounded(keyring, config.platform, "access", &new_access)?;

    Ok(RefreshedOAuth2Token {
        access_token: new_access,
        refresh_token: new_refresh,
        expires_at,
    })
}

/// Build and allowlist-validate a manual HTTPS OAuth 2.0 authorization URL for
/// platforms that require registered public HTTPS redirect URIs (e.g. Weibo, Kuaishou).
pub fn build_manual_https_authorize_url(
    config: &OAuth2ProviderConfig,
    client_id: &str,
    redirect_uri: &str,
    state: Option<&str>,
    scopes: Option<&[&str]>,
) -> Result<String, SocialAdapterError> {
    let cid = client_id.trim();
    if cid.is_empty() {
        return Err(SocialAdapterError::new(
            "invalid_params",
            format!("{} is required.", config.client_id_param),
        ));
    }
    let redirect = redirect_uri.trim();
    crevv_adapters::validate_public_url_443(redirect, "https").map_err(|_| {
        SocialAdapterError::new(
            "invalid_url",
            "Redirect URI must be a public HTTPS URL on port 443.",
        )
    })?;
    let state_val = match state.map(str::trim).filter(|s| !s.is_empty()) {
        Some(s) => s.to_string(),
        None => gen_token(16).map_err(|m| SocialAdapterError::new("crypto_error", m))?,
    };
    let url = build_authorize_url(config, cid, redirect, &state_val, None, scopes)
        .map_err(|m| SocialAdapterError::new("invalid_params", m))?;
    validate_external_url(&url).map_err(|_| {
        SocialAdapterError::new(
            "invalid_url",
            "Generated authorization URL failed allowlist validation.",
        )
    })?;
    Ok(url)
}

/// Exchange a user-pasted authorization `code` for tokens using a public HTTPS
/// `redirect_uri` over `SocialHttpTransport` (no loopback listener required).
#[allow(clippy::too_many_arguments)]
pub fn exchange_manual_oauth2_code(
    config: &OAuth2ProviderConfig,
    client_id: &str,
    client_secret: &str,
    redirect_uri: &str,
    code: &str,
    now_secs: u64,
    keyring: &dyn KeyringStore,
    http: &mut dyn SocialHttpTransport,
) -> Result<RefreshedOAuth2Token, SocialAdapterError> {
    let cid = client_id.trim();
    let csec = client_secret.trim();
    let redirect = redirect_uri.trim();
    let auth_code = code.trim();
    if cid.is_empty() || auth_code.is_empty() {
        return Err(SocialAdapterError::new(
            "invalid_params",
            "Client ID and authorization code are required.",
        ));
    }
    if config.requires_client_secret && csec.is_empty() {
        return Err(SocialAdapterError::new(
            "invalid_params",
            "Client secret is required.",
        ));
    }
    crevv_adapters::validate_public_url_443(redirect, "https").map_err(|_| {
        SocialAdapterError::new(
            "invalid_url",
            "Redirect URI must be a public HTTPS URL on port 443.",
        )
    })?;

    let mut form = format!(
        "grant_type=authorization_code&{}={}&redirect_uri={}&code={}",
        config.client_id_param,
        percent_encode(cid),
        percent_encode(redirect),
        percent_encode(auth_code),
    );
    if !csec.is_empty() {
        let secret_param = if config.client_id_param == "app_id" {
            "app_secret"
        } else {
            "client_secret"
        };
        form.push_str(&format!("&{secret_param}={}", percent_encode(csec)));
    }

    let resp = http
        .execute(&SocialHttpRequest {
            method: "POST".into(),
            url: config.token_url.to_string(),
            headers: vec![],
            body: Some(form),
            form_encoded: true, max_response_bytes: None,
        })
        .map_err(|e| SocialAdapterError::new("network", e.message))?;

    if !(200..300).contains(&resp.status) {
        return Err(SocialAdapterError::new(
            "auth_failed",
            "Authorization code exchange failed. Verify your app credentials, redirect URI, and code.",
        ));
    }
    let data = resp.json().ok_or_else(|| {
        SocialAdapterError::new("invalid_response", "Invalid token exchange response.")
    })?;
    let access_token = data
        .get("access_token")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .ok_or_else(|| {
            SocialAdapterError::new(
                "invalid_response",
                "Token exchange did not return an access token.",
            )
        })?;
    let refresh_token = data
        .get("refresh_token")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let expires_at = data
        .get("expires_in")
        .and_then(Value::as_u64)
        .map(|secs| now_secs.saturating_add(secs));

    save_secret_bounded(keyring, config.platform, "access", &access_token)?;
    if let Some(ref r) = refresh_token {
        save_secret_bounded(keyring, config.platform, "refresh", r)?;
    }
    if !csec.is_empty() {
        save_secret_bounded(keyring, config.platform, "client_secret", csec)?;
    }

    Ok(RefreshedOAuth2Token {
        access_token,
        refresh_token,
        expires_at,
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum GenericOAuth2State {
    Pending,
    Connected { account: SocialStatusInfo },
    Cancelled,
    TimedOut,
    Failed { message: String },
}

pub struct ActiveGenericOAuth2Flow {
    pub flow_id: String,
    pub platform: String,
    pub expires_at: u64,
    port: u16,
    cancel: Arc<AtomicBool>,
    state: Arc<Mutex<GenericOAuth2State>>,
}

impl ActiveGenericOAuth2Flow {
    pub fn cancel(&self) {
        self.cancel.store(true, Ordering::SeqCst);
        let mut st = self.state.lock().expect("oauth2 flow lock poisoned");
        if matches!(*st, GenericOAuth2State::Pending) {
            *st = GenericOAuth2State::Cancelled;
        }
        let _ = std::net::TcpStream::connect_timeout(
            &std::net::SocketAddr::from(([127, 0, 0, 1], self.port)),
            Duration::from_millis(50),
        );
    }

    pub fn poll(&self) -> GenericOAuth2State {
        self.state.lock().expect("oauth2 flow lock poisoned").clone()
    }

    pub fn is_terminal(&self) -> bool {
        !matches!(self.poll(), GenericOAuth2State::Pending)
    }
}

fn gen_token(len: usize) -> Result<String, &'static str> {
    let mut buf = vec![0u8; len];
    fill_random(&mut buf).map_err(|_| "OS random source unavailable.")?;
    Ok(base64url_encode(&buf))
}

fn gen_flow_id() -> Result<String, &'static str> {
    let mut buf = [0u8; 16];
    fill_random(&mut buf).map_err(|_| "OS random source unavailable.")?;
    Ok(hex_encode(&buf))
}

/// Start a loopback OAuth 2.0/2.1 flow for any configured platform.
#[allow(clippy::too_many_arguments)]
pub fn start_generic_oauth2_flow(
    platform: &str,
    params: &Value,
    port: u16,
    timeout: Duration,
    now_secs: u64,
    root: PathBuf,
    keyring: Arc<dyn KeyringStore + Send + Sync>,
    http: &mut dyn SocialHttpTransport,
) -> Result<(ActiveGenericOAuth2Flow, String), String> {
    let (client_id, client_secret, authorize_url, token_url, instance_url, pkce_encoding, scope_sep, allowed_scopes, default_scopes, use_basic_auth, extra_param, client_id_param, use_sandbox) =
        if platform == "mastodon" {
            let raw_instance = params
                .get("instance_url")
                .and_then(Value::as_str)
                .ok_or_else(|| "Mastodon instance domain is required.".to_string())?;
            let (base, _host) = normalize_public_instance_url(raw_instance)
                .map_err(|m| m.to_string())?;
            let reg = http
                .execute(&SocialHttpRequest {
                    method: "POST".into(),
                    url: format!("{base}/api/v1/apps"),
                    headers: vec![],
                    body: Some(
                        json!({
                            "client_name": "Crevv Desktop",
                            "redirect_uris": X_OAUTH2_REDIRECT_URI,
                            "scopes": "read read:accounts write:statuses",
                        })
                        .to_string(),
                    ),
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|e| e.message.to_string())?;
            if !(200..300).contains(&reg.status) {
                return Err("Mastodon app registration failed.".into());
            }
            let data = reg
                .json()
                .ok_or_else(|| "Invalid Mastodon registration response.".to_string())?;
            let cid = data
                .get("client_id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Mastodon did not return client_id.".to_string())?
                .to_string();
            let csec = data
                .get("client_secret")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            (
                cid,
                csec,
                format!("{base}/oauth/authorize"),
                format!("{base}/oauth/token"),
                Some(base),
                Some(PkceEncoding::Base64Url),
                " ",
                ALLOWED_MASTODON_SCOPES,
                &["read", "read:accounts", "write:statuses"][..],
                false,
                None,
                "client_id",
                false,
            )
        } else {
            let cfg = static_oauth2_provider_config(platform).ok_or_else(|| {
                "OAuth 2.0 browser flow is not supported for this platform.".to_string()
            })?;
            let cid = params
                .get("client_id")
                .or_else(|| params.get("client_key"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    format!("{} {} is required.", platform, cfg.client_id_param)
                })?
                .to_string();
            let csec = params
                .get("client_secret")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            if cfg.requires_client_secret && csec.is_none() {
                return Err(format!("{} client_secret is required.", platform));
            }
            let use_sandbox = params
                .get("use_sandbox")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let tok_url = if platform == "pinterest" && use_sandbox {
                "https://api-sandbox.pinterest.com/v5/oauth/token".to_string()
            } else {
                cfg.token_url.to_string()
            };
            (
                cid,
                csec,
                cfg.authorize_url.to_string(),
                tok_url,
                None,
                cfg.pkce_encoding,
                cfg.scope_separator,
                cfg.allowed_scopes,
                cfg.default_scopes,
                cfg.use_basic_auth_token_exchange,
                cfg.extra_authorize_param,
                cfg.client_id_param,
                use_sandbox,
            )
        };

    let verifier = if pkce_encoding.is_some() {
        Some(gen_token(32).map_err(|m| m.to_string())?)
    } else {
        None
    };
    let state_tok = gen_token(24).map_err(|m| m.to_string())?;
    let flow_id = gen_flow_id().map_err(|m| m.to_string())?;

    let scope_str = default_scopes.join(scope_sep);
    let _ = allowed_scopes;
    let mut auth_url = format!(
        "{authorize_url}?response_type=code&{client_id_param}={}&redirect_uri={}&state={}",
        percent_encode(&client_id),
        percent_encode(X_OAUTH2_REDIRECT_URI),
        percent_encode(&state_tok),
    );
    if !scope_str.is_empty() {
        auth_url.push_str(&format!("&scope={}", percent_encode(&scope_str)));
    }
    if let (Some(enc), Some(ver)) = (pkce_encoding, verifier.as_deref()) {
        let challenge = enc.compute_challenge(ver);
        auth_url.push_str(&format!(
            "&code_challenge={}&code_challenge_method=S256",
            percent_encode(&challenge)
        ));
    }
    if let Some((k, v)) = extra_param {
        auth_url.push_str(&format!("&{}={}", percent_encode(k), percent_encode(v)));
    }

    validate_external_url(&auth_url)
        .map_err(|_| "Generated authorization URL failed safety validation.".to_string())?;

    let listener = bind_oauth2_callback_listener(port)
        .map_err(|_| "Callback port 53682 is busy. Cancel any pending login and try again.".to_string())?;

    let cancel = Arc::new(AtomicBool::new(false));
    let state = Arc::new(Mutex::new(GenericOAuth2State::Pending));
    let cancel_bg = Arc::clone(&cancel);
    let state_bg = Arc::clone(&state);
    let platform_bg = platform.to_string();

    std::thread::spawn(move || {
        let deadline = Instant::now() + timeout;
        let code = loop {
            if cancel_bg.load(Ordering::SeqCst) {
                return;
            }
            if Instant::now() >= deadline {
                *state_bg.lock().expect("oauth2 lock") = GenericOAuth2State::TimedOut;
                return;
            }
            match listener.accept() {
                Ok((mut stream, _)) => {
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                    let mut buf = [0u8; 4096];
                    use std::io::{Read, Write};
                    let n = stream.read(&mut buf).unwrap_or(0);
                    let raw = String::from_utf8_lossy(&buf[..n]);
                    let params = match parse_oauth2_callback_request(&raw) {
                        Ok(p) => p,
                        Err(_) => continue,
                    };
                    if params.get("state").map(String::as_str) != Some(state_tok.as_str()) {
                        let body = "<html><body><h2>Authorization failed</h2><p>State mismatch. Return to Crevv and try again.</p></body></html>";
                        let _ = stream.write_all(format!("HTTP/1.1 400 Bad Request\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes());
                        *state_bg.lock().expect("oauth2 lock") = GenericOAuth2State::Failed {
                            message: "Authorization state mismatch.".into(),
                        };
                        return;
                    }
                    let Some(auth_code) = params.get("code").cloned().filter(|c| !c.is_empty()) else {
                        *state_bg.lock().expect("oauth2 lock") = GenericOAuth2State::Failed {
                            message: "Authorization was cancelled or denied.".into(),
                        };
                        return;
                    };
                    let body = "<html><body><h2>Connected</h2><p>You can close this tab and return to Crevv.</p></body></html>";
                    let _ = stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes());
                    break auth_code;
                }
                Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(80));
                }
                Err(_) => {
                    *state_bg.lock().expect("oauth2 lock") = GenericOAuth2State::Failed {
                        message: "Local callback listener failed.".into(),
                    };
                    return;
                }
            }
        };

        let mut form = format!(
            "grant_type=authorization_code&code={}&redirect_uri={}",
            percent_encode(&code),
            percent_encode(X_OAUTH2_REDIRECT_URI),
        );
        let mut headers = Vec::new();
        if use_basic_auth {
            let secret = client_secret.as_deref().unwrap_or("");
            let basic = base64_encode(format!("{client_id}:{secret}").as_bytes());
            headers.push(("Authorization".to_string(), format!("Basic {basic}")));
        } else {
            form.push_str(&format!(
                "&{client_id_param}={}",
                percent_encode(&client_id)
            ));
            if let Some(ref secret) = client_secret {
                form.push_str("&client_secret=");
                form.push_str(&percent_encode(secret));
            }
        }
        if let Some(ref ver) = verifier {
            form.push_str("&code_verifier=");
            form.push_str(&percent_encode(ver));
        }

        let mut tr = PinnedSocialHttpTransport;
        let token_resp = match tr.execute(&SocialHttpRequest {
            method: "POST".into(),
            url: token_url,
            headers,
            body: Some(form),
            form_encoded: true, max_response_bytes: None,
        }) {
            Ok(r) if (200..300).contains(&r.status) => r,
            _ => {
                *state_bg.lock().expect("oauth2 lock") = GenericOAuth2State::Failed {
                    message: "Token exchange failed.".into(),
                };
                return;
            }
        };
        let tok_json = token_resp.json().unwrap_or(Value::Null);
        let Some(access_token) = tok_json
            .get("access_token")
            .and_then(Value::as_str)
            .map(str::to_string)
        else {
            *state_bg.lock().expect("oauth2 lock") = GenericOAuth2State::Failed {
                message: "Provider did not return an access token.".into(),
            };
            return;
        };
        let mut connect_params = json!({
            "access_token": access_token,
            "client_id": client_id,
        });
        if let Some(secret) = client_secret {
            connect_params["client_secret"] = Value::String(secret);
        }
        if let Some(inst) = instance_url {
            connect_params["instance_url"] = Value::String(inst);
        }
        if let Some(refresh) = tok_json.get("refresh_token").and_then(Value::as_str) {
            connect_params["refresh_token"] = Value::String(refresh.to_string());
        }
        if let Some(expires_in) = tok_json.get("expires_in").and_then(Value::as_u64) {
            connect_params["token_expires_at"] = Value::Number(now_secs.saturating_add(expires_in).into());
        }
        if use_sandbox {
            connect_params["use_sandbox"] = Value::Bool(true);
        }

        match connect_platform(
            &platform_bg,
            &connect_params,
            &root,
            keyring.as_ref(),
            &mut tr,
            now_secs,
        ) {
            Ok(account) => {
                *state_bg.lock().expect("oauth2 lock") = GenericOAuth2State::Connected { account };
            }
            Err(err) => {
                *state_bg.lock().expect("oauth2 lock") = GenericOAuth2State::Failed {
                    message: err.message,
                };
            }
        }
    });

    Ok((
        ActiveGenericOAuth2Flow {
            flow_id,
            platform: platform.to_string(),
            expires_at: now_secs + timeout.as_secs(),
            port,
            cancel,
            state,
        },
        auth_url,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keyring::{KeyringError, SecretString};
    use crate::social::http::{SocialHttpError, SocialHttpResponse};
    use std::collections::HashMap;

    struct InMemoryKeyring(Mutex<HashMap<String, String>>);
    impl InMemoryKeyring {
        fn new() -> Self {
            Self(Mutex::new(HashMap::new()))
        }
    }
    impl KeyringStore for InMemoryKeyring {
        fn set(&self, key_ref: &str, secret: &SecretString) -> Result<(), KeyringError> {
            self.0.lock().unwrap().insert(key_ref.to_string(), secret.expose().to_string());
            Ok(())
        }
        fn get(&self, key_ref: &str) -> Result<SecretString, KeyringError> {
            self.0
                .lock()
                .unwrap()
                .get(key_ref)
                .cloned()
                .map(SecretString::new)
                .ok_or(KeyringError::NotFound)
        }
        fn delete(&self, key_ref: &str) -> Result<(), KeyringError> {
            self.0.lock().unwrap().remove(key_ref);
            Ok(())
        }
    }

    struct MockHttp {
        status: u16,
        body: String,
        last_req: Option<SocialHttpRequest>,
    }

    impl SocialHttpTransport for MockHttp {
        fn execute(&mut self, req: &SocialHttpRequest) -> Result<SocialHttpResponse, SocialHttpError> {
            self.last_req = Some(req.clone());
            Ok(SocialHttpResponse {
                status: self.status,
                body: self.body.clone(),
            })
        }
    }

    #[test]
    fn pkce_encodings_match_rfc7636_and_hex_lower() {
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        assert_eq!(
            PkceEncoding::Base64Url.compute_challenge(verifier),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
        let hex = PkceEncoding::HexLower.compute_challenge(verifier);
        assert_eq!(hex.len(), 64);
        assert!(hex.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)));
    }

    #[test]
    fn token_auth_scheme_formats_bearer_and_oauth() {
        assert_eq!(TokenAuthScheme::Bearer.format_header("abc"), "Bearer abc");
        assert_eq!(TokenAuthScheme::OAuth.format_header("abc"), "OAuth abc");
    }

    #[test]
    fn build_authorize_url_supports_pkce_hex_client_key_and_comma_scopes() {
        let tiktok_cfg = OAuth2ProviderConfig {
            platform: "tiktok",
            authorize_url: "https://www.tiktok.com/v2/auth/authorize/",
            token_url: "https://open.tiktokapis.com/v2/oauth/token/",
            client_id_param: "client_key",
            pkce_encoding: Some(PkceEncoding::HexLower),
            requires_client_secret: true,
            scope_separator: ",",
            allowed_scopes: &["user.info.basic", "video.publish"],
            default_scopes: &["user.info.basic", "video.publish"],
            token_auth_scheme: TokenAuthScheme::Bearer,
            rotating_refresh_token: false,
            use_basic_auth_token_exchange: false,
            extra_authorize_param: None,
        };
        let url = build_authorize_url(
            &tiktok_cfg,
            "my_key",
            X_OAUTH2_REDIRECT_URI,
            "st123",
            Some("verifier_123456"),
            None,
        )
        .unwrap();
        assert!(url.contains("client_key=my_key"));
        assert!(url.contains("scope=user.info.basic%2Cvideo.publish"));
        assert!(url.contains("code_challenge_method=S256"));
    }

    #[test]
    fn refresh_oauth2_token_rotates_single_use_refresh_atomically() {
        let kr = InMemoryKeyring::new();
        kr.set("social:soundcloud:refresh", &SecretString::new("old_ref")).unwrap();
        kr.set("social:soundcloud:access", &SecretString::new("old_acc")).unwrap();

        let cfg = OAuth2ProviderConfig {
            platform: "soundcloud",
            authorize_url: "https://secure.soundcloud.com/authorize",
            token_url: "https://secure.soundcloud.com/oauth/token",
            client_id_param: "client_id",
            pkce_encoding: Some(PkceEncoding::Base64Url),
            requires_client_secret: false,
            scope_separator: " ",
            allowed_scopes: &["non-expiring"],
            default_scopes: &["non-expiring"],
            token_auth_scheme: TokenAuthScheme::OAuth,
            rotating_refresh_token: true,
            use_basic_auth_token_exchange: false,
            extra_authorize_param: None,
        };

        // Missing refresh_token in response MUST fail without clobbering old token.
        let mut bad_http = MockHttp {
            status: 200,
            body: r#"{"access_token":"new_acc","expires_in":3600}"#.into(),
            last_req: None,
        };
        let err = refresh_oauth2_token(&cfg, "sc_cid", 1000, &kr, &mut bad_http).unwrap_err();
        assert_eq!(err.kind, "invalid_response");
        assert_eq!(kr.get("social:soundcloud:refresh").unwrap().expose(), "old_ref");
        assert_eq!(kr.get("social:soundcloud:access").unwrap().expose(), "old_acc");

        // Valid rotating response updates both slots.
        let mut ok_http = MockHttp {
            status: 200,
            body: r#"{"access_token":"new_acc","refresh_token":"new_ref","expires_in":3600}"#.into(),
            last_req: None,
        };
        let res = refresh_oauth2_token(&cfg, "sc_cid", 1000, &kr, &mut ok_http).unwrap();
        assert_eq!(res.access_token, "new_acc");
        assert_eq!(res.refresh_token.as_deref(), Some("new_ref"));
        assert_eq!(res.expires_at, Some(4600));
        assert_eq!(kr.get("social:soundcloud:refresh").unwrap().expose(), "new_ref");
        assert_eq!(kr.get("social:soundcloud:access").unwrap().expose(), "new_acc");
    }

    #[test]
    fn static_configs_for_pr2c_platforms_match_specs() {
        let yt = static_oauth2_provider_config("youtube").unwrap();
        assert_eq!(yt.pkce_encoding, Some(PkceEncoding::Base64Url));
        assert_eq!(yt.token_auth_scheme, TokenAuthScheme::Bearer);
        assert_eq!(yt.client_id_param, "client_id");
        assert!(!yt.requires_client_secret);
        assert_eq!(yt.extra_authorize_param, Some(("access_type", "offline")));

        let tt = static_oauth2_provider_config("tiktok").unwrap();
        assert_eq!(tt.pkce_encoding, Some(PkceEncoding::HexLower));
        assert_eq!(tt.client_id_param, "client_key");
        assert!(tt.requires_client_secret);
        assert_eq!(tt.scope_separator, ",");

        let sc = static_oauth2_provider_config("soundcloud").unwrap();
        assert_eq!(sc.pkce_encoding, Some(PkceEncoding::Base64Url));
        assert_eq!(sc.token_auth_scheme, TokenAuthScheme::OAuth);
        assert!(sc.rotating_refresh_token);

        let sc_url = build_authorize_url(
            &sc,
            "sc_app",
            X_OAUTH2_REDIRECT_URI,
            "state_sc",
            Some("verifier_123456"),
            None,
        )
        .unwrap();
        assert!(validate_external_url(&sc_url).is_ok());

        let tt_url = build_authorize_url(
            &tt,
            "tt_key",
            X_OAUTH2_REDIRECT_URI,
            "state_tt",
            Some("verifier_123456"),
            None,
        )
        .unwrap();
        assert!(validate_external_url(&tt_url).is_ok());

        let yt_url = build_authorize_url(
            &yt,
            "yt_cid",
            X_OAUTH2_REDIRECT_URI,
            "state_yt",
            Some("verifier_123456"),
            None,
        )
        .unwrap();
        assert!(validate_external_url(&yt_url).is_ok());
    }

    #[test]
    fn refresh_oauth2_token_uses_basic_auth_for_pinterest() {
        let kr = InMemoryKeyring::new();
        kr.set("social:pinterest:refresh", &SecretString::new("pin_ref")).unwrap();
        kr.set("social:pinterest:client_secret", &SecretString::new("pin_sec")).unwrap();
        let cfg = static_oauth2_provider_config("pinterest").unwrap();
        let mut http = MockHttp {
            status: 200,
            body: r#"{"access_token":"pin_new_acc","expires_in":2592000}"#.into(),
            last_req: None,
        };
        let res = refresh_oauth2_token(&cfg, "pin_cid", 2000, &kr, &mut http).unwrap();
        assert_eq!(res.access_token, "pin_new_acc");
        let auth = http
            .last_req
            .as_ref()
            .unwrap()
            .headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("authorization"))
            .map(|(_, v)| v.as_str())
            .unwrap();
        assert!(auth.starts_with("Basic "));
        assert!(!auth.contains("pin_sec"));
    }
}
