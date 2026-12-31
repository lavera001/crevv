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
/// Official batch-2 PR-2a OAuth 2.0 authorization endpoints.
pub const LINKEDIN_OAUTH2_AUTHORIZE_URL: &str =
    "https://www.linkedin.com/oauth/native-pkce/authorization";
pub const PINTEREST_OAUTH2_AUTHORIZE_URL: &str = "https://www.pinterest.com/oauth/";
pub const DRIBBBLE_OAUTH2_AUTHORIZE_URL: &str = "https://dribbble.com/oauth/authorize";
pub const TWITCH_OAUTH2_AUTHORIZE_URL: &str = "https://id.twitch.tv/oauth2/authorize";
pub const REDDIT_OAUTH2_AUTHORIZE_URL: &str = "https://www.reddit.com/api/v1/authorize";
/// Official batch-2 PR-2c OAuth 2.0/2.1 authorization endpoints.
pub const YOUTUBE_OAUTH2_AUTHORIZE_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
pub const TIKTOK_OAUTH2_AUTHORIZE_URL: &str = "https://www.tiktok.com/v2/auth/authorize/";
pub const SOUNDCLOUD_OAUTH2_AUTHORIZE_URL: &str = "https://secure.soundcloud.com/authorize";
/// Official batch-3 PR-3a OAuth 2.0 authorization endpoints (manual HTTPS code exchange).
pub const WEIBO_OAUTH2_AUTHORIZE_URL: &str = "https://api.weibo.com/oauth2/authorize";
pub const KUAISHOU_OAUTH2_AUTHORIZE_URL: &str = "https://open.kuaishou.com/oauth2/authorize";
/// Official batch-3 PR-3b OAuth 2.0 authorization endpoints (manual HTTPS code exchange).
pub const BILIBILI_OAUTH2_AUTHORIZE_URL: &str =
    "https://account.bilibili.com/pc/account-pc/auth/oauth";
pub const DOUYIN_OAUTH2_AUTHORIZE_URL: &str = "https://open.douyin.com/platform/oauth/connect";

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
pub const LINKEDIN_APPS_URL: &str = "https://www.linkedin.com/developers/apps";
pub const PINTEREST_APPS_URL: &str = "https://developers.pinterest.com/apps/";
pub const DRIBBBLE_APPS_URL: &str = "https://dribbble.com/account/applications";
pub const TWITCH_APPS_URL: &str = "https://dev.twitch.tv/console/apps";
pub const REDDIT_APPS_URL: &str = "https://www.reddit.com/prefs/apps";
pub const REDDIT_BUILDER_POLICY_URL: &str =
    "https://support.reddithelp.com/hc/en-us/articles/42728983564564-Responsible-Builder-Policy";
pub const META_APPS_URL: &str = "https://developers.facebook.com/apps";
pub const YOUTUBE_CONSOLE_URL: &str = "https://console.cloud.google.com/apis/credentials";
pub const TIKTOK_DEVELOPERS_URL: &str = "https://developers.tiktok.com/";
pub const SOUNDCLOUD_APPS_URL: &str = "https://soundcloud.com/you/apps";
pub const SUBSTACK_PUBLISH_URL: &str = "https://substack.com/publish/post";
pub const SUBSTACK_NOTES_URL: &str = "https://substack.com/notes";
pub const WHATSAPP_BUSINESS_SYSTEM_USERS_URL: &str =
    "https://business.facebook.com/settings/system-users";
pub const VK_ACCESS_TOKEN_GUIDE_URL: &str =
    "https://dev.vk.com/en/api/access-token/getting-started";
pub const VK_ADMIN_GROUPS_URL: &str = "https://vk.com/groups?tab=admin";
pub const WECHATMP_PORTAL_URL: &str = "https://mp.weixin.qq.com/";
pub const WEIBO_OPEN_URL: &str = "https://open.weibo.com/";
pub const WEIBO_WEB_URL: &str = "https://weibo.com/";
pub const KUAISHOU_OPEN_URL: &str = "https://open.kuaishou.com/";
pub const KUAISHOU_CREATOR_URL: &str = "https://cp.kuaishou.com/article/publish/video";
pub const BILIBILI_OPEN_URL: &str = "https://open.bilibili.com/";
pub const BILIBILI_CREATOR_URL: &str = "https://member.bilibili.com/platform/upload/video/frame";
pub const DOUYIN_OPEN_URL: &str = "https://developer.open-douyin.com/";
pub const DOUYIN_CREATOR_URL: &str = "https://creator.douyin.com/creator-micro/content/upload";
pub const TOUTIAO_CREATOR_URL: &str = "https://mp.toutiao.com/profile_v4/graphic/publish";
pub const REDNOTE_CREATOR_URL: &str = "https://creator.xiaohongshu.com/publish/publish";
pub const WECHAT_CHANNELS_CREATOR_URL: &str =
    "https://channels.weixin.qq.com/platform/post/create";
pub const ZHIHU_EDITOR_URL: &str = "https://zhuanlan.zhihu.com/write";
pub const XIMALAYA_STUDIO_URL: &str = "https://studio.ximalaya.com/";
pub const SPOTIFY_CREATORS_SUBMIT_URL: &str = "https://podcasters.spotify.com/dash/submit";
pub const SPOTIFY_CREATORS_DASH_URL: &str = "https://creators.spotify.com/";
pub const APPLE_PODCASTS_CONNECT_URL: &str = "https://podcastsconnect.apple.com/";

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
    LINKEDIN_APPS_URL,
    PINTEREST_APPS_URL,
    DRIBBBLE_APPS_URL,
    TWITCH_APPS_URL,
    REDDIT_APPS_URL,
    REDDIT_BUILDER_POLICY_URL,
    META_APPS_URL,
    YOUTUBE_CONSOLE_URL,
    TIKTOK_DEVELOPERS_URL,
    SOUNDCLOUD_APPS_URL,
    SUBSTACK_PUBLISH_URL,
    SUBSTACK_NOTES_URL,
    WHATSAPP_BUSINESS_SYSTEM_USERS_URL,
    VK_ACCESS_TOKEN_GUIDE_URL,
    VK_ADMIN_GROUPS_URL,
    WECHATMP_PORTAL_URL,
    WEIBO_OPEN_URL,
    WEIBO_WEB_URL,
    KUAISHOU_OPEN_URL,
    KUAISHOU_CREATOR_URL,
    BILIBILI_OPEN_URL,
    BILIBILI_CREATOR_URL,
    DOUYIN_OPEN_URL,
    DOUYIN_CREATOR_URL,
    TOUTIAO_CREATOR_URL,
    REDNOTE_CREATOR_URL,
    WECHAT_CHANNELS_CREATOR_URL,
    ZHIHU_EDITOR_URL,
    XIMALAYA_STUDIO_URL,
    SPOTIFY_CREATORS_SUBMIT_URL,
    SPOTIFY_CREATORS_DASH_URL,
    APPLE_PODCASTS_CONNECT_URL,
];

/// Allowed OAuth 2.0 scopes for X (no media upload scope).
pub const ALLOWED_X_SCOPES: &[&str] = &["tweet.read", "tweet.write", "users.read", "offline.access"];
/// Allowed OAuth 2.0 scopes for Tumblr.
pub const ALLOWED_TUMBLR_SCOPES: &[&str] = &["basic", "write", "offline_access"];
/// Allowed OAuth 2.0 scopes for Mastodon.
pub const ALLOWED_MASTODON_SCOPES: &[&str] = &["read", "read:accounts", "write:statuses"];
/// Allowed OAuth 2.0 scopes for LinkedIn Native PKCE.
pub const ALLOWED_LINKEDIN_SCOPES: &[&str] = &[
    "openid",
    "profile",
    "w_member_social",
    "w_organization_social",
];
/// Allowed OAuth 2.0 scopes for Pinterest API v5.
pub const ALLOWED_PINTEREST_SCOPES: &[&str] = &[
    "boards:read",
    "boards:write",
    "pins:read",
    "pins:write",
    "boards:read_secret",
    "boards:write_secret",
    "pins:read_secret",
    "pins:write_secret",
    "user_accounts:read",
];
/// Allowed OAuth 2.0 scopes for Dribbble v2.
pub const ALLOWED_DRIBBBLE_SCOPES: &[&str] = &["public", "upload"];
/// Allowed OAuth 2.0 scopes for Twitch Helix.
pub const ALLOWED_TWITCH_SCOPES: &[&str] = &[
    "moderator:manage:announcements",
    "user:read:chat",
    "clips:edit",
];
/// Allowed OAuth 2.0 scopes for Reddit (legacy approved installed apps only).
pub const ALLOWED_REDDIT_SCOPES: &[&str] = &["submit", "identity", "read"];
/// Allowed OAuth 2.0 scopes for YouTube Data API v3.
pub const ALLOWED_YOUTUBE_SCOPES: &[&str] = &[
    "https://www.googleapis.com/auth/youtube.upload",
    "https://www.googleapis.com/auth/youtube.readonly",
];
/// Allowed OAuth 2.0 scopes for TikTok Login Kit Desktop / Content Posting API.
pub const ALLOWED_TIKTOK_SCOPES: &[&str] = &["user.info.basic", "video.publish", "video.upload"];
/// Allowed OAuth 2.1 scopes for SoundCloud (optional; empty scope is also accepted).
pub const ALLOWED_SOUNDCLOUD_SCOPES: &[&str] = &["non-expiring"];
/// Allowed OAuth 2.0 scopes for Weibo Open Platform (optional; default empty covers share.json).
pub const ALLOWED_WEIBO_SCOPES: &[&str] = &["statuses_to_me_read", "email", "all"];
/// Allowed OAuth 2.0 scopes for Kuaishou Open Platform.
pub const ALLOWED_KUAISHOU_SCOPES: &[&str] = &["user_info", "user_video_publish", "user_video_info"];
/// Allowed OAuth 2.0 scopes for Bilibili Enterprise Open Platform (arcopen).
pub const ALLOWED_BILIBILI_SCOPES: &[&str] = &["USER_INFO", "ARC_BASE", "ARC_DATA"];
/// Allowed OAuth 2.0 scopes for Douyin Institutional Open Platform.
pub const ALLOWED_DOUYIN_SCOPES: &[&str] = &[
    "user_info",
    "video.create.bind",
    "video.create",
    "video.data.bind",
];

/// Required base query keys for OAuth 2.0 authorize URLs.
const REQUIRED_OAUTH2_BASE_KEYS: &[&str] = &[
    "response_type",
    "redirect_uri",
    "scope",
    "state",
];
/// Optional PKCE keys for OAuth 2.0 authorize URLs.
const PKCE_OAUTH2_KEYS: &[&str] = &["code_challenge", "code_challenge_method"];

struct OAuth2AuthorizeRule {
    allowed_scopes: &'static [&'static str],
    require_pkce: bool,
    client_id_param: &'static str,
    scope_separator: char,
    allow_optional_duration: bool,
    allow_optional_access_type: bool,
    allow_optional_scope: bool,
    allow_public_https_redirect: bool,
}

impl OAuth2AuthorizeRule {
    const fn pkce(allowed_scopes: &'static [&'static str]) -> Self {
        Self {
            allowed_scopes,
            require_pkce: true,
            client_id_param: "client_id",
            scope_separator: ' ',
            allow_optional_duration: false,
            allow_optional_access_type: false,
            allow_optional_scope: false,
            allow_public_https_redirect: false,
        }
    }

    const fn confidential(allowed_scopes: &'static [&'static str]) -> Self {
        Self {
            allowed_scopes,
            require_pkce: false,
            client_id_param: "client_id",
            scope_separator: ' ',
            allow_optional_duration: false,
            allow_optional_access_type: false,
            allow_optional_scope: false,
            allow_public_https_redirect: false,
        }
    }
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
        validate_oauth2_query(query_part, OAuth2AuthorizeRule::pkce(ALLOWED_X_SCOPES))?;
        return Ok(raw.to_string());
    }
    if raw_host.eq_ignore_ascii_case("www.tumblr.com") && raw_path == "oauth2/authorize" {
        if raw_fragment.is_some() {
            return Err(ExternalUrlRejected);
        }
        validate_oauth2_query(query_part, OAuth2AuthorizeRule::pkce(ALLOWED_TUMBLR_SCOPES))?;
        return Ok(raw.to_string());
    }
    if raw_host.eq_ignore_ascii_case("www.linkedin.com")
        && raw_path == "oauth/native-pkce/authorization"
    {
        if raw_fragment.is_some() {
            return Err(ExternalUrlRejected);
        }
        validate_oauth2_query(query_part, OAuth2AuthorizeRule::pkce(ALLOWED_LINKEDIN_SCOPES))?;
        return Ok(raw.to_string());
    }
    if raw_host.eq_ignore_ascii_case("www.pinterest.com") && raw_path == "oauth/" {
        if raw_fragment.is_some() {
            return Err(ExternalUrlRejected);
        }
        validate_oauth2_query(
            query_part,
            OAuth2AuthorizeRule::confidential(ALLOWED_PINTEREST_SCOPES),
        )?;
        return Ok(raw.to_string());
    }
    if raw_host.eq_ignore_ascii_case("dribbble.com") && raw_path == "oauth/authorize" {
        if raw_fragment.is_some() {
            return Err(ExternalUrlRejected);
        }
        validate_oauth2_query(
            query_part,
            OAuth2AuthorizeRule::confidential(ALLOWED_DRIBBBLE_SCOPES),
        )?;
        return Ok(raw.to_string());
    }
    if raw_host.eq_ignore_ascii_case("id.twitch.tv") && raw_path == "oauth2/authorize" {
        if raw_fragment.is_some() {
            return Err(ExternalUrlRejected);
        }
        validate_oauth2_query(query_part, OAuth2AuthorizeRule::pkce(ALLOWED_TWITCH_SCOPES))?;
        return Ok(raw.to_string());
    }
    if raw_host.eq_ignore_ascii_case("www.reddit.com") && raw_path == "api/v1/authorize" {
        if raw_fragment.is_some() {
            return Err(ExternalUrlRejected);
        }
        validate_oauth2_query(
            query_part,
            OAuth2AuthorizeRule {
                allowed_scopes: ALLOWED_REDDIT_SCOPES,
                require_pkce: true,
                client_id_param: "client_id",
                scope_separator: ' ',
                allow_optional_duration: true,
                allow_optional_access_type: false,
                allow_optional_scope: false,
                allow_public_https_redirect: false,
            },
        )?;
        return Ok(raw.to_string());
    }
    if raw_host.eq_ignore_ascii_case("accounts.google.com") && raw_path == "o/oauth2/v2/auth" {
        if raw_fragment.is_some() {
            return Err(ExternalUrlRejected);
        }
        validate_oauth2_query(
            query_part,
            OAuth2AuthorizeRule {
                allowed_scopes: ALLOWED_YOUTUBE_SCOPES,
                require_pkce: true,
                client_id_param: "client_id",
                scope_separator: ' ',
                allow_optional_duration: false,
                allow_optional_access_type: true,
                allow_optional_scope: false,
                allow_public_https_redirect: false,
            },
        )?;
        return Ok(raw.to_string());
    }
    if raw_host.eq_ignore_ascii_case("www.tiktok.com") && raw_path == "v2/auth/authorize/" {
        if raw_fragment.is_some() {
            return Err(ExternalUrlRejected);
        }
        validate_oauth2_query(
            query_part,
            OAuth2AuthorizeRule {
                allowed_scopes: ALLOWED_TIKTOK_SCOPES,
                require_pkce: true,
                client_id_param: "client_key",
                scope_separator: ',',
                allow_optional_duration: false,
                allow_optional_access_type: false,
                allow_optional_scope: false,
                allow_public_https_redirect: false,
            },
        )?;
        return Ok(raw.to_string());
    }
    if raw_host.eq_ignore_ascii_case("secure.soundcloud.com") && raw_path == "authorize" {
        if raw_fragment.is_some() {
            return Err(ExternalUrlRejected);
        }
        validate_oauth2_query(
            query_part,
            OAuth2AuthorizeRule {
                allowed_scopes: ALLOWED_SOUNDCLOUD_SCOPES,
                require_pkce: true,
                client_id_param: "client_id",
                scope_separator: ' ',
                allow_optional_duration: false,
                allow_optional_access_type: false,
                allow_optional_scope: true,
                allow_public_https_redirect: false,
            },
        )?;
        return Ok(raw.to_string());
    }
    if raw_host.eq_ignore_ascii_case("api.weibo.com") && raw_path == "oauth2/authorize" {
        if raw_fragment.is_some() {
            return Err(ExternalUrlRejected);
        }
        validate_oauth2_query(
            query_part,
            OAuth2AuthorizeRule {
                allowed_scopes: ALLOWED_WEIBO_SCOPES,
                require_pkce: false,
                client_id_param: "client_id",
                scope_separator: ',',
                allow_optional_duration: false,
                allow_optional_access_type: false,
                allow_optional_scope: true,
                allow_public_https_redirect: true,
            },
        )?;
        return Ok(raw.to_string());
    }
    if raw_host.eq_ignore_ascii_case("open.kuaishou.com") && raw_path == "oauth2/authorize" {
        if raw_fragment.is_some() {
            return Err(ExternalUrlRejected);
        }
        validate_oauth2_query(
            query_part,
            OAuth2AuthorizeRule {
                allowed_scopes: ALLOWED_KUAISHOU_SCOPES,
                require_pkce: false,
                client_id_param: "app_id",
                scope_separator: ',',
                allow_optional_duration: false,
                allow_optional_access_type: false,
                allow_optional_scope: false,
                allow_public_https_redirect: true,
            },
        )?;
        return Ok(raw.to_string());
    }
    if raw_host.eq_ignore_ascii_case("account.bilibili.com")
        && raw_path == "pc/account-pc/auth/oauth"
    {
        if raw_fragment.is_some() {
            return Err(ExternalUrlRejected);
        }
        validate_oauth2_query(
            query_part,
            OAuth2AuthorizeRule {
                allowed_scopes: ALLOWED_BILIBILI_SCOPES,
                require_pkce: false,
                client_id_param: "client_id",
                scope_separator: ',',
                allow_optional_duration: false,
                allow_optional_access_type: false,
                allow_optional_scope: true,
                allow_public_https_redirect: true,
            },
        )?;
        return Ok(raw.to_string());
    }
    if raw_host.eq_ignore_ascii_case("open.douyin.com") && raw_path == "platform/oauth/connect" {
        if raw_fragment.is_some() {
            return Err(ExternalUrlRejected);
        }
        validate_oauth2_query(
            query_part,
            OAuth2AuthorizeRule {
                allowed_scopes: ALLOWED_DOUYIN_SCOPES,
                require_pkce: false,
                client_id_param: "client_key",
                scope_separator: ',',
                allow_optional_duration: false,
                allow_optional_access_type: false,
                allow_optional_scope: false,
                allow_public_https_redirect: true,
            },
        )?;
        return Ok(raw.to_string());
    }
    if raw_path == "oauth/authorize" {
        if raw_fragment.is_some() {
            return Err(ExternalUrlRejected);
        }
        validate_oauth2_query(query_part, OAuth2AuthorizeRule::pkce(ALLOWED_MASTODON_SCOPES))?;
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
    // Substack publication editor (host-suffix-scoped, single-label subdomain only):
    // https://{subdomain}.substack.com/publish/post
    if raw_path == "publish/post" && raw_fragment.is_none() {
        let lower_host = raw_host.to_ascii_lowercase();
        if let Some(sub) = lower_host.strip_suffix(".substack.com") {
            if is_valid_substack_subdomain(sub) {
                return Ok(raw.to_string());
            }
        }
        return Err(ExternalUrlRejected);
    }

    Err(ExternalUrlRejected)
}

/// Validates a single-label Substack publication subdomain.
/// Matches `^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`.
pub fn is_valid_substack_subdomain(raw: &str) -> bool {
    if raw.is_empty() || raw.len() > 63 {
        return false;
    }
    let bytes = raw.as_bytes();
    let is_alnum = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    if !is_alnum(bytes[0]) || !is_alnum(bytes[bytes.len() - 1]) {
        return false;
    }
    bytes.iter().all(|&b| is_alnum(b) || b == b'-')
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
        let is_base = REQUIRED_OAUTH2_BASE_KEYS.contains(&key.as_str());
        let is_client_id = key == rule.client_id_param;
        let is_pkce = PKCE_OAUTH2_KEYS.contains(&key.as_str());
        let is_duration = rule.allow_optional_duration && key == "duration";
        let is_access_type = rule.allow_optional_access_type && key == "access_type";
        if !is_base && !is_client_id && !is_pkce && !is_duration && !is_access_type {
            return Err(ExternalUrlRejected);
        }
        if !rule.require_pkce && is_pkce {
            // Allow PKCE keys only if both are provided consistently; reject partial.
        }
        if seen.insert(key, val).is_some() {
            return Err(ExternalUrlRejected);
        }
    }

    for required in REQUIRED_OAUTH2_BASE_KEYS {
        if *required == "scope" && rule.allow_optional_scope {
            continue;
        }
        if !seen.contains_key(*required) {
            return Err(ExternalUrlRejected);
        }
    }
    if !seen.contains_key(rule.client_id_param) {
        return Err(ExternalUrlRejected);
    }
    if rule.allow_optional_duration {
        if let Some(dur) = seen.get("duration") {
            if dur != "permanent" && dur != "temporary" {
                return Err(ExternalUrlRejected);
            }
        }
    }
    if rule.allow_optional_access_type {
        if let Some(at) = seen.get("access_type") {
            if at != "offline" && at != "online" {
                return Err(ExternalUrlRejected);
            }
        }
    }
    if seen.get("response_type").map(String::as_str) != Some("code") {
        return Err(ExternalUrlRejected);
    }
    let has_challenge = seen.contains_key("code_challenge");
    let has_method = seen.contains_key("code_challenge_method");
    if rule.require_pkce {
        if !has_challenge || !has_method {
            return Err(ExternalUrlRejected);
        }
        if seen.get("code_challenge_method").map(String::as_str) != Some("S256") {
            return Err(ExternalUrlRejected);
        }
    } else if has_challenge != has_method {
        return Err(ExternalUrlRejected);
    } else if has_method && seen.get("code_challenge_method").map(String::as_str) != Some("S256") {
        return Err(ExternalUrlRejected);
    }

    let redirect_uri = seen.get("redirect_uri").ok_or(ExternalUrlRejected)?;
    if redirect_uri.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(ExternalUrlRejected);
    }
    if rule.allow_public_https_redirect {
        let (parsed_redirect, _ip) =
            crevv_adapters::validate_public_url_443(redirect_uri, "https")
                .map_err(|_| ExternalUrlRejected)?;
        if parsed_redirect.fragment().is_some()
            || !parsed_redirect.username().is_empty()
            || parsed_redirect.password().is_some()
        {
            return Err(ExternalUrlRejected);
        }
        if let Some(host) = parsed_redirect.host_str() {
            if !is_valid_public_host(&parsed_redirect, host) {
                return Err(ExternalUrlRejected);
            }
        } else {
            return Err(ExternalUrlRejected);
        }
    } else {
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
    }

    if let Some(scope) = seen.get("scope") {
        let scope_tokens: Vec<&str> = scope
            .split(rule.scope_separator)
            .filter(|s| !s.is_empty())
            .collect();
        if scope_tokens.is_empty() {
            return Err(ExternalUrlRejected);
        }
        for token in &scope_tokens {
            if !rule.allowed_scopes.contains(token) {
                return Err(ExternalUrlRejected);
            }
        }
    } else if !rule.allow_optional_scope {
        return Err(ExternalUrlRejected);
    }

    let client_id = seen.get(rule.client_id_param).ok_or(ExternalUrlRejected)?;
    if client_id.trim().is_empty() {
        return Err(ExternalUrlRejected);
    }

    let state = seen.get("state").ok_or(ExternalUrlRejected)?;
    if state.trim().is_empty() {
        return Err(ExternalUrlRejected);
    }

    if let Some(code_challenge) = seen.get("code_challenge") {
        if code_challenge.is_empty()
            || !code_challenge
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            return Err(ExternalUrlRejected);
        }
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

    #[test]
    fn allows_and_rejects_batch2_pr2a_oauth2_authorize_urls() {
        let linkedin_ok = valid_authorize_url(
            LINKEDIN_OAUTH2_AUTHORIZE_URL,
            "openid%20profile%20w_member_social",
        );
        assert!(validate_external_url(&linkedin_ok).is_ok());

        let pinterest_ok = format!(
            "{PINTEREST_OAUTH2_AUTHORIZE_URL}?response_type=code&client_id=pin_app&redirect_uri=http%3A%2F%2F127.0.0.1%3A53682%2Fcallback&scope=boards%3Aread%20pins%3Awrite&state=st1"
        );
        assert!(validate_external_url(&pinterest_ok).is_ok());

        let dribbble_ok = format!(
            "{DRIBBBLE_OAUTH2_AUTHORIZE_URL}?response_type=code&client_id=drb_app&redirect_uri=http%3A%2F%2F127.0.0.1%3A53682%2Fcallback&scope=public%20upload&state=st2"
        );
        assert!(validate_external_url(&dribbble_ok).is_ok());

        let twitch_ok = valid_authorize_url(
            TWITCH_OAUTH2_AUTHORIZE_URL,
            "moderator%3Amanage%3Aannouncements%20clips%3Aedit",
        );
        assert!(validate_external_url(&twitch_ok).is_ok());

        let reddit_ok = format!(
            "{}&duration=permanent",
            valid_authorize_url(REDDIT_OAUTH2_AUTHORIZE_URL, "submit%20identity%20read")
        );
        assert!(validate_external_url(&reddit_ok).is_ok());

        let bad = [
            valid_authorize_url(LINKEDIN_OAUTH2_AUTHORIZE_URL, "r_liteprofile%20w_member_social"),
            linkedin_ok.replace("https://www.linkedin.com/", "https://linkedin.evil.com/"),
            linkedin_ok.replace("/native-pkce/authorization", "/native-pkce/../authorization"),
            format!("{linkedin_ok}#frag"),
            pinterest_ok.replace("pins%3Awrite", "admin%3Aall"),
            pinterest_ok.replace("https://", "http://"),
            format!("{dribbble_ok}&code_challenge=abc"),
            dribbble_ok.replace("upload", "delete"),
            valid_authorize_url(TWITCH_OAUTH2_AUTHORIZE_URL, "user%3Aedit%3Abroadcast"),
            format!("{reddit_ok}").replace("duration=permanent", "duration=forever"),
            valid_authorize_url(REDDIT_OAUTH2_AUTHORIZE_URL, "submit%20modconfig"),
            dribbble_ok.replace("127.0.0.1%3A53682", "127.0.0.1%3A8080"),
        ];
        for url in &bad {
            assert_eq!(
                validate_external_url(url),
                Err(ExternalUrlRejected),
                "should reject PR-2a url {url}"
            );
        }
    }

    #[test]
    fn allows_and_rejects_meta_apps_url() {
        assert_eq!(validate_external_url(META_APPS_URL).unwrap(), META_APPS_URL);
        let bad = [
            "http://developers.facebook.com/apps",
            "https://developers.facebook.com.evil.com/apps",
            "https://developers.facebook.com:8443/apps",
            "https://developers.facebook.com/apps/",
            "https://developers.facebook.com/apps?app_id=123",
            "https://developers.facebook.com/apps#settings",
            "https://user:pass@developers.facebook.com/apps",
            "https://developers.facebook.com/docs/../apps",
        ];
        for url in bad {
            assert_eq!(
                validate_external_url(url),
                Err(ExternalUrlRejected),
                "should reject Meta url {url}"
            );
        }
    }

    #[test]
    fn allows_and_rejects_batch2_pr2c_urls() {
        for static_url in [
            YOUTUBE_CONSOLE_URL,
            TIKTOK_DEVELOPERS_URL,
            SOUNDCLOUD_APPS_URL,
        ] {
            assert_eq!(validate_external_url(static_url).unwrap(), static_url);
        }

        let youtube_ok = format!(
            "{}&access_type=offline",
            valid_authorize_url(
                YOUTUBE_OAUTH2_AUTHORIZE_URL,
                "https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fyoutube.upload%20https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fyoutube.readonly",
            )
        );
        assert!(validate_external_url(&youtube_ok).is_ok());

        let tiktok_ok = format!(
            "{TIKTOK_OAUTH2_AUTHORIZE_URL}?response_type=code&client_key=tt_key&redirect_uri=http%3A%2F%2F127.0.0.1%3A53682%2Fcallback&scope=user.info.basic%2Cvideo.publish&state=st_tt&code_challenge=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef&code_challenge_method=S256"
        );
        assert!(validate_external_url(&tiktok_ok).is_ok());

        let soundcloud_no_scope = format!(
            "{SOUNDCLOUD_OAUTH2_AUTHORIZE_URL}?response_type=code&client_id=sc_id&redirect_uri=http%3A%2F%2F127.0.0.1%3A53682%2Fcallback&state=st_sc&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256"
        );
        assert!(validate_external_url(&soundcloud_no_scope).is_ok());

        let soundcloud_with_scope = format!("{soundcloud_no_scope}&scope=non-expiring");
        assert!(validate_external_url(&soundcloud_with_scope).is_ok());

        let bad = [
            // Phishing domains
            youtube_ok.replace("https://accounts.google.com/", "https://accounts.google.evil.com/"),
            tiktok_ok.replace("https://www.tiktok.com/", "https://tiktok.evil.com/"),
            soundcloud_no_scope.replace("https://secure.soundcloud.com/", "https://evil.soundcloud.com/"),
            // Non-HTTPS
            youtube_ok.replace("https://", "http://"),
            tiktok_ok.replace("https://", "http://"),
            soundcloud_no_scope.replace("https://", "http://"),
            // Disallowed scopes
            valid_authorize_url(YOUTUBE_OAUTH2_AUTHORIZE_URL, "https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fdrive"),
            tiktok_ok.replace("video.publish", "video.delete"),
            format!("{soundcloud_no_scope}&scope=admin"),
            // Wrong client param on TikTok (client_id instead of client_key)
            tiktok_ok.replace("client_key=tt_key", "client_id=tt_key"),
            // Invalid redirect URI
            tiktok_ok.replace("127.0.0.1%3A53682", "127.0.0.1%3A9999"),
            // Bad access_type on YouTube
            youtube_ok.replace("access_type=offline", "access_type=forever"),
            // Missing PKCE on TikTok / SoundCloud
            soundcloud_no_scope.replace("&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256", ""),
            // Static URL with query / fragment / wrong scheme
            "http://console.cloud.google.com/apis/credentials".to_string(),
            "https://developers.tiktok.com/?evil=1".to_string(),
            "https://soundcloud.com/you/apps#frag".to_string(),
        ];
        for url in &bad {
            assert_eq!(
                validate_external_url(url),
                Err(ExternalUrlRejected),
                "should reject PR-2c url {url}"
            );
        }
    }

    #[test]
    fn allows_and_rejects_batch4_pr4a_urls() {
        for static_url in [
            SUBSTACK_PUBLISH_URL,
            SUBSTACK_NOTES_URL,
            WHATSAPP_BUSINESS_SYSTEM_USERS_URL,
            VK_ACCESS_TOKEN_GUIDE_URL,
            VK_ADMIN_GROUPS_URL,
            META_APPS_URL,
        ] {
            assert_eq!(validate_external_url(static_url).unwrap(), static_url);
        }

        // Valid single-label Substack publication editor URLs.
        for ok in [
            "https://mynewsletter.substack.com/publish/post",
            "https://a.substack.com/publish/post",
            "https://tech-notes-2026.substack.com/publish/post",
            "https://mynewsletter.substack.com:443/publish/post",
        ] {
            assert_eq!(validate_external_url(ok).unwrap(), ok, "should allow {ok}");
        }

        // Reject spoofed, multi-label, non-HTTPS, query, userinfo, port, and arbitrary host /publish/post URLs.
        for bad in [
            "http://mynewsletter.substack.com/publish/post",
            "https://substack.com.evil.com/publish/post",
            "https://a.b.substack.com/publish/post",
            "https://example.com/publish/post",
            "https://-bad.substack.com/publish/post",
            "https://bad-.substack.com/publish/post",
            "https://mynewsletter.substack.com/publish/post?x=1",
            "https://mynewsletter.substack.com/publish/post#frag",
            "https://mynewsletter.substack.com:8443/publish/post",
            "https://user:pass@mynewsletter.substack.com/publish/post",
            "https://127.0.0.1/publish/post",
            "https://sub.substack.com/other",
            "https://substack.com/publish/post?draft=1",
            "http://vk.com/groups?tab=admin",
            "https://business.facebook.com/settings/system-users?x=1",
        ] {
            assert_eq!(
                validate_external_url(bad),
                Err(ExternalUrlRejected),
                "should reject PR-4a url {bad}"
            );
        }
    }

    #[test]
    fn allows_and_rejects_batch3_pr3a_urls_and_https_oauth2_redirects() {
        // Static allowlisted URLs
        for url in [
            WECHATMP_PORTAL_URL,
            WEIBO_OPEN_URL,
            WEIBO_WEB_URL,
            KUAISHOU_OPEN_URL,
            KUAISHOU_CREATOR_URL,
        ] {
            assert_eq!(validate_external_url(url).unwrap(), url, "failed for {url}");
        }

        // Weibo confidential non-PKCE with public HTTPS redirect & optional scope
        let weibo_ok = format!(
            "{WEIBO_OAUTH2_AUTHORIZE_URL}?response_type=code&client_id=123456&redirect_uri=https%3A%2F%2Fexample.com%2Fcallback&state=st_wb"
        );
        assert!(validate_external_url(&weibo_ok).is_ok());
        let weibo_scoped = format!("{weibo_ok}&scope=email");
        assert!(validate_external_url(&weibo_scoped).is_ok());

        // Kuaishou confidential non-PKCE with app_id and public HTTPS redirect
        let ks_ok = format!(
            "{KUAISHOU_OAUTH2_AUTHORIZE_URL}?response_type=code&app_id=ks_app&redirect_uri=https%3A%2F%2Fexample.com%2Fks-cb&scope=user_info%2Cuser_video_publish&state=st_ks"
        );
        assert!(validate_external_url(&ks_ok).is_ok());

        let bad = [
            // Non-HTTPS / private / loopback redirect rejected for Weibo & Kuaishou
            weibo_ok.replace("https%3A%2F%2Fexample.com%2Fcallback", "http%3A%2F%2F127.0.0.1%3A53682%2Fcallback"),
            weibo_ok.replace("example.com", "127.0.0.1"),
            weibo_ok.replace("example.com", "localhost"),
            weibo_ok.replace("example.com", "192.168.1.1"),
            ks_ok.replace("example.com", "10.0.0.5"),
            // Wrong client id parameter on Kuaishou
            ks_ok.replace("app_id=ks_app", "client_id=ks_app"),
            // Disallowed scopes
            format!("{weibo_ok}&scope=admin"),
            ks_ok.replace("user_video_publish", "admin_all"),
            // Fragment disallowed
            format!("{weibo_ok}#frag"),
            // Loopback platforms still reject public HTTPS redirects
            format!(
                "{PINTEREST_OAUTH2_AUTHORIZE_URL}?response_type=code&client_id=pin&redirect_uri=https%3A%2F%2Fexample.com%2Fcb&scope=pins%3Awrite&state=s1"
            ),
        ];
        for url in &bad {
            assert_eq!(
                validate_external_url(url),
                Err(ExternalUrlRejected),
                "should reject PR-3a url {url}"
            );
        }
    }

    #[test]
    fn allows_and_rejects_batch3_pr3b_urls_and_https_oauth2_redirects() {
        for url in [
            BILIBILI_OPEN_URL,
            BILIBILI_CREATOR_URL,
            DOUYIN_OPEN_URL,
            DOUYIN_CREATOR_URL,
            TOUTIAO_CREATOR_URL,
    REDNOTE_CREATOR_URL,
    WECHAT_CHANNELS_CREATOR_URL,
    ZHIHU_EDITOR_URL,
    XIMALAYA_STUDIO_URL,
        ] {
            assert_eq!(validate_external_url(url).unwrap(), url, "failed for {url}");
        }

        let bili_ok = format!(
            "{BILIBILI_OAUTH2_AUTHORIZE_URL}?response_type=code&client_id=bili_app&redirect_uri=https%3A%2F%2Fexample.com%2Fbili-cb&scope=USER_INFO%2CARC_BASE&state=st_bili"
        );
        assert!(validate_external_url(&bili_ok).is_ok());

        let douyin_ok = format!(
            "{DOUYIN_OAUTH2_AUTHORIZE_URL}?response_type=code&client_key=dy_key&redirect_uri=https%3A%2F%2Fexample.com%2Fdy-cb&scope=user_info%2Cvideo.create.bind&state=st_dy"
        );
        assert!(validate_external_url(&douyin_ok).is_ok());

        let bad = [
            bili_ok.replace("https%3A%2F%2Fexample.com%2Fbili-cb", "http%3A%2F%2F127.0.0.1%3A53682%2Fcallback"),
            bili_ok.replace("example.com", "127.0.0.1"),
            douyin_ok.replace("client_key=dy_key", "client_id=dy_key"),
            douyin_ok.replace("example.com", "192.168.1.1"),
            douyin_ok.replace("video.create.bind", "admin_all"),
            format!("{bili_ok}#frag"),
        ];
        for url in &bad {
            assert_eq!(
                validate_external_url(url),
                Err(ExternalUrlRejected),
                "should reject PR-3b url {url}"
            );
        }
    }

    #[test]
    fn allows_and_rejects_batch3_pr3c_urls() {
        for url in [
            REDNOTE_CREATOR_URL,
            WECHAT_CHANNELS_CREATOR_URL,
            ZHIHU_EDITOR_URL,
            XIMALAYA_STUDIO_URL,
        ] {
            assert_eq!(validate_external_url(url).unwrap(), url, "failed for {url}");
        }

        for bad in [
            "http://creator.xiaohongshu.com/publish/publish",
            "https://creator.xiaohongshu.com/publish/publish?foo=bar",
            "https://creator.xiaohongshu.com.evil.example/publish/publish",
            "https://user:pass@creator.xiaohongshu.com/publish/publish",
            "https://creator.xiaohongshu.com:8443/publish/publish",
            "http://channels.weixin.qq.com/platform/post/create",
            "https://channels.weixin.qq.com/platform/post/create#frag",
            "https://channels.weixin.qq.com.evil.example/platform/post/create",
            "https://user@channels.weixin.qq.com/platform/post/create",
            "http://zhuanlan.zhihu.com/write",
            "https://zhuanlan.zhihu.com/write?draft=1",
            "https://zhuanlan.zhihu.com:8080/write",
            "https://zhihu.com.evil.example/write",
            "http://studio.ximalaya.com/",
            "https://studio.ximalaya.com/?a=1",
            "https://studio.ximalaya.com/#tab",
            "https://user:pass@studio.ximalaya.com/",
            "https://127.0.0.1/",
        ] {
            assert_eq!(
                validate_external_url(bad),
                Err(ExternalUrlRejected),
                "should reject PR-3c url {bad}"
            );
        }
    }

    #[test]
    fn allows_and_rejects_batch4_pr4b_podcast_urls() {
        for url in [
            SPOTIFY_CREATORS_SUBMIT_URL,
            SPOTIFY_CREATORS_DASH_URL,
            APPLE_PODCASTS_CONNECT_URL,
        ] {
            assert_eq!(validate_external_url(url).unwrap(), url, "failed for {url}");
        }

        for bad in [
            "http://podcasters.spotify.com/dash/submit",
            "https://podcasters.spotify.com/dash/submit?foo=bar",
            "https://podcasters.spotify.com.evil.example/dash/submit",
            "http://creators.spotify.com/",
            "https://creators.spotify.com/other",
            "http://podcastsconnect.apple.com/",
            "https://podcastsconnect.apple.com/?x=1",
            "https://podcastsconnect.apple.com/#frag",
            "https://127.0.0.1/dash/submit",
            "https://user:pass@podcastsconnect.apple.com/",
        ] {
            assert_eq!(
                validate_external_url(bad),
                Err(ExternalUrlRejected),
                "should reject PR-4b url {bad}"
            );
        }
    }
}
