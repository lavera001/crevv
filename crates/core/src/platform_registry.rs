//! Single declarative platform registry for all live-connectable social platforms.
//!
//! Core owns capabilities, auth methods, official URLs, AI-disclosure rules,
//! strategy cards, and honest metrics capabilities. The desktop frontend renders
//! from `social.platforms` without maintaining a duplicate rule table in TypeScript.

use serde::{Deserialize, Serialize};

use crate::external_url::{
    APPLE_PODCASTS_CONNECT_URL, BILIBILI_CREATOR_URL, BILIBILI_OPEN_URL,
    BLUESKY_APP_PASSWORDS_URL, DEVTO_API_KEYS_URL, DISCORD_DEV_PORTAL_URL,
    DISCORD_WEBHOOK_GUIDE_URL, DOUYIN_CREATOR_URL, DOUYIN_OPEN_URL, DRIBBBLE_APPS_URL,
    FARCASTER_NEYNAR_URL, HASHNODE_TOKENS_URL, KUAISHOU_CREATOR_URL, KUAISHOU_OPEN_URL,
    LINKEDIN_APPS_URL, MEDIUM_IMPORT_URL, META_APPS_URL, NOSTR_GUIDE_URL, PINTEREST_APPS_URL,
    REDDIT_APPS_URL, REDDIT_BUILDER_POLICY_URL, REDNOTE_CREATOR_URL, SLACK_APPS_URL,
    SOUNDCLOUD_APPS_URL, SPOTIFY_CREATORS_SUBMIT_URL, SUBSTACK_PUBLISH_URL, TELEGRAM_BOTFATHER_URL,
    TIKTOK_DEVELOPERS_URL, TOUTIAO_CREATOR_URL, TUMBLR_APPS_URL, TWITCH_APPS_URL,
    VK_ACCESS_TOKEN_GUIDE_URL,
    VK_ADMIN_GROUPS_URL, WECHAT_CHANNELS_CREATOR_URL, WECHATMP_PORTAL_URL, WEIBO_OPEN_URL,
    WEIBO_WEB_URL, WHATSAPP_BUSINESS_SYSTEM_USERS_URL, X_DEVELOPER_CONSOLE_URL,
    XIMALAYA_STUDIO_URL, YOUTUBE_CONSOLE_URL, ZHIHU_EDITOR_URL,
};

/// Ordered list of all 41 platforms supported by the registry.
pub const ALL_PLATFORM_IDS: &[&str] = &[
    "bluesky",
    "x",
    "mastodon",
    "nostr",
    "lemmy",
    "farcaster",
    "wordpress",
    "ghost",
    "devto",
    "hashnode",
    "medium",
    "tumblr",
    "telegram",
    "discord",
    "slack",
    "linkedin",
    "pinterest",
    "dribbble",
    "twitch",
    "reddit",
    "threads",
    "instagram",
    "facebook",
    "youtube",
    "tiktok",
    "soundcloud",
    "wechatmp",
    "weibo",
    "kuaishou",
    "bilibili",
    "douyin",
    "toutiao",
    "rednote",
    "wechat",
    "zhihu",
    "ximalaya",
    "substack",
    "whatsapp_business",
    "vk",
    "spotify",
    "apple_podcasts",
];

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LengthUnit {
    Graphemes,
    Bytes,
    #[default]
    Chars,
    Weighted,
    Utf16Units,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ContentFormat {
    #[default]
    Plain,
    Markdown,
    Html,
    Mrkdwn,
    Npf,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UrlKind {
    Static,
    InstanceTemplate,
    Oauth2Dynamic,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MetricsMode {
    ApiAvailable,
    Partial,
    None,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AiMediaKind {
    #[default]
    None,
    TextOnly,
    RealisticImage,
    RealisticVideo,
    RealisticAudio,
}

impl AiMediaKind {
    pub fn parse(raw: Option<&str>) -> Option<Self> {
        match raw.map(str::trim).unwrap_or("none") {
            "" | "none" => Some(Self::None),
            "text_only" => Some(Self::TextOnly),
            "realistic_image" => Some(Self::RealisticImage),
            "realistic_video" => Some(Self::RealisticVideo),
            "realistic_audio" => Some(Self::RealisticAudio),
            _ => None,
        }
    }

    pub fn is_realistic_ai_media(self) -> bool {
        matches!(
            self,
            Self::RealisticImage | Self::RealisticVideo | Self::RealisticAudio
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuthFieldDescriptor {
    pub key: String,
    pub label: String,
    pub secret: bool,
    pub required: bool,
    pub placeholder: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub help: Option<String>,
    #[serde(default)]
    pub advanced: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuthModeDescriptor {
    pub id: String,
    pub label: String,
    pub recommended: bool,
    pub url_kind: UrlKind,
    /// Exact static official URL, or template containing `{instance}` for self-hosted platforms.
    pub official_url: String,
    pub requires_instance_host: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
    pub fields: Vec<AuthFieldDescriptor>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlatformCapabilities {
    pub max_length: usize,
    pub length_unit: LengthUnit,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_caption_limit: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tags: Option<usize>,
    pub supports_title: bool,
    pub requires_title: bool,
    pub supports_tags: bool,
    pub supports_target_selector: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_label: Option<String>,
    pub supports_draft_mode: bool,
    pub default_publish_mode: String,
    pub content_format: ContentFormat,
    #[serde(default)]
    pub supports_manual_import: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manual_import_url: Option<String>,
    #[serde(default)]
    pub supports_test_draft: bool,
    #[serde(default)]
    pub supports_permission_probe: bool,
    #[serde(default)]
    pub supports_dynamic_limit: bool,
    #[serde(default)]
    pub requires_media: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub accepted_media_kinds: Vec<String>,
    #[serde(default)]
    pub requires_public_media_url: bool,
    #[serde(default)]
    pub requires_client_review_for_public: bool,
    #[serde(default)]
    pub requires_https_redirect: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ai_label_api_field: Option<String>,
}

/// Platform-level AI disclosure rule.
///
/// Only set `requires_label_or_throttles = true` when the **platform itself**
/// mandates AI labeling or limits/throttles distribution of undisclosed realistic
/// AI media. Community, server, or instance-level policies must NOT set this flag.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AiDisclosurePolicy {
    pub requires_label_or_throttles: bool,
    pub has_api_label_field: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tip_message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AiDisclosureHint {
    pub should_nudge: bool,
    pub supports_api_label: bool,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StrategyCard {
    pub rewrite_guide: String,
    pub hook_guide: String,
    pub link_and_compliance_guide: String,
    pub preflight_summary: String,
    pub recommended_formats: Vec<String>,
    pub auto_adapt_prompt_hint: String,
    pub preflight_rules: Vec<String>,
    /// How this platform distributes content: recommendation | chronological |
    /// search | community | subscription | messaging. Honest label, no weights.
    #[serde(default)]
    pub distribution_model: String,
    /// Ordered plain-language signals this platform rewards most.
    #[serde(default)]
    pub primary_signals: Vec<String>,
    /// What Crevv does for those signals (hook, share reason, completion).
    #[serde(default)]
    pub signal_guide: String,
    /// Per-reach metric to watch after publishing and what to change if low.
    #[serde(default)]
    pub evolve_focus: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MetricsCapability {
    pub mode: MetricsMode,
    pub summary: String,
    pub fields: Vec<String>,
    pub honest_note: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlatformDescriptor {
    pub id: String,
    pub display_name: String,
    pub category: String,
    pub batch: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notice: Option<String>,
    pub auth_modes: Vec<AuthModeDescriptor>,
    pub capabilities: PlatformCapabilities,
    pub ai_disclosure: AiDisclosurePolicy,
    pub strategy: StrategyCard,
    pub metrics_capability: MetricsCapability,
}

fn field(
    key: &str,
    label: &str,
    secret: bool,
    required: bool,
    placeholder: &str,
    help: Option<&str>,
    advanced: bool,
) -> AuthFieldDescriptor {
    AuthFieldDescriptor {
        key: key.to_string(),
        label: label.to_string(),
        secret,
        required,
        placeholder: placeholder.to_string(),
        help: help.map(str::to_string),
        advanced,
    }
}

/// Evaluate whether to show a mild, non-blocking AI disclosure tip.
///
/// Follows the strict rule:
/// - Plain text (`none` or `text_only`): never show or nudge.
/// - Realistic AI media (`realistic_image`/`realistic_video`/`realistic_audio`):
///   nudge ONLY when the platform itself mandates labeling or throttles
///   undisclosed AI content. Never forces labeling and never blocks publishing.
pub fn evaluate_ai_disclosure_hint(
    platform_id: &str,
    ai_media_kind: AiMediaKind,
    _ai_disclosure_selected: bool,
) -> AiDisclosureHint {
    if !ai_media_kind.is_realistic_ai_media() {
        return AiDisclosureHint {
            should_nudge: false,
            supports_api_label: false,
            message: String::new(),
        };
    }
    let Some(desc) = platform_descriptor(platform_id) else {
        return AiDisclosureHint {
            should_nudge: false,
            supports_api_label: false,
            message: String::new(),
        };
    };
    if !desc.ai_disclosure.requires_label_or_throttles {
        return AiDisclosureHint {
            should_nudge: false,
            supports_api_label: desc.ai_disclosure.has_api_label_field,
            message: String::new(),
        };
    }
    let message = desc.ai_disclosure.tip_message.clone().unwrap_or_else(|| {
        if desc.ai_disclosure.has_api_label_field {
            format!(
                "Tip: {} expects or favors labeling realistic AI-generated media. Turning on an AI label is recommended, but it's your choice.",
                desc.display_name
            )
        } else {
            format!(
                "Tip: This platform expects labeling for realistic AI-generated media. Its API has no built-in label toggle, so consider adding a brief note or marking it in {} after posting.",
                desc.display_name
            )
        }
    });
    AiDisclosureHint {
        should_nudge: true,
        supports_api_label: desc.ai_disclosure.has_api_label_field,
        message,
    }
}

/// Look up a single platform descriptor by ID.
pub fn platform_descriptor(platform_id: &str) -> Option<PlatformDescriptor> {
    let key = platform_id.trim().to_ascii_lowercase();
    all_platform_descriptors().into_iter().find(|p| p.id == key)
}

/// Return all 41 declarative platform descriptors in UI display order.
pub fn all_platform_descriptors() -> Vec<PlatformDescriptor> {
    vec![
        bluesky_descriptor(),
        x_descriptor(),
        mastodon_descriptor(),
        nostr_descriptor(),
        lemmy_descriptor(),
        farcaster_descriptor(),
        wordpress_descriptor(),
        ghost_descriptor(),
        devto_descriptor(),
        hashnode_descriptor(),
        medium_descriptor(),
        tumblr_descriptor(),
        telegram_descriptor(),
        discord_descriptor(),
        slack_descriptor(),
        linkedin_descriptor(),
        pinterest_descriptor(),
        dribbble_descriptor(),
        twitch_descriptor(),
        reddit_descriptor(),
        threads_descriptor(),
        instagram_descriptor(),
        facebook_descriptor(),
        youtube_descriptor(),
        tiktok_descriptor(),
        soundcloud_descriptor(),
        wechatmp_descriptor(),
        weibo_descriptor(),
        kuaishou_descriptor(),
        bilibili_descriptor(),
        douyin_descriptor(),
        toutiao_descriptor(),
        rednote_descriptor(),
        wechat_descriptor(),
        zhihu_descriptor(),
        ximalaya_descriptor(),
        substack_descriptor(),
        whatsapp_business_descriptor(),
        vk_descriptor(),
        spotify_descriptor(),
        apple_podcasts_descriptor(),
    ]
}

fn no_platform_ai_rule() -> AiDisclosurePolicy {
    AiDisclosurePolicy {
        requires_label_or_throttles: false,
        has_api_label_field: false,
        tip_message: None,
    }
}

fn bluesky_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "bluesky".into(),
        display_name: "Bluesky".into(),
        category: "microblog".into(),
        batch: 0,
        notice: None,
        auth_modes: vec![AuthModeDescriptor {
            id: "app_password".into(),
            label: "App Password".into(),
            recommended: true,
            url_kind: UrlKind::Static,
            official_url: BLUESKY_APP_PASSWORDS_URL.into(),
            requires_instance_host: false,
            hint: Some("Create a dedicated app password instead of using your main password.".into()),
            warning: None,
            fields: vec![
                field("identifier", "Handle or email", false, true, "you.bsky.social", None, false),
                field("password", "App password", true, true, "xxxx-xxxx-xxxx-xxxx", None, false),
            ],
        }],
        capabilities: PlatformCapabilities {
            max_length: 300,
            length_unit: LengthUnit::Graphemes,
            media_caption_limit: None,
            max_tags: Some(3),
            supports_title: false,
            requires_title: false,
            supports_tags: false,
            supports_target_selector: false,
            target_label: None,
            supports_draft_mode: false,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Plain,
            supports_manual_import: false,
            manual_import_url: None,
            supports_test_draft: false,
            supports_permission_probe: false,
            supports_dynamic_limit: false,
            ..Default::default()
        },
        ai_disclosure: no_platform_ai_rule(),
        strategy: StrategyCard {
            rewrite_guide: "Stay within 300 graphemes. Write conversational, concise posts without filler or hashtag stuffing.".into(),
            hook_guide: "Lead with a concrete observation or question that fits in the first two lines.".into(),
            link_and_compliance_guide: "Direct links work well without algorithmic penalty; add one short sentence of context.".into(),
            preflight_summary: "300-grapheme limit, valid HTTPS links, at most 3 hashtags.".into(),
            recommended_formats: vec!["short_post".into(), "thread".into()],
            auto_adapt_prompt_hint: "Condense to under 300 graphemes with a direct conversational opening and clean line breaks.".into(),
            preflight_rules: vec!["grapheme_limit_300".into(), "bsky_link_facets".into(), "hashtag_limit_3".into()],
            distribution_model: "chronological".into(),
            primary_signals: vec!["replies".into(), "reposts".into(), "likes".into()],
            signal_guide: "No recommendation feed to game: post for the people already here, invite replies, and make replies, reposts, likes easy.".into(),
            evolve_focus: "Watch replies per reach after publishing; if it is low, next time end with a real question.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::Partial,
            summary: "AT Protocol exposes reply, repost, and like counts via public endpoints.".into(),
            fields: vec!["replyCount".into(), "repostCount".into(), "likeCount".into()],
            honest_note: "No native impression count is exposed by Bluesky APIs.".into(),
        },
    }
}

fn x_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "x".into(),
        display_name: "X".into(),
        category: "microblog".into(),
        batch: 0,
        notice: None,
        auth_modes: vec![
            AuthModeDescriptor {
                id: "oauth2".into(),
                label: "OAuth 2.0 (Browser)".into(),
                recommended: true,
                url_kind: UrlKind::Oauth2Dynamic,
                official_url: X_DEVELOPER_CONSOLE_URL.into(),
                requires_instance_host: false,
                hint: Some("Register http://127.0.0.1:53682/callback as the callback URI in your X Developer App.".into()),
                warning: None,
                fields: vec![
                    field("client_id", "Client ID", false, true, "Your OAuth 2.0 Client ID", None, false),
                    field("client_secret", "Client Secret (optional)", true, false, "Only for confidential apps", None, false),
                ],
            },
            AuthModeDescriptor {
                id: "oauth1".into(),
                label: "OAuth 1.0a (Developer Keys)".into(),
                recommended: false,
                url_kind: UrlKind::Static,
                official_url: X_DEVELOPER_CONSOLE_URL.into(),
                requires_instance_host: false,
                hint: Some("Use your app's Read & Write consumer keys and access tokens.".into()),
                warning: None,
                fields: vec![
                    field("api_key", "API Key", true, true, "Consumer key", None, false),
                    field("api_secret", "API Key Secret", true, true, "Consumer secret", None, false),
                    field("access_token", "Access Token", true, true, "User access token", None, false),
                    field("access_token_secret", "Access Token Secret", true, true, "User token secret", None, false),
                ],
            },
        ],
        capabilities: PlatformCapabilities {
            max_length: 280,
            length_unit: LengthUnit::Weighted,
            media_caption_limit: None,
            max_tags: Some(2),
            supports_title: false,
            requires_title: false,
            supports_tags: false,
            supports_target_selector: false,
            target_label: None,
            supports_draft_mode: false,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Plain,
            supports_manual_import: false,
            manual_import_url: None,
            supports_test_draft: false,
            supports_permission_probe: false,
            supports_dynamic_limit: false,
            ..Default::default()
        },
        ai_disclosure: no_platform_ai_rule(),
        strategy: StrategyCard {
            rewrite_guide: "Weighted 280-character limit (CJK and emoji count as 2, URLs count as 23). Punchy, crisp sentences.".into(),
            hook_guide: "Open with tension, data, or a sharp takeaway in the first 120 characters.".into(),
            link_and_compliance_guide: "Links take a flat 23 weighted chars. Avoid stuffing more than 2 hashtags.".into(),
            preflight_summary: "Weighted 280-char check, API write cost estimate, hashtag limit (2).".into(),
            recommended_formats: vec!["short_post".into(), "punchy_thread".into()],
            auto_adapt_prompt_hint: "Rewrite for X's weighted 280-char limit with a sharp hook and at most 2 hashtags.".into(),
            preflight_rules: vec!["weighted_280".into(), "x_cost_estimate".into(), "hashtag_limit_2".into()],
            distribution_model: "recommendation".into(),
            primary_signals: vec!["replies".into(), "dwell time".into(), "reposts".into(), "likes".into()],
            signal_guide: "Open with a clear hook, give viewers a specific reason to pass it on, and earn the next second so replies, dwell time, reposts can grow.".into(),
            evolve_focus: "Watch replies per reach after publishing; if it is low, next time end with a real question.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::Partial,
            summary: "Public metrics available depending on X API tier and credit budget.".into(),
            fields: vec!["like_count".into(), "retweet_count".into(), "reply_count".into()],
            honest_note: "Metrics reads may incur API usage charges on paid X tiers.".into(),
        },
    }
}

fn mastodon_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "mastodon".into(),
        display_name: "Mastodon".into(),
        category: "federated".into(),
        batch: 1,
        notice: None,
        auth_modes: vec![
            AuthModeDescriptor {
                id: "oauth2".into(),
                label: "OAuth 2.0 PKCE (Dynamic)".into(),
                recommended: true,
                url_kind: UrlKind::Oauth2Dynamic,
                official_url: "https://{instance}/oauth/authorize".into(),
                requires_instance_host: true,
                hint: Some("Registers an app dynamically on your Mastodon instance over public HTTPS (port 443).".into()),
                warning: None,
                fields: vec![
                    field("instance_url", "Instance domain", false, true, "mastodon.social", Some("Public HTTPS domain only (no private IPs or custom ports)."), false),
                ],
            },
            AuthModeDescriptor {
                id: "access_token".into(),
                label: "Access Token".into(),
                recommended: false,
                url_kind: UrlKind::InstanceTemplate,
                official_url: "https://{instance}/settings/applications".into(),
                requires_instance_host: true,
                hint: Some("Create an application with read + write:statuses scopes in your instance settings.".into()),
                warning: None,
                fields: vec![
                    field("instance_url", "Instance domain", false, true, "mastodon.social", Some("Public HTTPS domain only (port 443)."), false),
                    field("access_token", "Access token", true, true, "Paste your app access token", None, false),
                ],
            },
        ],
        capabilities: PlatformCapabilities {
            max_length: 500,
            length_unit: LengthUnit::Chars,
            media_caption_limit: None,
            max_tags: Some(5),
            supports_title: false,
            requires_title: false,
            supports_tags: false,
            supports_target_selector: false,
            target_label: None,
            supports_draft_mode: false,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Plain,
            supports_manual_import: false,
            manual_import_url: None,
            supports_test_draft: false,
            supports_permission_probe: false,
            supports_dynamic_limit: true,
            ..Default::default()
        },
        // Instance-level rules must NOT auto-trigger AI tips.
        ai_disclosure: no_platform_ai_rule(),
        strategy: StrategyCard {
            rewrite_guide: "Default 500-char limit (fetched dynamically from GET /api/v2/instance). Keep sentences short, direct, and low-hype.".into(),
            hook_guide: "Open with your observation immediately; consider spoiler_text (CW) to fold long context or sensitive topics.".into(),
            link_and_compliance_guide: "Direct links are not throttled; include one sentence of context and check your instance's local rules.".into(),
            preflight_summary: "Dynamic instance character limit, CamelCase hashtag accessibility check, alt-text reminder for media.".into(),
            recommended_formats: vec!["toot".into(), "cw_summary".into()],
            auto_adapt_prompt_hint: "Format for Mastodon's conversational tone under the instance character limit with CamelCase hashtags.".into(),
            preflight_rules: vec!["mastodon_dynamic_char_limit".into(), "mastodon_camelcase_hashtags".into(), "mastodon_cw_support".into()],
            distribution_model: "chronological".into(),
            primary_signals: vec!["replies".into(), "boosts".into(), "favourites".into()],
            signal_guide: "No recommendation feed to game: post for the people already here, invite replies, and make replies, boosts, favourites easy.".into(),
            evolve_focus: "Watch replies per reach after publishing; if it is low, next time end with a real question.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::ApiAvailable,
            summary: "Mastodon exposes replies, boosts, and favourites via GET /api/v1/statuses/:id.".into(),
            fields: vec!["replies_count".into(), "reblogs_count".into(), "favourites_count".into()],
            honest_note: "No algorithmic impression or reach metric exists on Mastodon.".into(),
        },
    }
}

fn nostr_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "nostr".into(),
        display_name: "Nostr".into(),
        category: "federated".into(),
        batch: 1,
        notice: Some("Prefers NIP-46 remote signer (bunker://) so your private key stays off this device.".into()),
        auth_modes: vec![
            AuthModeDescriptor {
                id: "bunker".into(),
                label: "NIP-46 Remote Signer (bunker://)".into(),
                recommended: true,
                url_kind: UrlKind::Static,
                official_url: NOSTR_GUIDE_URL.into(),
                requires_instance_host: false,
                hint: Some("Recommended: paste your bunker:// URI from a NIP-46 signer. Only public wss:// port 443 relays are allowed.".into()),
                warning: None,
                fields: vec![
                    field("bunker_url", "Bunker URI", true, true, "bunker://<pubkey>?relay=wss://...&secret=...", None, false),
                    field("relays", "Relays (comma-separated)", false, false, "wss://relay.damus.io,wss://nos.lol", Some("Optional override; must be public wss:// relays on port 443."), false),
                ],
            },
            AuthModeDescriptor {
                id: "nsec".into(),
                label: "Local Private Key (nsec — Advanced)".into(),
                recommended: false,
                url_kind: UrlKind::Static,
                official_url: NOSTR_GUIDE_URL.into(),
                requires_instance_host: false,
                hint: Some("Stored only in your OS Keychain. Prefer NIP-46 bunker:// whenever possible.".into()),
                warning: Some("Security notice: entering your nsec stores your permanent private key locally in the OS Keychain. Consider using a NIP-46 remote signer (bunker://) instead.".into()),
                fields: vec![
                    field("nsec", "Private key (nsec1...)", true, true, "nsec1...", Some("Never leaves your OS Keychain; used solely to sign Kind 1 events locally."), true),
                    field("relays", "Relays (comma-separated)", false, false, "wss://relay.damus.io,wss://nos.lol", Some("Public wss:// relays on port 443 only."), false),
                ],
            },
        ],
        capabilities: PlatformCapabilities {
            max_length: 8000,
            length_unit: LengthUnit::Bytes,
            media_caption_limit: None,
            max_tags: Some(10),
            supports_title: false,
            requires_title: false,
            supports_tags: true,
            supports_target_selector: false,
            target_label: None,
            supports_draft_mode: false,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Plain,
            supports_manual_import: false,
            manual_import_url: None,
            supports_test_draft: false,
            supports_permission_probe: false,
            supports_dynamic_limit: false,
            ..Default::default()
        },
        ai_disclosure: no_platform_ai_rule(),
        strategy: StrategyCard {
            rewrite_guide: "Kind 1 notes have no 280-char cap, but chronological feeds favor tight, verifiable notes under 1–2 short paragraphs.".into(),
            hook_guide: "Put the main conclusion or verifiable fact in the first two lines.".into(),
            link_and_compliance_guide: "Direct links are welcome; avoid spamming duplicate notes across relays and never paste keys or secrets.".into(),
            preflight_summary: "Non-empty note, UTF-8 byte & relay payload size check, public wss:// relay validation.".into(),
            recommended_formats: vec!["kind1_note".into()],
            auto_adapt_prompt_hint: "Keep it crisp and factual for a chronological Nostr Kind 1 feed with the takeaway in the first two lines.".into(),
            preflight_rules: vec!["nostr_event_size".into(), "nostr_wss_relay_validation".into(), "nostr_secret_scan".into()],
            distribution_model: "chronological".into(),
            primary_signals: vec!["replies".into(), "reposts".into(), "reactions".into()],
            signal_guide: "No recommendation feed to game: post for the people already here, invite replies, and make replies, reposts, reactions easy.".into(),
            evolve_focus: "Watch replies per reach after publishing; if it is low, next time end with a real question.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::None,
            summary: "Relay confirmation count only (OK true responses).".into(),
            fields: vec!["relay_ok_count".into()],
            honest_note: "Nostr has no centralized analytics or impression API.".into(),
        },
    }
}

fn lemmy_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "lemmy".into(),
        display_name: "Lemmy".into(),
        category: "federated".into(),
        batch: 1,
        notice: Some("Password and optional 2FA TOTP are used once to obtain a JWT and are never saved.".into()),
        auth_modes: vec![AuthModeDescriptor {
            id: "password_jwt".into(),
            label: "Instance Login (JWT)".into(),
            recommended: true,
            url_kind: UrlKind::InstanceTemplate,
            official_url: "https://{instance}/login".into(),
            requires_instance_host: true,
            hint: Some("Logs in via /api/v3/user/login and stores only the returned JWT in your OS Keychain.".into()),
            warning: None,
            fields: vec![
                field("instance_url", "Instance domain", false, true, "lemmy.world", Some("Public HTTPS domain only (port 443)."), false),
                field("username_or_email", "Username or email", false, true, "your_handle", None, false),
                field("password", "Password (one-time)", true, true, "Used once, never stored", None, false),
                field("totp_2fa_token", "2FA TOTP (optional)", true, false, "6-digit code", None, false),
            ],
        }],
        capabilities: PlatformCapabilities {
            max_length: 10000,
            length_unit: LengthUnit::Chars,
            media_caption_limit: None,
            max_tags: None,
            supports_title: true,
            requires_title: true,
            supports_tags: false,
            supports_target_selector: true,
            target_label: Some("Community".into()),
            supports_draft_mode: false,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Markdown,
            supports_manual_import: false,
            manual_import_url: None,
            supports_test_draft: false,
            supports_permission_probe: false,
            supports_dynamic_limit: false,
            ..Default::default()
        },
        // Community rules vary and MUST NOT auto-trigger AI tips.
        ai_disclosure: no_platform_ai_rule(),
        strategy: StrategyCard {
            rewrite_guide: "Forum post with required title + Markdown body. Drop marketing tone; focus on substance and discussion value.".into(),
            hook_guide: "Write an accurate, calm title (avoid ALL CAPS or clickbait) and close with an open question.".into(),
            link_and_compliance_guide: "Always summarize shared links instead of dropping bare URLs. Follow the target community's rules.".into(),
            preflight_summary: "Required community_id, required title (non-clickbait check), Markdown context check.".into(),
            recommended_formats: vec!["forum_post".into(), "link_with_summary".into()],
            auto_adapt_prompt_hint: "Rewrite as an informative Lemmy forum post with a factual title, brief summary, and discussion question.".into(),
            preflight_rules: vec!["lemmy_community_required".into(), "lemmy_title_required".into(), "lemmy_bare_link_warn".into()],
            distribution_model: "community".into(),
            primary_signals: vec!["upvotes".into(), "comments".into(), "community fit".into()],
            signal_guide: "Fit the community first: contribute before promoting, and design for upvotes, comments, community fit.".into(),
            evolve_focus: "Watch upvotes per reach after publishing; if it is low, next time strengthen the opening hook.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::ApiAvailable,
            summary: "GET /api/v3/post returns score, upvotes, downvotes, and comments.".into(),
            fields: vec!["score".into(), "upvotes".into(), "downvotes".into(), "comments".into()],
            honest_note: "View/impression counts are not provided by Lemmy API v3.".into(),
        },
    }
}

fn farcaster_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "farcaster".into(),
        display_name: "Farcaster".into(),
        category: "social".into(),
        batch: 1,
        notice: Some("Uses Neynar BYOK (API Key + approved Managed Signer UUID). Complete signer approval and check free-tier limits in the Neynar console.".into()),
        auth_modes: vec![AuthModeDescriptor {
            id: "neynar_byok".into(),
            label: "Neynar API Key + Signer UUID".into(),
            recommended: true,
            url_kind: UrlKind::Static,
            official_url: FARCASTER_NEYNAR_URL.into(),
            requires_instance_host: false,
            hint: Some("Open dev.neynar.com to create an API key and approve a Managed Signer.".into()),
            warning: Some("Neynar write API limits and managed signer approval policies change periodically. Verify signer status is Approved.".into()),
            fields: vec![
                field("neynar_api_key", "Neynar API Key", true, true, "NEYNAR_API_KEY", None, false),
                field("signer_uuid", "Managed Signer UUID", true, true, "Approved signer UUID", None, false),
                field("channel_id", "Default channel ID (optional)", false, false, "e.g. dev", None, false),
            ],
        }],
        capabilities: PlatformCapabilities {
            max_length: 320,
            length_unit: LengthUnit::Bytes,
            media_caption_limit: None,
            max_tags: None,
            supports_title: false,
            requires_title: false,
            supports_tags: false,
            supports_target_selector: true,
            target_label: Some("Channel".into()),
            supports_draft_mode: false,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Plain,
            supports_manual_import: false,
            manual_import_url: None,
            supports_test_draft: false,
            supports_permission_probe: false,
            supports_dynamic_limit: false,
            ..Default::default()
        },
        // Community reports must NOT auto-trigger AI tips.
        ai_disclosure: no_platform_ai_rule(),
        strategy: StrategyCard {
            rewrite_guide: "Standard casts are capped at 320 UTF-8 bytes (emoji and CJK consume 3–4 bytes each). Keep it builder-friendly and crisp.".into(),
            hook_guide: "Lead with a strong first sentence and a concise prompt or question suited for channel feeds.".into(),
            link_and_compliance_guide: "URLs generate embed previews; avoid link shorteners and duplicate casts.".into(),
            preflight_summary: "Strict UTF-8 byte length <= 320 bytes and embed URL validation.".into(),
            recommended_formats: vec!["cast".into()],
            auto_adapt_prompt_hint: "Compress into a tight Farcaster cast strictly under 320 UTF-8 bytes with a clear builder takeaway.".into(),
            preflight_rules: vec!["farcaster_utf8_320_bytes".into(), "farcaster_embed_url_check".into()],
            distribution_model: "community".into(),
            primary_signals: vec!["replies".into(), "recasts".into(), "likes".into()],
            signal_guide: "Fit the community first: contribute before promoting, and design for replies, recasts, likes.".into(),
            evolve_focus: "Watch replies per reach after publishing; if it is low, next time end with a real question.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::Partial,
            summary: "Neynar exposes likes, recasts, and replies (counts against API credits).".into(),
            fields: vec!["likes_count".into(), "recasts_count".into(), "replies_count".into()],
            honest_note: "Impressions are not available; reads consume Neynar API credits.".into(),
        },
    }
}

fn wordpress_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "wordpress".into(),
        display_name: "WordPress".into(),
        category: "blog".into(),
        batch: 1,
        notice: Some("Self-hosted WordPress.org sites only (Application Passwords). WordPress.com OAuth is planned for a later batch.".into()),
        auth_modes: vec![AuthModeDescriptor {
            id: "application_password".into(),
            label: "Application Password (Self-hosted)".into(),
            recommended: true,
            url_kind: UrlKind::InstanceTemplate,
            official_url: "https://{instance}/wp-admin/profile.php#application-passwords-section".into(),
            requires_instance_host: true,
            hint: Some("Requires WordPress 5.6+ over public HTTPS (port 443) with REST API enabled.".into()),
            warning: None,
            fields: vec![
                field("site_url", "Site URL", false, true, "https://blog.example.com", Some("Public HTTPS WordPress.org domain (port 443)."), false),
                field("username", "WordPress username", false, true, "admin", None, false),
                field("app_password", "Application password", true, true, "xxxx xxxx xxxx xxxx xxxx xxxx", None, false),
            ],
        }],
        capabilities: PlatformCapabilities {
            max_length: 100_000,
            length_unit: LengthUnit::Chars,
            media_caption_limit: None,
            max_tags: None,
            supports_title: true,
            requires_title: true,
            supports_tags: false,
            supports_target_selector: false,
            target_label: None,
            supports_draft_mode: true,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Html,
            supports_manual_import: false,
            manual_import_url: None,
            supports_test_draft: true,
            supports_permission_probe: false,
            supports_dynamic_limit: false,
            ..Default::default()
        },
        ai_disclosure: no_platform_ai_rule(),
        strategy: StrategyCard {
            rewrite_guide: "Long-form HTML converted from Markdown. Use h2/h3 hierarchy and short 3–4 line paragraphs.".into(),
            hook_guide: "Aim for a clear SEO-friendly title (<= 65 chars) and answer the reader's core question in paragraph one.".into(),
            link_and_compliance_guide: "Use descriptive anchor text (avoid 'click here'). Raw unsafe HTML is sanitized automatically.".into(),
            preflight_summary: "Required title, duplicate <h1> warning, dangerous HTML check, draft/publish mode.".into(),
            recommended_formats: vec!["article_html".into(), "tutorial".into()],
            auto_adapt_prompt_hint: "Structure as a WordPress article using h2/h3 subheadings, concise paragraphs, and an SEO title under 65 chars.".into(),
            preflight_rules: vec!["wp_title_required".into(), "wp_h1_duplicate_warn".into(), "html_sanitization_check".into(), "draft_publish_mode".into()],
            distribution_model: "search".into(),
            primary_signals: vec!["search intent".into(), "reading completion".into(), "shares".into()],
            signal_guide: "Match the words people search for, answer the intent early, and structure for search intent, reading completion, shares.".into(),
            evolve_focus: "Watch search intent per reach after publishing; if it is low, next time match search words in the title and opening.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::Partial,
            summary: "Returns post ID, permalink, and comment_count when enabled.".into(),
            fields: vec!["post_id".into(), "link".into(), "comment_count".into()],
            honest_note: "Traffic/view analytics depend on site plugins (e.g., Jetpack/GA) and are not built into core REST.".into(),
        },
    }
}

fn ghost_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "ghost".into(),
        display_name: "Ghost".into(),
        category: "blog".into(),
        batch: 1,
        notice: None,
        auth_modes: vec![AuthModeDescriptor {
            id: "admin_api_key".into(),
            label: "Custom Integration Admin API Key".into(),
            recommended: true,
            url_kind: UrlKind::InstanceTemplate,
            official_url: "https://{instance}/ghost/#/settings/integrations".into(),
            requires_instance_host: true,
            hint: Some("Create a Custom Integration and copy the Admin API Key in id:secret hex format.".into()),
            warning: None,
            fields: vec![
                field("site_url", "Ghost site URL", false, true, "https://news.example.com", Some("Public HTTPS domain (port 443)."), false),
                field("admin_api_key", "Admin API Key", true, true, "<id>:<hex-secret>", Some("Signed locally with short-lived HS256 JWT (aud: /admin/)."), false),
            ],
        }],
        capabilities: PlatformCapabilities {
            max_length: 100_000,
            length_unit: LengthUnit::Chars,
            media_caption_limit: None,
            max_tags: Some(10),
            supports_title: true,
            requires_title: true,
            supports_tags: true,
            supports_target_selector: false,
            target_label: None,
            supports_draft_mode: true,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Html,
            supports_manual_import: false,
            manual_import_url: None,
            supports_test_draft: true,
            supports_permission_probe: false,
            supports_dynamic_limit: false,
            ..Default::default()
        },
        ai_disclosure: no_platform_ai_rule(),
        strategy: StrategyCard {
            rewrite_guide: "Publication-grade long-form HTML sent to Ghost via ?source=html (converted to Lexical).".into(),
            hook_guide: "Pair a concise headline with a strong opening lede built for newsletter opens and retention.".into(),
            link_and_compliance_guide: "Great for subscriber CTAs and reference links. Complex scripts are stripped before upload.".into(),
            preflight_summary: "Required title, HS256 key format check, HTML sanitization, duplicate <h1> warning, draft/publish mode.".into(),
            recommended_formats: vec!["newsletter".into(), "essay".into()],
            auto_adapt_prompt_hint: "Shape as a Ghost publication post with a clean headline, strong lede, and clear section rhythm.".into(),
            preflight_rules: vec!["ghost_title_required".into(), "ghost_h1_duplicate_warn".into(), "html_sanitization_check".into(), "draft_publish_mode".into()],
            distribution_model: "subscription".into(),
            primary_signals: vec!["email opens".into(), "clicks".into(), "replies".into(), "paid conversion".into()],
            signal_guide: "Serve subscribers first: a subject or title worth opening, then depth that earns email opens, clicks, replies.".into(),
            evolve_focus: "Watch email opens per reach after publishing; if it is low, next time make the subject line specific.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::Partial,
            summary: "Returns post id, uuid, url, and publication status.".into(),
            fields: vec!["id".into(), "uuid".into(), "url".into(), "status".into()],
            honest_note: "Ghost Admin API does not expose general external social reach metrics.".into(),
        },
    }
}

fn devto_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "devto".into(),
        display_name: "Dev.to".into(),
        category: "blog".into(),
        batch: 1,
        notice: None,
        auth_modes: vec![AuthModeDescriptor {
            id: "api_key".into(),
            label: "Forem API Key".into(),
            recommended: true,
            url_kind: UrlKind::Static,
            official_url: DEVTO_API_KEYS_URL.into(),
            requires_instance_host: false,
            hint: Some("Generate a Forem API key under Settings -> Extensions.".into()),
            warning: None,
            fields: vec![
                field("api_key", "Dev.to API Key", true, true, "Your Forem API key", None, false),
            ],
        }],
        capabilities: PlatformCapabilities {
            max_length: 100_000,
            length_unit: LengthUnit::Chars,
            media_caption_limit: None,
            max_tags: Some(4),
            supports_title: true,
            requires_title: true,
            supports_tags: true,
            supports_target_selector: false,
            target_label: None,
            supports_draft_mode: true,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Markdown,
            supports_manual_import: false,
            manual_import_url: None,
            supports_test_draft: true,
            supports_permission_probe: false,
            supports_dynamic_limit: false,
            ..Default::default()
        },
        // Optional cover-image note only; must NOT auto-trigger AI tips.
        ai_disclosure: no_platform_ai_rule(),
        strategy: StrategyCard {
            rewrite_guide: "Technical Markdown with code examples, context, steps, and takeaways. Maximum 4 lowercase alphanumeric tags.".into(),
            hook_guide: "State the problem, tool, and reader outcome within the first three lines.".into(),
            link_and_compliance_guide: "Include the full article rather than link-only promo; set canonical URL if cross-posting.".into(),
            preflight_summary: "Required title, <= 4 lowercase alphanumeric tags, fenced code-block balance, draft/publish mode.".into(),
            recommended_formats: vec!["technical_guide".into(), "tutorial_markdown".into()],
            auto_adapt_prompt_hint: "Format as a Dev.to technical Markdown article with problem/outcome intro, code fences, and up to 4 lowercase alphanumeric tags.".into(),
            preflight_rules: vec!["devto_title_required".into(), "devto_tags_max_4_alnum".into(), "markdown_fence_balance".into(), "draft_publish_mode".into()],
            distribution_model: "community".into(),
            primary_signals: vec!["reactions".into(), "comments".into(), "reading time".into()],
            signal_guide: "Fit the community first: contribute before promoting, and design for reactions, comments, reading time.".into(),
            evolve_focus: "Watch reactions per reach after publishing; if it is low, next time strengthen the opening hook.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::ApiAvailable,
            summary: "GET /api/articles/:id returns reactions, comments, and page views for your posts.".into(),
            fields: vec!["public_reactions_count".into(), "positive_reactions_count".into(), "comments_count".into(), "page_views_count".into()],
            honest_note: "Write rate limit is roughly 10 requests per 30 seconds.".into(),
        },
    }
}

fn hashnode_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "hashnode".into(),
        display_name: "Hashnode".into(),
        category: "blog".into(),
        batch: 1,
        notice: None,
        auth_modes: vec![AuthModeDescriptor {
            id: "pat".into(),
            label: "Personal Access Token".into(),
            recommended: true,
            url_kind: UrlKind::Static,
            official_url: HASHNODE_TOKENS_URL.into(),
            requires_instance_host: false,
            hint: Some("Generate a PAT at hashnode.com/settings/developer. Your publications are loaded automatically.".into()),
            warning: None,
            fields: vec![
                field("pat", "Personal Access Token", true, true, "Your Hashnode PAT", None, false),
            ],
        }],
        capabilities: PlatformCapabilities {
            max_length: 100_000,
            length_unit: LengthUnit::Chars,
            media_caption_limit: None,
            max_tags: Some(5),
            supports_title: true,
            requires_title: true,
            supports_tags: true,
            supports_target_selector: true,
            target_label: Some("Publication".into()),
            supports_draft_mode: true,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Markdown,
            supports_manual_import: false,
            manual_import_url: None,
            supports_test_draft: true,
            supports_permission_probe: false,
            supports_dynamic_limit: false,
            ..Default::default()
        },
        ai_disclosure: no_platform_ai_rule(),
        strategy: StrategyCard {
            rewrite_guide: "Developer-focused Markdown with structured headings that build a clean table of contents.".into(),
            hook_guide: "Use a problem-oriented title and concise subtitle for developer discovery and SEO.".into(),
            link_and_compliance_guide: "Supports canonical URLs back to your primary blog; avoid link stuffing.".into(),
            preflight_summary: "Required title, required publicationId, valid tag format, draft/publish mode.".into(),
            recommended_formats: vec!["dev_blog_markdown".into()],
            auto_adapt_prompt_hint: "Structure as a Hashnode technical article with clean TOC headings and a problem-focused title.".into(),
            preflight_rules: vec!["hashnode_title_required".into(), "hashnode_publication_required".into(), "draft_publish_mode".into()],
            distribution_model: "search".into(),
            primary_signals: vec!["search intent".into(), "reactions".into(), "comments".into()],
            signal_guide: "Match the words people search for, answer the intent early, and structure for search intent, reactions, comments.".into(),
            evolve_focus: "Watch search intent per reach after publishing; if it is low, next time match search words in the title and opening.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::Partial,
            summary: "GraphQL exposes views, reactionCount, and responseCount depending on token scope.".into(),
            fields: vec!["views".into(), "reactionCount".into(), "responseCount".into()],
            honest_note: "Some metrics depend on GraphQL field availability for the publication.".into(),
        },
    }
}

fn medium_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "medium".into(),
        display_name: "Medium".into(),
        category: "blog".into(),
        batch: 1,
        notice: Some("Medium no longer issues new Integration Tokens. Existing legacy tokens continue to work; new users can copy Markdown and open Medium Import.".into()),
        auth_modes: vec![
            AuthModeDescriptor {
                id: "import_only".into(),
                label: "Copy Markdown + Medium Import".into(),
                recommended: true,
                url_kind: UrlKind::Static,
                official_url: MEDIUM_IMPORT_URL.into(),
                requires_instance_host: false,
                hint: Some("Medium stopped issuing new Integration Tokens. Use Copy Markdown + Open Medium Import to publish.".into()),
                warning: None,
                fields: vec![],
            },
            AuthModeDescriptor {
                id: "legacy_token".into(),
                label: "Legacy Integration Token".into(),
                recommended: false,
                url_kind: UrlKind::Static,
                official_url: MEDIUM_IMPORT_URL.into(),
                requires_instance_host: false,
                hint: Some("Only for users who already hold an existing Medium Integration Token.".into()),
                warning: Some("Medium no longer issues new Integration Tokens or accepts new API integrations.".into()),
                fields: vec![
                    field("integration_token", "Legacy Integration Token", true, true, "Existing token only", None, false),
                ],
            },
        ],
        capabilities: PlatformCapabilities {
            max_length: 100_000,
            length_unit: LengthUnit::Chars,
            media_caption_limit: None,
            max_tags: Some(5),
            supports_title: true,
            requires_title: true,
            supports_tags: true,
            supports_target_selector: false,
            target_label: None,
            supports_draft_mode: true,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Markdown,
            supports_manual_import: true,
            manual_import_url: Some(MEDIUM_IMPORT_URL.into()),
            supports_test_draft: true,
            supports_permission_probe: false,
            supports_dynamic_limit: false,
            ..Default::default()
        },
        // Platform itself limits distribution (Boost / Partner Program) for undisclosed AI content.
        ai_disclosure: AiDisclosurePolicy {
            requires_label_or_throttles: true,
            has_api_label_field: false,
            tip_message: Some(
                "Tip: Medium limits distribution for undisclosed realistic AI media. Its API has no built-in label toggle, so consider noting it when importing or publishing in Medium."
                    .into(),
            ),
        },
        strategy: StrategyCard {
            rewrite_guide: "Narrative essay or case study in Markdown with airy paragraphs and crisp subheadings.".into(),
            hook_guide: "Open with a strong story or counterintuitive insight in a magazine-style headline and subtitle.".into(),
            link_and_compliance_guide: "No new Integration Tokens are issued; check canonical URL and Partner Program rules when importing.".into(),
            preflight_summary: "Legacy token vs Import flow check, required title, tag limit (5), draft/publish mode.".into(),
            recommended_formats: vec!["essay".into(), "case_study".into()],
            auto_adapt_prompt_hint: "Shape as a Medium narrative essay with a magazine headline, airy paragraphs, and clear subheadings.".into(),
            preflight_rules: vec!["medium_legacy_or_import".into(), "medium_title_required".into(), "medium_tags_max_5".into()],
            distribution_model: "recommendation".into(),
            primary_signals: vec!["reading time".into(), "claps".into(), "responses".into()],
            signal_guide: "Open with a clear hook, give viewers a specific reason to pass it on, and earn the next second so reading time, claps, responses can grow.".into(),
            evolve_focus: "Watch reading time per reach after publishing; if it is low, next time strengthen the opening hook.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::None,
            summary: "No public stats API available.".into(),
            fields: vec![],
            honest_note: "Medium provides no stats read API; view Reads, Views, and Claps directly in Medium Stats.".into(),
        },
    }
}

fn tumblr_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "tumblr".into(),
        display_name: "Tumblr".into(),
        category: "blog".into(),
        batch: 1,
        notice: None,
        auth_modes: vec![AuthModeDescriptor {
            id: "oauth2".into(),
            label: "OAuth 2.0 PKCE".into(),
            recommended: true,
            url_kind: UrlKind::Oauth2Dynamic,
            official_url: TUMBLR_APPS_URL.into(),
            requires_instance_host: false,
            hint: Some("Register http://127.0.0.1:53682/callback as the redirect URL in your Tumblr OAuth app.".into()),
            warning: None,
            fields: vec![
                field("client_id", "OAuth 2.0 Client ID", false, true, "Your Tumblr client_id", None, false),
                field("client_secret", "OAuth 2.0 Client Secret", true, true, "Your Tumblr client_secret", None, false),
            ],
        }],
        capabilities: PlatformCapabilities {
            max_length: 1_000_000,
            length_unit: LengthUnit::Bytes,
            media_caption_limit: None,
            max_tags: Some(30),
            supports_title: false,
            requires_title: false,
            supports_tags: true,
            supports_target_selector: true,
            target_label: Some("Blog".into()),
            supports_draft_mode: true,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Npf,
            supports_manual_import: false,
            manual_import_url: None,
            supports_test_draft: true,
            supports_permission_probe: false,
            supports_dynamic_limit: false,
            ..Default::default()
        },
        // Optional community tag culture; must NOT auto-trigger AI tips.
        ai_disclosure: no_platform_ai_rule(),
        strategy: StrategyCard {
            rewrite_guide: "NPF rich text blocks (1 MB payload cap). Conversational, visual, interest-driven tone where tags drive discovery.".into(),
            hook_guide: "Lead with voice, emotion, or the core hook in the opening lines; use natural-phrase tags.".into(),
            link_and_compliance_guide: "Direct links work, though readers prefer self-contained posts over link-only teasers.".into(),
            preflight_summary: "1 MB NPF payload check, required blog-identifier, tag sanitization, draft/publish mode.".into(),
            recommended_formats: vec!["npf_text".into(), "essay_short".into()],
            auto_adapt_prompt_hint: "Write in an expressive Tumblr NPF style with readable short blocks and natural-phrase tags.".into(),
            preflight_rules: vec!["tumblr_npf_1mb".into(), "tumblr_blog_required".into(), "tumblr_tag_sanitize".into(), "draft_publish_mode".into()],
            distribution_model: "recommendation".into(),
            primary_signals: vec!["reblogs".into(), "likes".into(), "tag discovery".into()],
            signal_guide: "Open with a clear hook, give viewers a specific reason to pass it on, and earn the next second so reblogs, likes, tag discovery can grow.".into(),
            evolve_focus: "Watch reblogs per reach after publishing; if it is low, next time strengthen the opening hook.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::Partial,
            summary: "API v2 exposes combined note_count (likes + reblogs + replies).".into(),
            fields: vec!["note_count".into()],
            honest_note: "Impressions/reach are not exposed by the Tumblr API.".into(),
        },
    }
}

fn telegram_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "telegram".into(),
        display_name: "Telegram Channel".into(),
        category: "channel".into(),
        batch: 1,
        notice: None,
        auth_modes: vec![AuthModeDescriptor {
            id: "bot_token".into(),
            label: "Bot Token + Channel ID".into(),
            recommended: true,
            url_kind: UrlKind::Static,
            official_url: TELEGRAM_BOTFATHER_URL.into(),
            requires_instance_host: false,
            hint: Some("Create a bot via @BotFather and add it as an administrator with post permissions on your channel.".into()),
            warning: None,
            fields: vec![
                field("bot_token", "Bot API Token", true, true, "123456789:AA...", None, false),
                field("chat_id", "Channel @username or chat_id", false, true, "@mychannel or -1001234567890", None, false),
            ],
        }],
        capabilities: PlatformCapabilities {
            max_length: 4096,
            length_unit: LengthUnit::Chars,
            media_caption_limit: Some(1024),
            max_tags: None,
            supports_title: false,
            requires_title: false,
            supports_tags: false,
            supports_target_selector: false,
            target_label: None,
            supports_draft_mode: false,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Html,
            supports_manual_import: false,
            manual_import_url: None,
            supports_test_draft: false,
            supports_permission_probe: true,
            supports_dynamic_limit: false,
            ..Default::default()
        },
        ai_disclosure: no_platform_ai_rule(),
        strategy: StrategyCard {
            rewrite_guide: "Channel broadcast: 4,096 chars max for text (1,024 chars for media captions). Use bold leads and tight bullets.".into(),
            hook_guide: "Put a bold headline or takeaway on line one so push-notification previews land cleanly.".into(),
            link_and_compliance_guide: "Supports inline HTML/MarkdownV2 links; unescaped MarkdownV2 characters trigger HTTP 400 errors.".into(),
            preflight_summary: "4,096 / 1,024 char limit, HTML/MarkdownV2 escaping preflight, chat_id format check.".into(),
            recommended_formats: vec!["channel_broadcast".into()],
            auto_adapt_prompt_hint: "Format as a scannable Telegram channel update under 4,096 chars with a bold first line and concise bullets.".into(),
            preflight_rules: vec!["telegram_char_4096".into(), "telegram_markdownv2_escape".into(), "telegram_chat_id_format".into()],
            distribution_model: "messaging".into(),
            primary_signals: vec!["views".into(), "forwards".into(), "reactions".into()],
            signal_guide: "Direct channel, no public algorithm: be useful in one glance and make views, forwards, reactions effortless.".into(),
            evolve_focus: "Watch views per reach after publishing; if it is low, next time strengthen the opening hook.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::None,
            summary: "Returns message_id and public t.me link when available.".into(),
            fields: vec!["message_id".into(), "public_url".into()],
            honest_note: "Telegram Bot API does not expose channel view or forward counts in real time.".into(),
        },
    }
}

fn discord_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "discord".into(),
        display_name: "Discord Channel".into(),
        category: "channel".into(),
        batch: 1,
        notice: None,
        auth_modes: vec![
            AuthModeDescriptor {
                id: "webhook".into(),
                label: "Incoming Webhook URL".into(),
                recommended: true,
                url_kind: UrlKind::Static,
                official_url: DISCORD_WEBHOOK_GUIDE_URL.into(),
                requires_instance_host: false,
                hint: Some("Fastest setup: create a webhook in Channel Settings -> Integrations -> Webhooks.".into()),
                warning: Some("Your webhook URL acts like a password. It is stored only in your OS Keychain and never echoed.".into()),
                fields: vec![
                    field("webhook_url", "Incoming Webhook URL", true, true, "https://discord.com/api/webhooks/...", None, false),
                ],
            },
            AuthModeDescriptor {
                id: "bot_token".into(),
                label: "Bot Token + Channel ID".into(),
                recommended: false,
                url_kind: UrlKind::Static,
                official_url: DISCORD_DEV_PORTAL_URL.into(),
                requires_instance_host: false,
                hint: Some("Grant the bot Send Messages permission in the target channel.".into()),
                warning: None,
                fields: vec![
                    field("bot_token", "Bot Token", true, true, "Discord bot token", None, false),
                    field("channel_id", "Channel ID", false, true, "18-20 digit channel ID", None, false),
                ],
            },
        ],
        capabilities: PlatformCapabilities {
            max_length: 2000,
            length_unit: LengthUnit::Chars,
            media_caption_limit: None,
            max_tags: None,
            supports_title: false,
            requires_title: false,
            supports_tags: false,
            supports_target_selector: false,
            target_label: None,
            supports_draft_mode: false,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Markdown,
            supports_manual_import: false,
            manual_import_url: None,
            supports_test_draft: false,
            supports_permission_probe: true,
            supports_dynamic_limit: false,
            ..Default::default()
        },
        // Server rules must NOT auto-trigger AI tips.
        ai_disclosure: no_platform_ai_rule(),
        strategy: StrategyCard {
            rewrite_guide: "2,000-char max message body (6,000 chars total with embeds). Ideal for changelogs, announcements, and community updates.".into(),
            hook_guide: "Start with a clear bold heading and concise bullet points. Avoid noisy @everyone/@here pings.".into(),
            link_and_compliance_guide: "Wrap URLs in <...> to suppress unwanted embeds. Webhook URLs are never echoed in errors or text.".into(),
            preflight_summary: "2,000-char cap, strict webhook host/path validation, @everyone/@here warning (disabled by default).".into(),
            recommended_formats: vec!["announcement".into(), "changelog".into()],
            auto_adapt_prompt_hint: "Format for Discord under 2,000 chars with bold title, crisp bullets, and no @everyone/@here mentions.".into(),
            preflight_rules: vec!["discord_char_2000".into(), "discord_webhook_host_check".into(), "discord_everyone_warn".into()],
            distribution_model: "community".into(),
            primary_signals: vec!["replies".into(), "reactions".into(), "thread activity".into()],
            signal_guide: "Fit the community first: contribute before promoting, and design for replies, reactions, thread activity.".into(),
            evolve_focus: "Watch replies per reach after publishing; if it is low, next time end with a real question.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::None,
            summary: "Returns message id when ?wait=true is used.".into(),
            fields: vec!["message_id".into()],
            honest_note: "Discord Incoming Webhooks provide no engagement or impression metrics.".into(),
        },
    }
}

fn slack_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "slack".into(),
        display_name: "Slack Channel".into(),
        category: "channel".into(),
        batch: 1,
        notice: None,
        auth_modes: vec![
            AuthModeDescriptor {
                id: "webhook".into(),
                label: "Incoming Webhook URL".into(),
                recommended: true,
                url_kind: UrlKind::Static,
                official_url: SLACK_APPS_URL.into(),
                requires_instance_host: false,
                hint: Some("Enable Incoming Webhooks in your Slack app and paste the hooks.slack.com/services/... URL.".into()),
                warning: Some("Your webhook URL acts like a password and is stored only in your OS Keychain.".into()),
                fields: vec![
                    field("webhook_url", "Incoming Webhook URL", true, true, "https://hooks.slack.com/services/...", None, false),
                ],
            },
            AuthModeDescriptor {
                id: "bot_token".into(),
                label: "Bot Token (xoxb-) + Channel ID".into(),
                recommended: false,
                url_kind: UrlKind::Static,
                official_url: SLACK_APPS_URL.into(),
                requires_instance_host: false,
                hint: Some("Requires the chat:write OAuth scope on your workspace app.".into()),
                warning: None,
                fields: vec![
                    field("bot_token", "Bot Token (xoxb-...)", true, true, "xoxb-...", None, false),
                    field("channel_id", "Channel ID", false, true, "C0123456789", None, false),
                ],
            },
        ],
        capabilities: PlatformCapabilities {
            max_length: 40_000,
            length_unit: LengthUnit::Chars,
            media_caption_limit: None,
            max_tags: None,
            supports_title: false,
            requires_title: false,
            supports_tags: false,
            supports_target_selector: false,
            target_label: None,
            supports_draft_mode: false,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Mrkdwn,
            supports_manual_import: false,
            manual_import_url: None,
            supports_test_draft: false,
            supports_permission_probe: true,
            supports_dynamic_limit: false,
            ..Default::default()
        },
        ai_disclosure: no_platform_ai_rule(),
        strategy: StrategyCard {
            rewrite_guide: "Slack mrkdwn syntax uses *bold* (not **bold**) and <https://...|Label> links. Lead with status or action items.".into(),
            hook_guide: "Keep the first line concise (FYI / Action needed / Update) so busy workspace channels can scan quickly.".into(),
            link_and_compliance_guide: "Avoid accidental <!channel> or <!here> broadcasts unless genuinely urgent.".into(),
            preflight_summary: "mrkdwn **bold** syntax detection, length/block reminder, <!channel>/<!here> warning.".into(),
            recommended_formats: vec!["workspace_update".into()],
            auto_adapt_prompt_hint: "Format in Slack mrkdwn (*single asterisks* for bold, <url|label> links) with status-first bullets.".into(),
            preflight_rules: vec!["slack_mrkdwn_bold_warn".into(), "slack_channel_mention_warn".into(), "slack_length_check".into()],
            distribution_model: "messaging".into(),
            primary_signals: vec!["replies".into(), "reactions".into(), "saves".into()],
            signal_guide: "Direct channel, no public algorithm: be useful in one glance and make replies, reactions, saves effortless.".into(),
            evolve_focus: "Watch replies per reach after publishing; if it is low, next time end with a real question.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::None,
            summary: "Incoming Webhooks return only ok acknowledgement.".into(),
            fields: vec![],
            honest_note: "Incoming Webhooks have no stats API; bot reaction reads are optional and not enabled in batch 1.".into(),
        },
    }
}

fn linkedin_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "linkedin".into(),
        display_name: "LinkedIn".into(),
        category: "professional".into(),
        batch: 2,
        notice: Some("Personal posts use self-service Share on LinkedIn. Company Page posting (w_organization_social) requires LinkedIn App Review.".into()),
        auth_modes: vec![
            AuthModeDescriptor {
                id: "oauth2".into(),
                label: "Native OAuth 2.0 (PKCE)".into(),
                recommended: true,
                url_kind: UrlKind::Oauth2Dynamic,
                official_url: LINKEDIN_APPS_URL.into(),
                requires_instance_host: false,
                hint: Some("Register http://127.0.0.1:53682/callback in your LinkedIn Developer App under Auth → Authorized redirect URLs.".into()),
                warning: None,
                fields: vec![
                    field("client_id", "Client ID", false, true, "LinkedIn app Client ID", None, false),
                    field("client_secret", "Client Secret (optional)", true, false, "Only if your app is confidential", None, false),
                ],
            },
            AuthModeDescriptor {
                id: "access_token".into(),
                label: "Access Token".into(),
                recommended: false,
                url_kind: UrlKind::Static,
                official_url: LINKEDIN_APPS_URL.into(),
                requires_instance_host: false,
                hint: Some("Paste a valid LinkedIn OAuth access token with openid, profile, and w_member_social scopes.".into()),
                warning: None,
                fields: vec![
                    field("access_token", "Access Token", true, true, "AQV...", None, false),
                ],
            },
        ],
        capabilities: PlatformCapabilities {
            max_length: 3000,
            length_unit: LengthUnit::Chars,
            supports_title: false,
            requires_title: false,
            supports_tags: false,
            supports_target_selector: true,
            target_label: Some("Author / Organization".into()),
            supports_draft_mode: false,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Plain,
            requires_client_review_for_public: true,
            ..Default::default()
        },
        ai_disclosure: no_platform_ai_rule(),
        strategy: StrategyCard {
            rewrite_guide: "Write first-person practitioner takeaways with specific metrics, lessons learned, or tradeoffs. Use short scannable paragraphs (1-2 sentences) within 3,000 chars. Put external links in a follow-up comment or keep copy value-complete without forcing clicks.".into(),
            hook_guide: "Open with a concrete observation, contrarian insight, or quantified outcome inside the first 210 characters before the \"...see more\" fold.".into(),
            link_and_compliance_guide: "Prefer native PDF carousels or single images over link previews. Avoid engagement bait. Disclose realistic synthetic or manipulated media depicting real people; standard text posts have no native API AI toggle.".into(),
            preflight_summary: "3,000-char commentary limit, first 210 chars before fold, Linkedin-Version header pinned.".into(),
            recommended_formats: vec!["Text insight post".into(), "PDF document carousel".into(), "Single chart/image + story".into()],
            auto_adapt_prompt_hint: "Rewrite as a sharp first-person LinkedIn practitioner post under 3,000 chars with a strong hook in the first 210 chars.".into(),
            preflight_rules: vec!["linkedin_commentary_3000".into(), "linkedin_fold_210".into(), "linkedin_version_header".into(), "linkedin_org_scope".into()],
            distribution_model: "recommendation".into(),
            primary_signals: vec!["comments".into(), "dwell time".into(), "reposts".into(), "saves".into()],
            signal_guide: "Open with a clear hook, give viewers a specific reason to pass it on, and earn the next second so comments, dwell time, reposts can grow.".into(),
            evolve_focus: "Watch comments per reach after publishing; if it is low, next time invite a concrete reply.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::Partial,
            summary: "Personal post metrics are limited; Organization analytics require Community Management API approval.".into(),
            fields: vec!["likes".into(), "comments".into()],
            honest_note: "Standard Share on LinkedIn does not expose full impression analytics.".into(),
        },
    }
}

fn pinterest_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "pinterest".into(),
        display_name: "Pinterest".into(),
        category: "design_audio".into(),
        batch: 2,
        notice: Some("Requires a Pinterest Business account to create an app. Trial access writes to sandbox only; Standard access requires a video demo review.".into()),
        auth_modes: vec![
            AuthModeDescriptor {
                id: "oauth2".into(),
                label: "OAuth 2.0 (Browser)".into(),
                recommended: true,
                url_kind: UrlKind::Oauth2Dynamic,
                official_url: PINTEREST_APPS_URL.into(),
                requires_instance_host: false,
                hint: Some("Register http://127.0.0.1:53682/callback as the exact Redirect URI in your Pinterest app.".into()),
                warning: None,
                fields: vec![
                    field("client_id", "App ID", false, true, "Pinterest App ID", None, false),
                    field("client_secret", "App Secret Key", true, true, "Pinterest App Secret Key", None, false),
                ],
            },
            AuthModeDescriptor {
                id: "access_token".into(),
                label: "Access Token".into(),
                recommended: false,
                url_kind: UrlKind::Static,
                official_url: PINTEREST_APPS_URL.into(),
                requires_instance_host: false,
                hint: Some("Paste a Pinterest v5 access token with boards:read, pins:read, and pins:write scopes.".into()),
                warning: None,
                fields: vec![
                    field("access_token", "Access Token", true, true, "pina_...", None, false),
                ],
            },
        ],
        capabilities: PlatformCapabilities {
            max_length: 800,
            length_unit: LengthUnit::Chars,
            supports_title: true,
            requires_title: false,
            supports_tags: false,
            supports_target_selector: true,
            target_label: Some("Board".into()),
            supports_draft_mode: false,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Plain,
            requires_media: true,
            accepted_media_kinds: vec!["image".into()],
            requires_client_review_for_public: true,
            ai_label_api_field: Some("ai_disclosures.values".into()),
            ..Default::default()
        },
        ai_disclosure: AiDisclosurePolicy {
            requires_label_or_throttles: true,
            has_api_label_field: true,
            tip_message: Some("Tip: Pinterest provides an AI-modified label for realistic AI media. Enabling it is optional and never blocks publishing.".into()),
        },
        strategy: StrategyCard {
            rewrite_guide: "Write SEO-rich Pin titles (<= 100 chars) and keyword-dense descriptions (<= 800 chars) explaining what readers will learn or find. Always add descriptive alt text (<= 500 chars) for visual search indexing.".into(),
            hook_guide: "Pair vertical 2:3 imagery and readable text overlay with an outcome-focused title.".into(),
            link_and_compliance_guide: "Include a relevant canonical destination URL when applicable. Local images upload via image_base64; optional ai_disclosures: { values: [\"AI_MODIFIED\"] } sets the visible label. Trial tokens write to sandbox only.".into(),
            preflight_summary: "Image required, board selected, title <= 100, description <= 800, alt text <= 500.".into(),
            recommended_formats: vec!["2:3 vertical infographic".into(), "How-to step graphic".into(), "Inspiration photo + destination link".into()],
            auto_adapt_prompt_hint: "Write an SEO-rich Pinterest title (<= 100 chars), description (<= 800 chars), and concise alt text (<= 500 chars).".into(),
            preflight_rules: vec!["pinterest_image_required".into(), "pinterest_board_required".into(), "pinterest_title_100".into(), "pinterest_desc_800".into(), "pinterest_alt_500".into(), "pinterest_sandbox_warn".into()],
            distribution_model: "search".into(),
            primary_signals: vec!["saves".into(), "outbound clicks".into(), "search keywords".into()],
            signal_guide: "Match the words people search for, answer the intent early, and structure for saves, outbound clicks, search keywords.".into(),
            evolve_focus: "Watch saves per reach after publishing; if it is low, next time add a save-worthy checklist or reference.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::Partial,
            summary: "Pin analytics depend on Standard access approval.".into(),
            fields: vec!["IMPRESSION".into(), "SAVE".into(), "OUTBOUND_CLICK".into()],
            honest_note: "Trial sandbox apps cannot read live production Pin analytics.".into(),
        },
    }
}

fn dribbble_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "dribbble".into(),
        display_name: "Dribbble".into(),
        category: "design_audio".into(),
        batch: 2,
        notice: Some("API strictly requires a 400x300 or 800x600 image (GIF/JPG/PNG, <= 8 MB). Wholly AI-generated shots are prohibited by Shot Guidelines.".into()),
        auth_modes: vec![
            AuthModeDescriptor {
                id: "oauth2".into(),
                label: "OAuth 2.0 (Confidential)".into(),
                recommended: true,
                url_kind: UrlKind::Oauth2Dynamic,
                official_url: DRIBBBLE_APPS_URL.into(),
                requires_instance_host: false,
                hint: Some("Register http://127.0.0.1:53682/callback as the Callback URL in your Dribbble application.".into()),
                warning: Some("Dribbble does not document PKCE; Client Secret is stored in your OS Keychain.".into()),
                fields: vec![
                    field("client_id", "Client ID", false, true, "Dribbble Client ID", None, false),
                    field("client_secret", "Client Secret", true, true, "Dribbble Client Secret", None, false),
                ],
            },
            AuthModeDescriptor {
                id: "access_token".into(),
                label: "Access Token".into(),
                recommended: false,
                url_kind: UrlKind::Static,
                official_url: DRIBBBLE_APPS_URL.into(),
                requires_instance_host: false,
                hint: Some("Paste a Dribbble v2 access token with public upload scopes.".into()),
                warning: None,
                fields: vec![
                    field("access_token", "Access Token", true, true, "Dribbble access token", None, false),
                ],
            },
        ],
        capabilities: PlatformCapabilities {
            max_length: 40000,
            length_unit: LengthUnit::Chars,
            max_tags: Some(12),
            supports_title: true,
            requires_title: true,
            supports_tags: true,
            supports_target_selector: false,
            target_label: None,
            supports_draft_mode: false,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Html,
            requires_media: true,
            accepted_media_kinds: vec!["image".into()],
            ..Default::default()
        },
        ai_disclosure: no_platform_ai_rule(),
        strategy: StrategyCard {
            rewrite_guide: "Use a short, descriptive project title (<= 64 chars) naming the product or style. In the description, explain the brief, problem, process, and human decisions. Add up to 12 precise design tags.".into(),
            hook_guide: "Lead with a clean, high-contrast thumbnail crop matching 800x600 (4:3) or 400x300 without cluttered borders.".into(),
            link_and_compliance_guide: "API strictly accepts GIF/JPG/PNG at 400x300 or 800x600 (<= 8 MB) with no text-only shots. Wholly AI-generated shots violate community guidelines; acknowledge AI assistance in the description when used.".into(),
            preflight_summary: "Image required (400x300 or 800x600, <= 8 MB, GIF/JPG/PNG), title <= 64, tags <= 12.".into(),
            recommended_formats: vec!["UI shot (800x600 PNG/JPG)".into(), "Micro-interaction GIF (800x600, <= 8 MB)".into()],
            auto_adapt_prompt_hint: "Write a concise Dribbble shot title (<= 64 chars), brief process description, and up to 12 precise design tags.".into(),
            preflight_rules: vec!["dribbble_image_required".into(), "dribbble_dimensions_4_3".into(), "dribbble_max_8mb".into(), "dribbble_title_64".into(), "dribbble_tags_12".into()],
            distribution_model: "community".into(),
            primary_signals: vec!["likes".into(), "comments".into(), "saves".into()],
            signal_guide: "Fit the community first: contribute before promoting, and design for likes, comments, saves.".into(),
            evolve_focus: "Watch likes per reach after publishing; if it is low, next time make the payoff land harder.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::Partial,
            summary: "Dribbble v2 API returns shot creation acceptance (202 Accepted) and limited portfolio metadata.".into(),
            fields: vec!["views_count".into(), "likes_count".into()],
            honest_note: "No open streaming or detailed analytics API exists in Dribbble v2.".into(),
        },
    }
}

fn twitch_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "twitch".into(),
        display_name: "Twitch".into(),
        category: "live_community".into(),
        batch: 2,
        notice: Some("Twitch Helix has NO VOD/video upload API. Crevv supports Chat Announcements and Clips from an active stream or existing VOD only.".into()),
        auth_modes: vec![
            AuthModeDescriptor {
                id: "oauth2".into(),
                label: "OAuth 2.0 (PKCE)".into(),
                recommended: true,
                url_kind: UrlKind::Oauth2Dynamic,
                official_url: TWITCH_APPS_URL.into(),
                requires_instance_host: false,
                hint: Some("Register http://127.0.0.1:53682/callback as the OAuth Redirect URL in the Twitch Developer Console.".into()),
                warning: None,
                fields: vec![
                    field("client_id", "Client ID", false, true, "Twitch Client ID", None, false),
                    field("client_secret", "Client Secret (optional)", true, false, "Optional for PKCE flow", None, false),
                ],
            },
            AuthModeDescriptor {
                id: "access_token".into(),
                label: "Access Token".into(),
                recommended: false,
                url_kind: UrlKind::Static,
                official_url: TWITCH_APPS_URL.into(),
                requires_instance_host: false,
                hint: Some("Paste a user access token with moderator:manage:announcements (and optional clips:edit).".into()),
                warning: None,
                fields: vec![
                    field("client_id", "Client ID", false, true, "Twitch Client ID", None, false),
                    field("access_token", "Access Token", true, true, "Twitch user access token", None, false),
                ],
            },
        ],
        capabilities: PlatformCapabilities {
            max_length: 500,
            length_unit: LengthUnit::Chars,
            supports_title: false,
            requires_title: false,
            supports_tags: false,
            supports_target_selector: true,
            target_label: Some("Channel / Broadcaster".into()),
            supports_draft_mode: false,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Plain,
            ..Default::default()
        },
        ai_disclosure: no_platform_ai_rule(),
        strategy: StrategyCard {
            rewrite_guide: "Keep chat announcements crisp, scannable, and high-signal under 500 chars (schedule updates, raid callouts, community events, or clip highlights). Pick an optional color (blue, green, orange, purple, primary).".into(),
            hook_guide: "Start with the time or action (\"Live now:\" / \"Schedule:\") so viewers in fast-moving chat grasp the update in under 2 seconds.".into(),
            link_and_compliance_guide: "Twitch Helix provides no video/VOD upload endpoint — upload videos via Twitch Creator Dashboard. No AI Content Classification Label exists in Helix.".into(),
            preflight_summary: "Announcement <= 500 chars, broadcaster verified, video file uploads blocked with honest guidance.".into(),
            recommended_formats: vec!["Live chat announcement (<= 500 chars)".into(), "Clip trigger from active stream/VOD".into()],
            auto_adapt_prompt_hint: "Condense into a punchy Twitch chat announcement under 500 chars leading with the time or action.".into(),
            preflight_rules: vec!["twitch_announcement_500".into(), "twitch_broadcaster_verified".into(), "twitch_no_vod_upload".into()],
            distribution_model: "recommendation".into(),
            primary_signals: vec!["watch time".into(), "chat activity".into(), "follows".into()],
            signal_guide: "Open with a clear hook, give viewers a specific reason to pass it on, and earn the next second so watch time, chat activity, follows can grow.".into(),
            evolve_focus: "Watch watch time per reach after publishing; if it is low, next time earn the next second earlier.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::Partial,
            summary: "Helix returns HTTP 204 for announcements and clip IDs for created clips.".into(),
            fields: vec!["clip_id".into(), "edit_url".into()],
            honest_note: "Chat announcements have no readback impression or click counts.".into(),
        },
    }
}

fn reddit_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "reddit".into(),
        display_name: "Reddit".into(),
        category: "live_community".into(),
        batch: 2,
        notice: Some("New public Reddit Data API access closed on 2026-10-31 under the Responsible Builder Policy. Only legacy pre-approved Client IDs can submit via API; others can copy Markdown and post manually.".into()),
        auth_modes: vec![
            AuthModeDescriptor {
                id: "import_only".into(),
                label: "Copy & Post Manually".into(),
                recommended: true,
                url_kind: UrlKind::Static,
                official_url: REDDIT_BUILDER_POLICY_URL.into(),
                requires_instance_host: false,
                hint: Some("Self-service API app creation has ended. Copy your draft Markdown and submit it directly in your target subreddit.".into()),
                warning: None,
                fields: vec![],
            },
            AuthModeDescriptor {
                id: "oauth2".into(),
                label: "Legacy Approved Client ID".into(),
                recommended: false,
                url_kind: UrlKind::Oauth2Dynamic,
                official_url: REDDIT_APPS_URL.into(),
                requires_instance_host: false,
                hint: Some("For pre-approved legacy installed apps only. Redirect URI: http://127.0.0.1:53682/callback.".into()),
                warning: Some("Reddit closed new public Data API app registrations on 2026-10-31.".into()),
                fields: vec![
                    field("client_id", "Legacy Client ID", false, true, "Pre-approved Client ID", None, false),
                    field("client_secret", "Client Secret (optional)", true, false, "Leave empty for installed apps", None, false),
                ],
            },
        ],
        capabilities: PlatformCapabilities {
            max_length: 40000,
            length_unit: LengthUnit::Chars,
            supports_title: true,
            requires_title: true,
            supports_tags: false,
            supports_target_selector: true,
            target_label: Some("Subreddit".into()),
            supports_draft_mode: false,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Markdown,
            supports_manual_import: true,
            manual_import_url: Some("https://www.reddit.com/submit".into()),
            ..Default::default()
        },
        ai_disclosure: no_platform_ai_rule(),
        strategy: StrategyCard {
            rewrite_guide: "Match the target subreddit's tone, insider vocabulary, and flair rules. Write transparently as a peer sharing work, data, or a question — zero marketing buzzwords or CTA funnels. Include caveats upfront.".into(),
            hook_guide: "Craft a factual, non-clickbait title stating the exact problem, result, or question clearly.".into(),
            link_and_compliance_guide: "New public Data API access is closed (2026-10-31); only legacy approved Client IDs can submit via API. Follow each subreddit's own self-promotion and AI-content rules.".into(),
            preflight_summary: "Title required, subreddit target required, legacy Client ID required for API submit.".into(),
            recommended_formats: vec!["Detailed text discussion (self post)".into(), "Data/case breakdown".into(), "Direct link with context comment".into()],
            auto_adapt_prompt_hint: "Rewrite as a peer-to-peer Reddit post in Markdown with a factual non-clickbait title and no promotional fluff.".into(),
            preflight_rules: vec!["reddit_title_required".into(), "reddit_subreddit_required".into(), "reddit_legacy_api_notice".into(), "reddit_subreddit_rules".into()],
            distribution_model: "community".into(),
            primary_signals: vec!["upvotes".into(), "comments".into(), "subreddit fit".into()],
            signal_guide: "Fit the community first: contribute before promoting, and design for upvotes, comments, subreddit fit.".into(),
            evolve_focus: "Watch upvotes per reach after publishing; if it is low, next time strengthen the opening hook.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::None,
            summary: "Legacy API submit returns only post URL/ID; new public API access is closed.".into(),
            fields: vec![],
            honest_note: "Subreddit rules and API closure prevent generalized metrics collection.".into(),
        },
    }
}

fn threads_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "threads".into(),
        display_name: "Threads".into(),
        category: "social".into(),
        batch: 2,
        notice: Some("Meta requires HTTPS redirect URIs in production (plain http://127.0.0.1 is rejected), so paste a long-lived Threads access token (60 days). Images and videos require a public HTTPS URL. External users require Meta App Review.".into()),
        auth_modes: vec![AuthModeDescriptor {
            id: "access_token".into(),
            label: "Long-Lived Access Token".into(),
            recommended: true,
            url_kind: UrlKind::Static,
            official_url: META_APPS_URL.into(),
            requires_instance_host: false,
            hint: Some("Generate a long-lived Threads user token with threads_basic and threads_content_publish permissions in Meta for Developers.".into()),
            warning: Some("HTTPS redirect needed for browser OAuth; long-lived token paste is the supported local-first mode.".into()),
            fields: vec![
                field("access_token", "Long-lived Access Token", true, true, "THAA...", Some("Stored strictly in your OS Keychain."), false),
            ],
        }],
        capabilities: PlatformCapabilities {
            max_length: 500,
            length_unit: LengthUnit::Chars,
            supports_title: false,
            requires_title: false,
            supports_tags: false,
            supports_target_selector: false,
            target_label: None,
            supports_draft_mode: false,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Plain,
            requires_media: false,
            accepted_media_kinds: vec!["image".into(), "video".into()],
            requires_public_media_url: true,
            requires_client_review_for_public: true,
            requires_https_redirect: true,
            ai_label_api_field: Some("is_made_with_ai".into()),
            ..Default::default()
        },
        ai_disclosure: AiDisclosurePolicy {
            requires_label_or_throttles: true,
            has_api_label_field: true,
            tip_message: Some("Tip: Meta recommends labeling realistic AI-generated media on Threads to avoid reduced reach. We recommend turning this on — it is optional, defaults to off, and never blocks publishing.".into()),
        },
        strategy: StrategyCard {
            rewrite_guide: "Distill one crisp opinion, question, or observation under 500 chars. Strip hashtag stuffing — 1 topic tag beats 5 hashtags. Use conversational phrasing that invites direct disagreement or lived-experience replies.".into(),
            hook_guide: "Lead with the take itself on line 1 (no throat-clearing intro); end with an open, specific question people can answer in one sentence.".into(),
            link_and_compliance_guide: "Image and video containers require a public HTTPS URL (local files cannot be posted directly via standard media container). Optional is_made_with_ai API flag available on container create (never on carousel items).".into(),
            preflight_summary: "Text <= 500 chars, public HTTPS media URL when media is attached, check threads_publishing_limit (250/24h).".into(),
            recommended_formats: vec!["Single punchy take (<= 500 chars)".into(), "Reply chain".into(), "Image + short question".into()],
            auto_adapt_prompt_hint: "Condense into a conversational Threads take under 500 chars leading with the opinion and ending with a one-sentence question.".into(),
            preflight_rules: vec!["threads_text_500".into(), "threads_public_media_url".into(), "threads_carousel_ai_parent_only".into(), "threads_publishing_limit_250".into()],
            distribution_model: "recommendation".into(),
            primary_signals: vec!["replies".into(), "reposts".into(), "likes".into(), "watch time".into()],
            signal_guide: "Open with a clear hook, give viewers a specific reason to pass it on, and earn the next second so replies, reposts, likes can grow.".into(),
            evolve_focus: "Watch replies per reach after publishing; if it is low, next time end with a real question.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::Partial,
            summary: "Threads exposes publishing quota (250/24h) and optional insights with threads_manage_insights.".into(),
            fields: vec!["views".into(), "likes".into(), "replies".into(), "reposts".into()],
            honest_note: "Metrics require the optional threads_manage_insights scope and Meta App Review for external users.".into(),
        },
    }
}

fn instagram_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "instagram".into(),
        display_name: "Instagram".into(),
        category: "photo_video".into(),
        batch: 2,
        notice: Some("Professional (Business/Creator) accounts only. Text-only posts are not supported. Meta requires HTTPS redirect URIs, so paste a long-lived access token. Standard images require a public HTTPS URL; Reels/video support resumable upload via rupload.facebook.com.".into()),
        auth_modes: vec![AuthModeDescriptor {
            id: "access_token".into(),
            label: "Long-Lived Access Token".into(),
            recommended: true,
            url_kind: UrlKind::Static,
            official_url: META_APPS_URL.into(),
            requires_instance_host: false,
            hint: Some("Generate a long-lived token with instagram_business_basic and instagram_business_content_publish (or instagram_basic + instagram_content_publish + pages_show_list for Facebook Login).".into()),
            warning: Some("HTTPS redirect needed for browser OAuth; long-lived token paste is the supported local-first mode.".into()),
            fields: vec![
                field("access_token", "Long-lived Access Token", true, true, "IGAA... or EAA...", Some("Stored strictly in your OS Keychain."), false),
                field("ig_user_id", "Instagram User ID (optional)", false, false, "Auto-detected if omitted", Some("Required if using a token that cannot resolve /me automatically."), false),
            ],
        }],
        capabilities: PlatformCapabilities {
            max_length: 2200,
            length_unit: LengthUnit::Chars,
            supports_title: false,
            requires_title: false,
            supports_tags: false,
            supports_target_selector: true,
            target_label: Some("Instagram Account".into()),
            supports_draft_mode: false,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Plain,
            requires_media: true,
            accepted_media_kinds: vec!["image".into(), "video".into()],
            requires_public_media_url: true,
            requires_client_review_for_public: true,
            requires_https_redirect: true,
            ai_label_api_field: Some("is_ai_generated".into()),
            ..Default::default()
        },
        ai_disclosure: AiDisclosurePolicy {
            requires_label_or_throttles: true,
            has_api_label_field: true,
            tip_message: Some("Tip: Instagram expects disclosure for realistic AI image, video, or audio; unlabeled media may be ineligible for Explore/Reels recommendations. We recommend turning this on — it is optional, defaults to off, and never blocks publishing.".into()),
        },
        strategy: StrategyCard {
            rewrite_guide: "Front-load the core value and searchable keywords in the first 125 chars of the caption (before truncation). Use clean line breaks, 3-5 niche-relevant hashtags, and a natural save/share cue. Never post text-only — pair every caption with a strong visual.".into(),
            hook_guide: "Visual frame 1 carries the hook; caption line 1 reinforces curiosity, payoff, or a clear outcome within 125 chars.".into(),
            link_and_compliance_guide: "Links inside captions are not clickable — direct readers to bio link or DM keyword instead. Standard photo containers require a public HTTPS image_url (Reels/video support resumable upload). Set is_ai_generated explicitly if disclosing realistic AI visuals.".into(),
            preflight_summary: "Media required (no text-only), caption <= 2,200 chars, public HTTPS URL for images, dynamic content_publishing_limit check.".into(),
            recommended_formats: vec!["9:16 Reel".into(), "4:5 educational carousel".into(), "Single high-contrast photo".into()],
            auto_adapt_prompt_hint: "Write an Instagram caption under 2,200 chars with searchable keywords in the first 125 chars and 3-5 niche hashtags.".into(),
            preflight_rules: vec!["instagram_media_required".into(), "instagram_caption_2200".into(), "instagram_public_image_url".into(), "instagram_publishing_limit_dynamic".into()],
            distribution_model: "recommendation".into(),
            primary_signals: vec!["sends per reach".into(), "watch time".into(), "likes per reach".into(), "saves".into()],
            signal_guide: "Open with a clear hook, give viewers a specific reason to pass it on, and earn the next second so sends per reach, watch time, likes per reach can grow.".into(),
            evolve_focus: "Watch sends per reach per reach after publishing; if it is low, next time give one specific person a reason to send it.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::Partial,
            summary: "Instagram Graph API exposes dynamic publishing quota and account/media insights for Professional accounts.".into(),
            fields: vec!["impressions".into(), "reach".into(), "saved".into(), "shares".into()],
            honest_note: "Personal accounts are unsupported; full insights require Meta App Review and Business Verification.".into(),
        },
    }
}

fn facebook_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "facebook".into(),
        display_name: "Facebook Pages".into(),
        category: "social".into(),
        batch: 2,
        notice: Some("Targets Facebook Pages only — personal profiles are not supported via API. Meta requires HTTPS redirect URIs, so paste a long-lived User Token (to load Pages and Page Access Tokens) or a Page Access Token directly. External users require Meta App Review.".into()),
        auth_modes: vec![AuthModeDescriptor {
            id: "access_token".into(),
            label: "Long-Lived Access Token".into(),
            recommended: true,
            url_kind: UrlKind::Static,
            official_url: META_APPS_URL.into(),
            requires_instance_host: false,
            hint: Some("Paste a long-lived User Token with pages_show_list, pages_read_engagement, and pages_manage_posts — or a Page Access Token with Page ID.".into()),
            warning: Some("HTTPS redirect needed for browser OAuth; long-lived token paste is the supported local-first mode.".into()),
            fields: vec![
                field("access_token", "Long-lived User or Page Token", true, true, "EAA...", Some("Stored strictly in your OS Keychain."), false),
                field("page_id", "Page ID (optional)", false, false, "Required only for direct Page tokens", Some("Leave empty if pasting a User Token to list managed Pages."), false),
            ],
        }],
        capabilities: PlatformCapabilities {
            max_length: 63206,
            length_unit: LengthUnit::Chars,
            supports_title: false,
            requires_title: false,
            supports_tags: false,
            supports_target_selector: true,
            target_label: Some("Facebook Page".into()),
            supports_draft_mode: false,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Plain,
            requires_media: false,
            accepted_media_kinds: vec!["image".into(), "video".into()],
            requires_public_media_url: false,
            requires_client_review_for_public: true,
            requires_https_redirect: true,
            ai_label_api_field: Some("is_ai_generated".into()),
            ..Default::default()
        },
        ai_disclosure: AiDisclosurePolicy {
            requires_label_or_throttles: true,
            has_api_label_field: true,
            tip_message: Some("Tip: Facebook Graph API v27.0 supports is_ai_generated after publishing; unlabeled realistic AI media risks reduced recommendation reach. We recommend turning this on — it is optional, defaults to off, and never blocks publishing.".into()),
        },
        strategy: StrategyCard {
            rewrite_guide: "Write warm, clear, community-oriented prose aimed at sparking discussion or practical sharing. Keep paragraphs brief (2-3 lines) even though the API permits 63,206 chars — concise scannable posts (100-400 chars for photos, longer for stories) outperform walls of text.".into(),
            hook_guide: "Open with a relatable scenario, clear community question, or direct benefit summary in line 1.".into(),
            link_and_compliance_guide: "Supports direct local binary multipart/form-data upload for photos and videos, or HTTPS URLs. Avoid engagement-bait phrasing. Graph API v27.0 supports is_ai_generated on POST /{post-id} for self-disclosure of realistic AI media.".into(),
            preflight_summary: "Body <= 63,206 chars, target Facebook Page selected, monitor X-App-Usage and X-Business-Use-Case-Usage headers.".into(),
            recommended_formats: vec!["Native photo + story".into(), "Short native video".into(), "Community discussion prompt".into()],
            auto_adapt_prompt_hint: "Write a warm, scannable Facebook Page post in 2-3 line paragraphs opening with a relatable scenario or question.".into(),
            preflight_rules: vec!["facebook_body_63206".into(), "facebook_page_target_required".into(), "facebook_buc_usage_monitor".into(), "facebook_v27_ai_label_post_update".into()],
            distribution_model: "recommendation".into(),
            primary_signals: vec!["shares".into(), "comments".into(), "watch time".into(), "reactions".into()],
            signal_guide: "Open with a clear hook, give viewers a specific reason to pass it on, and earn the next second so shares, comments, watch time can grow.".into(),
            evolve_focus: "Watch shares per reach after publishing; if it is low, next time sharpen the share reason.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::Partial,
            summary: "Pages API exposes basic usage headers (X-App-Usage / X-Business-Use-Case-Usage) and engagement metrics.".into(),
            fields: vec!["reactions".into(), "comments".into(), "shares".into()],
            honest_note: "Targets Pages only; personal profiles are not accessible via API.".into(),
        },
    }
}

fn youtube_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "youtube".into(),
        display_name: "YouTube".into(),
        category: "photo_video".into(),
        batch: 2,
        notice: Some("Uses Google OAuth 2.0 Desktop + PKCE with resumable local video upload. Default quota bucket is 100 uploads/day/project. Unverified Google OAuth apps show a warning screen and may lock uploads private.".into()),
        auth_modes: vec![AuthModeDescriptor {
            id: "oauth2".into(),
            label: "OAuth 2.0 Desktop + PKCE".into(),
            recommended: true,
            url_kind: UrlKind::Oauth2Dynamic,
            official_url: YOUTUBE_CONSOLE_URL.into(),
            requires_instance_host: false,
            hint: Some("Create a Desktop app OAuth 2.0 Client ID in Google Cloud Console with YouTube Data API v3 enabled and register http://127.0.0.1:53682/callback if prompted.".into()),
            warning: Some("Default daily upload quota is 100 uploads/day/project. Quota Extension is required for higher volume.".into()),
            fields: vec![
                field("client_id", "Client ID", false, true, "xxxx.apps.googleusercontent.com", None, false),
                field("client_secret", "Client Secret (optional)", true, false, "Optional for Google Desktop clients", Some("Stored strictly in your OS Keychain."), false),
            ],
        }],
        capabilities: PlatformCapabilities {
            max_length: 5000,
            length_unit: LengthUnit::Bytes,
            supports_title: true,
            requires_title: true,
            supports_tags: true,
            max_tags: Some(30),
            supports_target_selector: false,
            target_label: None,
            supports_draft_mode: false,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Plain,
            requires_media: true,
            accepted_media_kinds: vec!["video".into()],
            requires_public_media_url: false,
            requires_client_review_for_public: true,
            requires_https_redirect: false,
            ai_label_api_field: Some("status.containsSyntheticMedia".into()),
            ..Default::default()
        },
        ai_disclosure: AiDisclosurePolicy {
            requires_label_or_throttles: true,
            has_api_label_field: true,
            tip_message: Some("We recommend turning this on for realistic altered or synthetic scenes or voices. YouTube sets status.containsSyntheticMedia on upload (write-only via API; verify in YouTube Studio).".into()),
        },
        strategy: StrategyCard {
            rewrite_guide: "Keep titles sharp and curiosity-accurate (<= 100 chars, front-load primary keywords inside 60 chars). Put the hook summary and top link/CTA in the first 2 lines of the description (<= 5,000 UTF-8 bytes), followed by chapter timestamps and 5-15 focused tags (<= 500 chars total).".into(),
            hook_guide: "Align thumbnail visual promise with the first 15 seconds of the video; never over-promise in the title or retention drops immediately.".into(),
            link_and_compliance_guide: "Resumable local binary upload supported. Default daily quota bucket is 100 uploads/day/project. Supports native status.containsSyntheticMedia flag on videos.insert (note: write-only via API — verify in YouTube Studio after upload).".into(),
            preflight_summary: "Video file required, title <= 100 chars, description <= 5,000 UTF-8 bytes, tags total <= 500 chars, privacy status selected.".into(),
            recommended_formats: vec!["16:9 long-form video".into(), "9:16 YouTube Short".into(), "Chaptered tutorial".into()],
            auto_adapt_prompt_hint: "Write a sharp YouTube title under 100 chars and a description under 5,000 UTF-8 bytes with the hook in the first 2 lines, chapter placeholders, and focused tags.".into(),
            preflight_rules: vec!["youtube_video_required".into(), "youtube_title_100".into(), "youtube_description_5000_bytes".into(), "youtube_tags_500_chars".into(), "youtube_privacy_required".into()],
            distribution_model: "recommendation".into(),
            primary_signals: vec!["click-through".into(), "watch time".into(), "likes".into(), "shares".into()],
            signal_guide: "Open with a clear hook, give viewers a specific reason to pass it on, and earn the next second so click-through, watch time, likes can grow.".into(),
            evolve_focus: "Watch click-through per reach after publishing; if it is low, next time make the title and first frame promise clearer.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::Partial,
            summary: "YouTube Data API v3 exposes basic view, like, and comment counts via videos.list.".into(),
            fields: vec!["viewCount".into(), "likeCount".into(), "commentCount".into()],
            honest_note: "status.containsSyntheticMedia is write-only via API and is not echoed back by videos.list.".into(),
        },
    }
}

fn tiktok_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "tiktok".into(),
        display_name: "TikTok".into(),
        category: "photo_video".into(),
        batch: 2,
        notice: Some("Sandbox / Private Only (unaudited): until your TikTok app passes Direct Post Audit, posts are restricted to SELF_ONLY and max 5 unique users per 24h. Uses Login Kit Desktop OAuth 2.0 + Hex PKCE.".into()),
        auth_modes: vec![AuthModeDescriptor {
            id: "oauth2".into(),
            label: "Login Kit Desktop (OAuth 2.0 + Hex PKCE)".into(),
            recommended: true,
            url_kind: UrlKind::Oauth2Dynamic,
            official_url: TIKTOK_DEVELOPERS_URL.into(),
            requires_instance_host: false,
            hint: Some("Create a TikTok Login Kit app with user.info.basic and video.publish scopes and register http://127.0.0.1:53682/callback.".into()),
            warning: Some("Sandbox / Private Only (unaudited): unaudited clients can only post with SELF_ONLY visibility until Direct Post Audit is approved.".into()),
            fields: vec![
                field("client_id", "Client Key", false, true, "Your TikTok client_key", Some("TikTok uses client_key instead of client_id."), false),
                field("client_secret", "Client Secret", true, true, "Your TikTok client_secret", Some("Stored strictly in your OS Keychain."), false),
            ],
        }],
        capabilities: PlatformCapabilities {
            max_length: 2200,
            length_unit: LengthUnit::Utf16Units,
            media_caption_limit: Some(4000),
            supports_title: false,
            requires_title: false,
            supports_tags: false,
            supports_target_selector: false,
            target_label: None,
            supports_draft_mode: false,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Plain,
            supports_permission_probe: true,
            requires_media: true,
            accepted_media_kinds: vec!["video".into(), "image".into()],
            requires_public_media_url: false,
            requires_client_review_for_public: true,
            requires_https_redirect: false,
            ai_label_api_field: Some("is_aigc".into()),
            ..Default::default()
        },
        ai_disclosure: AiDisclosurePolicy {
            requires_label_or_throttles: true,
            has_api_label_field: true,
            tip_message: Some("We recommend turning this on for realistic AI-generated media. TikTok attaches a Creator labeled as AI-generated notice via is_aigc.".into()),
        },
        strategy: StrategyCard {
            rewrite_guide: "Write concise, punchy captions (<= 2,200 UTF-16 units) with natural search keywords people actually type, plus 3-5 targeted tags. For Photo Mode, keep descriptions scannable and swipe-worthy (<= 4,000 chars).".into(),
            hook_guide: "Frame the payoff or visual tension in the first 2 seconds; caption line 1 teases the outcome without spoiling the climax.".into(),
            link_and_compliance_guide: "Direct Post Audit rules: UI must call creator_info/query, show creator nickname, and require an explicit privacy selector with no pre-selected default. Unaudited clients can only post SELF_ONLY. Supports native is_aigc flag and local chunked FILE_UPLOAD.".into(),
            preflight_summary: "Video or photo required, caption <= 2,200 UTF-16 units (photo <= 4,000), explicit privacy_level with no default, creator_info fetched before init.".into(),
            recommended_formats: vec!["9:16 short video (15-60s)".into(), "Multi-slide Photo Mode carousel".into()],
            auto_adapt_prompt_hint: "Write a punchy TikTok caption under 2,200 UTF-16 units with search keywords and 3-5 targeted hashtags.".into(),
            preflight_rules: vec!["tiktok_media_required".into(), "tiktok_caption_2200_utf16".into(), "tiktok_explicit_privacy_required".into(), "tiktok_creator_info_required".into(), "tiktok_warn_self_only_unaudited".into()],
            distribution_model: "recommendation".into(),
            primary_signals: vec!["completion and rewatch".into(), "shares".into(), "comments".into(), "likes".into()],
            signal_guide: "Open with a clear hook, give viewers a specific reason to pass it on, and earn the next second so completion and rewatch, shares, comments can grow.".into(),
            evolve_focus: "Watch completion and rewatch per reach after publishing; if it is low, next time tighten the opening and add a rewatch payoff.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::Partial,
            summary: "Creator info query exposes posting limits, privacy options, and interaction defaults.".into(),
            fields: vec!["privacy_level_options".into(), "max_video_post_duration_sec".into()],
            honest_note: "Unaudited clients are restricted to SELF_ONLY and max 5 unique users/24h. Posting caps apply (~15 posts/day/creator).".into(),
        },
    }
}

fn soundcloud_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "soundcloud".into(),
        display_name: "SoundCloud".into(),
        category: "design_audio".into(),
        batch: 2,
        notice: Some("SoundCloud Artist Pro required to register an API app. Uses OAuth 2.1 + PKCE with Authorization: OAuth header and single-use rotating refresh tokens.".into()),
        auth_modes: vec![AuthModeDescriptor {
            id: "oauth2".into(),
            label: "OAuth 2.1 + PKCE".into(),
            recommended: true,
            url_kind: UrlKind::Oauth2Dynamic,
            official_url: SOUNDCLOUD_APPS_URL.into(),
            requires_instance_host: false,
            hint: Some("Register an app on soundcloud.com/you/apps with callback URI http://127.0.0.1:53682/callback.".into()),
            warning: Some("SoundCloud Artist Pro required to register an API app. Refresh tokens are single-use and rotated automatically.".into()),
            fields: vec![
                field("client_id", "Client ID", false, true, "Your SoundCloud client_id", None, false),
                field("client_secret", "Client Secret (optional)", true, false, "Optional for confidential apps", Some("Stored strictly in your OS Keychain."), false),
            ],
        }],
        capabilities: PlatformCapabilities {
            max_length: 4000,
            length_unit: LengthUnit::Chars,
            supports_title: true,
            requires_title: true,
            supports_tags: true,
            max_tags: Some(30),
            supports_target_selector: false,
            target_label: None,
            supports_draft_mode: false,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Plain,
            requires_media: true,
            accepted_media_kinds: vec!["audio".into()],
            requires_public_media_url: false,
            requires_client_review_for_public: false,
            requires_https_redirect: false,
            ai_label_api_field: None,
            ..Default::default()
        },
        ai_disclosure: no_platform_ai_rule(),
        strategy: StrategyCard {
            rewrite_guide: "Write a clear track title (<= 255 chars), concise story/credits/BPM/gear description (<= 4,000 chars), and accurate primary genre + mood tags so algorithmic stations match the right listeners.".into(),
            hook_guide: "Put your cleanest, most representative sound or mood right in the first 15 seconds — listeners drop off before slow ambient intros.".into(),
            link_and_compliance_guide: "Self-service API app creation requires SoundCloud Artist Pro. Supports direct audio upload up to 4 GB / 24h. No API AI label field — SoundCloud policy bans deceptive human labeling or unauthorized voice cloning; consider adding EU AI Act Art. 50(4) disclosure in description when applicable.".into(),
            preflight_summary: "Supported audio file required (AIFF/WAV/FLAC/OGG/MP2/MP3/AAC/AMR/WMA), <= 4 GB, title <= 255 chars, description <= 4,000 chars.".into(),
            recommended_formats: vec!["Original audio track (WAV/FLAC/MP3)".into(), "Podcast/voice episode".into(), "Demo/remix with rights proof".into()],
            auto_adapt_prompt_hint: "Write a SoundCloud track title under 255 chars and a description under 4,000 chars with credits, genre, and mood tags.".into(),
            preflight_rules: vec!["soundcloud_audio_required".into(), "soundcloud_file_4gb_limit".into(), "soundcloud_title_255".into(), "soundcloud_description_4000".into(), "soundcloud_genre_tags_recommended".into()],
            distribution_model: "recommendation".into(),
            primary_signals: vec!["plays".into(), "completion".into(), "reposts".into(), "likes".into()],
            signal_guide: "Open with a clear hook, give viewers a specific reason to pass it on, and earn the next second so plays, completion, reposts can grow.".into(),
            evolve_focus: "Watch plays per reach after publishing; if it is low, next time strengthen the opening hook.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::Partial,
            summary: "Tracks API exposes basic playback, likes, reposts, and timed comment counts.".into(),
            fields: vec!["playback_count".into(), "favoritings_count".into(), "comment_count".into()],
            honest_note: "Requires SoundCloud Artist Pro for API app registration; no native API AI label field exists.".into(),
        },
    }
}

fn cac_ai_disclosure_policy() -> AiDisclosurePolicy {
    AiDisclosurePolicy {
        requires_label_or_throttles: true,
        has_api_label_field: false,
        tip_message: Some(
            "Recommended: enable this platform's AI-generated content label before publishing realistic AI media to comply with domestic AI labeling rules and avoid distribution throttling."
                .into(),
        ),
    }
}

fn wechatmp_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "wechatmp".into(),
        display_name: "WeChat Official Account".into(),
        category: "blog".into(),
        batch: 3,
        notice: Some(
            "Direct Draft Box API requires BYO AppID/AppSecret and an allowlisted egress IP (errcode 40164). Mass push to subscriber chat lists still requires admin QR confirmation in WeChat MP."
                .into(),
        ),
        auth_modes: vec![
            AuthModeDescriptor {
                id: "app_credentials".into(),
                label: "AppID & AppSecret".into(),
                recommended: true,
                url_kind: UrlKind::Static,
                official_url: WECHATMP_PORTAL_URL.into(),
                requires_instance_host: false,
                hint: Some(
                    "Find AppID and AppSecret under Settings & Development > Basic Configuration in WeChat MP. Add your current public IP to the IP whitelist."
                        .into(),
                ),
                warning: Some(
                    "FreePublish (optional) publishes to your profile page only — it does not trigger subscriber chat-list mass notifications."
                        .into(),
                ),
                fields: vec![
                    AuthFieldDescriptor {
                        key: "app_id".into(),
                        label: "AppID".into(),
                        secret: false,
                        required: true,
                        placeholder: "wx1234567890abcdef".into(),
                        help: Some("Official Account AppID.".into()),
                        advanced: false,
                    },
                    AuthFieldDescriptor {
                        key: "app_secret".into(),
                        label: "AppSecret".into(),
                        secret: true,
                        required: true,
                        placeholder: "Enter AppSecret".into(),
                        help: Some("Stored securely in the OS Keychain.".into()),
                        advanced: false,
                    },
                    AuthFieldDescriptor {
                        key: "default_author".into(),
                        label: "Default Author (optional)".into(),
                        secret: false,
                        required: false,
                        placeholder: "Your name or studio".into(),
                        help: Some("Optional author shown on WeChat MP drafts.".into()),
                        advanced: false,
                    },
                ],
            },
            AuthModeDescriptor {
                id: "import_only".into(),
                label: "Creator Studio Export".into(),
                recommended: false,
                url_kind: UrlKind::Static,
                official_url: WECHATMP_PORTAL_URL.into(),
                requires_instance_host: false,
                hint: Some(
                    "No static egress IP? Copy inline-styled HTML and paste directly into WeChat MP."
                        .into(),
                ),
                warning: None,
                fields: vec![],
            },
        ],
        capabilities: PlatformCapabilities {
            max_length: 20_000,
            length_unit: LengthUnit::Chars,
            media_caption_limit: None,
            max_tags: None,
            supports_title: true,
            requires_title: true,
            supports_tags: false,
            supports_target_selector: false,
            target_label: None,
            supports_draft_mode: true,
            default_publish_mode: "draft".into(),
            content_format: ContentFormat::Html,
            supports_manual_import: true,
            manual_import_url: Some(WECHATMP_PORTAL_URL.into()),
            supports_test_draft: true,
            supports_permission_probe: false,
            supports_dynamic_limit: false,
            requires_media: false,
            accepted_media_kinds: vec!["image".into()],
            requires_public_media_url: false,
            requires_client_review_for_public: false,
            requires_https_redirect: false,
            ai_label_api_field: None,
        },
        ai_disclosure: cac_ai_disclosure_policy(),
        strategy: StrategyCard {
            rewrite_guide: "Structure long-form essays into scannable 3-5 line mobile paragraphs with clear section subheadings and a concise summary box; WeChat readers scan inside chat sessions.".into(),
            hook_guide: "Lead with a 12-28 character curiosity- or value-driven title paired with a clean 2.35:1 cover image; open the first 120 characters with the core tension because it doubles as the card digest.".into(),
            link_and_compliance_guide: "Non-verified accounts cannot insert clickable external URLs in body text — use Read More (content_source_url) or reference links at the bottom; follow WeChat original-content and CAC AI-media declaration rules.".into(),
            preflight_summary: "Title <= 64 chars, digest <= 120 chars, cover image attached for Draft Box, inline HTML styles only, and egress IP allowlisted.".into(),
            recommended_formats: vec!["Long-form HTML essay (news)".into(), "Image-text post (newspic)".into(), "Tutorial with summary box".into()],
            auto_adapt_prompt_hint: "Format as a WeChat Official Account article with a crisp title (<= 64 chars), 120-char digest, short 3-5 line mobile paragraphs, and clean subheadings.".into(),
            preflight_rules: vec!["wechatmp_title_64".into(), "wechatmp_digest_120".into(), "wechatmp_cover_image_for_draft".into(), "wechatmp_inline_html".into(), "wechatmp_ip_whitelist".into()],
            distribution_model: "subscription".into(),
            primary_signals: vec!["forwards".into(), "reading completion".into(), "likes".into(), "saves".into()],
            signal_guide: "Serve subscribers first: a subject or title worth opening, then depth that earns forwards, reading completion, likes.".into(),
            evolve_focus: "Watch forwards per reach after publishing; if it is low, next time sharpen the forward reason.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::Partial,
            summary: "Verified accounts expose article summary stats via datacube/getarticlesummary.".into(),
            fields: vec!["int_page_read_user".into(), "share_user".into(), "add_to_fav_user".into()],
            honest_note: "Personal unverified accounts do not expose metrics APIs; Studio Export mode records handoffs only.".into(),
        },
    }
}

fn weibo_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "weibo".into(),
        display_name: "Weibo".into(),
        category: "microblog".into(),
        batch: 3,
        notice: Some(
            "Creator Studio Export is recommended for personal accounts. Optional OAuth 2.0 API (statuses/share.json) requires an approved Safe Domain URL and truncates/rejects posts over 140 characters."
                .into(),
        ),
        auth_modes: vec![
            AuthModeDescriptor {
                id: "import_only".into(),
                label: "Creator Studio Export".into(),
                recommended: true,
                url_kind: UrlKind::Static,
                official_url: WEIBO_WEB_URL.into(),
                requires_instance_host: false,
                hint: Some(
                    "Copy formatted post text and hashtags, then publish directly on weibo.com."
                        .into(),
                ),
                warning: None,
                fields: vec![],
            },
            AuthModeDescriptor {
                id: "oauth2".into(),
                label: "OAuth 2.0 API (Safe Domain)".into(),
                recommended: false,
                url_kind: UrlKind::Oauth2Dynamic,
                official_url: WEIBO_OPEN_URL.into(),
                requires_instance_host: false,
                hint: Some(
                    "Use a manual HTTPS authorization code exchange. Every share.json post must include a link under your app's verified Safe Domain."
                        .into(),
                ),
                warning: Some(
                    "API statuses/share.json enforces a 140-character limit and restricts #topic# syntax."
                        .into(),
                ),
                fields: vec![
                    AuthFieldDescriptor {
                        key: "client_id".into(),
                        label: "App Key".into(),
                        secret: false,
                        required: true,
                        placeholder: "Weibo App Key".into(),
                        help: None,
                        advanced: false,
                    },
                    AuthFieldDescriptor {
                        key: "client_secret".into(),
                        label: "App Secret".into(),
                        secret: true,
                        required: true,
                        placeholder: "Weibo App Secret".into(),
                        help: None,
                        advanced: false,
                    },
                    AuthFieldDescriptor {
                        key: "redirect_uri".into(),
                        label: "HTTPS Redirect URI".into(),
                        secret: false,
                        required: true,
                        placeholder: "https://your-domain.example/weibo/callback".into(),
                        help: Some("Must match your app's registered callback URL.".into()),
                        advanced: false,
                    },
                    AuthFieldDescriptor {
                        key: "safe_domain_url".into(),
                        label: "Safe Domain URL".into(),
                        secret: false,
                        required: true,
                        placeholder: "https://your-safe-domain.example/".into(),
                        help: Some("Required by Weibo statuses/share.json.".into()),
                        advanced: false,
                    },
                    AuthFieldDescriptor {
                        key: "code".into(),
                        label: "Authorization Code".into(),
                        secret: true,
                        required: false,
                        placeholder: "Paste the code returned to your HTTPS redirect URI".into(),
                        help: Some("Paste after clicking Authorize in your browser.".into()),
                        advanced: false,
                    },
                ],
            },
        ],
        capabilities: PlatformCapabilities {
            max_length: 2000,
            length_unit: LengthUnit::Chars,
            media_caption_limit: None,
            max_tags: Some(3),
            supports_title: false,
            requires_title: false,
            supports_tags: true,
            supports_target_selector: false,
            target_label: None,
            supports_draft_mode: false,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Plain,
            supports_manual_import: true,
            manual_import_url: Some(WEIBO_WEB_URL.into()),
            supports_test_draft: false,
            supports_permission_probe: false,
            supports_dynamic_limit: false,
            requires_media: false,
            accepted_media_kinds: vec!["image".into()],
            requires_public_media_url: false,
            requires_client_review_for_public: false,
            requires_https_redirect: true,
            ai_label_api_field: None,
        },
        ai_disclosure: cac_ai_disclosure_policy(),
        strategy: StrategyCard {
            rewrite_guide: "Front-load a sharp viewpoint or breaking insight in the first 2 lines before Weibo's Expand fold; pair with 1-9 cohesive images (9-grid or 3-grid) for higher feed dwell time.".into(),
            hook_guide: "Anchor to 1-2 active #Topic# hashtags (in web Studio) and ask a polarizing or experience-sharing question to spark early comment velocity within the first 30 minutes.".into(),
            link_and_compliance_guide: "External non-Weibo links trigger interstitial warnings and reduce organic reach; place links in the first comment or use Safe Domain cards; avoid aggressive promotional keywords.".into(),
            preflight_summary: "Check 140-char fold (strict for API share.json), verify Safe Domain URL if using OAuth API, limit #Topic# tags to <= 3, and verify image count.".into(),
            recommended_formats: vec!["Short opinion post".into(), "3- or 9-image thread card".into(), "Topic-anchored update".into()],
            auto_adapt_prompt_hint: "Write a punchy Weibo post that hooks in the first 2 lines (under 140 chars if using API share.json), with up to 2 #Topic# tags and an engaging question.".into(),
            preflight_rules: vec!["weibo_140_char_fold".into(), "weibo_safe_domain_url".into(), "weibo_max_3_tags".into(), "weibo_image_check".into()],
            distribution_model: "recommendation".into(),
            primary_signals: vec!["reposts".into(), "comments".into(), "likes".into(), "topic fit".into()],
            signal_guide: "Open with a clear hook, give viewers a specific reason to pass it on, and earn the next second so reposts, comments, likes can grow.".into(),
            evolve_focus: "Watch reposts per reach after publishing; if it is low, next time strengthen the opening hook.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::None,
            summary: "No general personal metrics API is exposed.".into(),
            fields: vec![],
            honest_note: "Track engagement directly inside Weibo Creator Center.".into(),
        },
    }
}

fn kuaishou_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "kuaishou".into(),
        display_name: "Kuaishou".into(),
        category: "video".into(),
        batch: 3,
        notice: Some(
            "Creator Studio Export is recommended for personal creators. Optional Open Platform OAuth 2.0 (user_video_publish) requires app review and a public HTTPS redirect URI."
                .into(),
        ),
        auth_modes: vec![
            AuthModeDescriptor {
                id: "import_only".into(),
                label: "Creator Studio Export".into(),
                recommended: true,
                url_kind: UrlKind::Static,
                official_url: KUAISHOU_CREATOR_URL.into(),
                requires_instance_host: false,
                hint: Some(
                    "Copy caption and hashtags, copy your local video path, and upload in Kuaishou Creator Studio."
                        .into(),
                ),
                warning: None,
                fields: vec![],
            },
            AuthModeDescriptor {
                id: "oauth2".into(),
                label: "OAuth 2.0 API (Approved App)".into(),
                recommended: false,
                url_kind: UrlKind::Oauth2Dynamic,
                official_url: KUAISHOU_OPEN_URL.into(),
                requires_instance_host: false,
                hint: Some(
                    "Uses manual HTTPS authorization code exchange with Kuaishou's app_id parameter."
                        .into(),
                ),
                warning: Some(
                    "user_video_publish scope requires Kuaishou Open Platform app review."
                        .into(),
                ),
                fields: vec![
                    AuthFieldDescriptor {
                        key: "app_id".into(),
                        label: "App ID (app_id)".into(),
                        secret: false,
                        required: true,
                        placeholder: "Kuaishou app_id".into(),
                        help: None,
                        advanced: false,
                    },
                    AuthFieldDescriptor {
                        key: "app_secret".into(),
                        label: "App Secret".into(),
                        secret: true,
                        required: true,
                        placeholder: "Kuaishou app_secret".into(),
                        help: None,
                        advanced: false,
                    },
                    AuthFieldDescriptor {
                        key: "redirect_uri".into(),
                        label: "HTTPS Redirect URI".into(),
                        secret: false,
                        required: true,
                        placeholder: "https://your-domain.example/kuaishou/callback".into(),
                        help: Some("Must match your approved app callback URL.".into()),
                        advanced: false,
                    },
                    AuthFieldDescriptor {
                        key: "code".into(),
                        label: "Authorization Code".into(),
                        secret: true,
                        required: false,
                        placeholder: "Paste the code returned to your HTTPS redirect URI".into(),
                        help: Some("Paste after authorizing in your browser.".into()),
                        advanced: false,
                    },
                ],
            },
        ],
        capabilities: PlatformCapabilities {
            max_length: 500,
            length_unit: LengthUnit::Chars,
            media_caption_limit: None,
            max_tags: Some(5),
            supports_title: false,
            requires_title: false,
            supports_tags: true,
            supports_target_selector: false,
            target_label: None,
            supports_draft_mode: false,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Plain,
            supports_manual_import: true,
            manual_import_url: Some(KUAISHOU_CREATOR_URL.into()),
            supports_test_draft: false,
            supports_permission_probe: false,
            supports_dynamic_limit: false,
            requires_media: true,
            accepted_media_kinds: vec!["video".into()],
            requires_public_media_url: false,
            requires_client_review_for_public: true,
            requires_https_redirect: true,
            ai_label_api_field: None,
        },
        ai_disclosure: cac_ai_disclosure_policy(),
        strategy: StrategyCard {
            rewrite_guide: "Use direct, conversational, grounded language that speaks to everyday utility or authentic behind-the-scenes craft — Kuaishou's fairness-weighted trust graph rewards relatability over polished ad copy.".into(),
            hook_guide: "Deliver visual payoff or spoken hook in the first 2 seconds and design a high-contrast vertical cover with 4-8 bold words readable in the double-column discovery grid.".into(),
            link_and_compliance_guide: "Avoid third-party contact handles or off-platform funnel prompts in captions/subtitles; toggle Kuaishou's native AI synthesis label for realistic AI video/audio.".into(),
            preflight_summary: "Confirm vertical MP4/MOV video attached, caption <= 500 chars, <= 5 # hashtags, cover frame planned, and AI label reminder checked if realistic AI media.".into(),
            recommended_formats: vec!["Vertical short video (MP4/MOV)".into(), "Authentic behind-the-scenes clip".into(), "Everyday utility demo".into()],
            auto_adapt_prompt_hint: "Write a direct, conversational Kuaishou caption under 500 chars with up to 5 #hashtags and zero off-platform contact prompts.".into(),
            preflight_rules: vec!["kuaishou_video_required".into(), "kuaishou_caption_500".into(), "kuaishou_max_5_tags".into(), "kuaishou_ai_label_reminder".into()],
            distribution_model: "recommendation".into(),
            primary_signals: vec!["completion".into(), "comments".into(), "likes".into(), "follows".into()],
            signal_guide: "Open with a clear hook, give viewers a specific reason to pass it on, and earn the next second so completion, comments, likes can grow.".into(),
            evolve_focus: "Watch completion per reach after publishing; if it is low, next time tighten the opening and cut dead seconds.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::Partial,
            summary: "Approved Open Platform OAuth apps can read basic video counts.".into(),
            fields: vec!["view_count".into(), "like_count".into(), "comment_count".into()],
            honest_note: "Studio Export mode does not fetch analytics; view stats inside Kuaishou Creator Studio.".into(),
        },
    }
}

fn bilibili_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "bilibili".into(),
        display_name: "Bilibili".into(),
        category: "video".into(),
        batch: 3,
        notice: Some(
            "Creator Studio Export is recommended for personal creators. Optional Open Platform OAuth 2.0 (arcopen) requires Enterprise developer verification and a public HTTPS redirect URI."
                .into(),
        ),
        auth_modes: vec![
            AuthModeDescriptor {
                id: "import_only".into(),
                label: "Creator Studio Export".into(),
                recommended: true,
                url_kind: UrlKind::Static,
                official_url: BILIBILI_CREATOR_URL.into(),
                requires_instance_host: false,
                hint: Some(
                    "Copy title, description, and tags, copy your local video path, and upload in Bilibili Creator Center."
                        .into(),
                ),
                warning: None,
                fields: vec![],
            },
            AuthModeDescriptor {
                id: "oauth2".into(),
                label: "OAuth 2.0 API (Enterprise arcopen)".into(),
                recommended: false,
                url_kind: UrlKind::Oauth2Dynamic,
                official_url: BILIBILI_OPEN_URL.into(),
                requires_instance_host: false,
                hint: Some(
                    "Uses manual HTTPS authorization code exchange for Bilibili Open Platform arcopen video submission."
                        .into(),
                ),
                warning: Some(
                    "Enterprise developer verification is required for arcopen video submission APIs. Personal accounts cannot self-issue keys."
                        .into(),
                ),
                fields: vec![
                    AuthFieldDescriptor {
                        key: "client_id".into(),
                        label: "Client ID".into(),
                        secret: false,
                        required: true,
                        placeholder: "Bilibili Open Platform client_id".into(),
                        help: None,
                        advanced: false,
                    },
                    AuthFieldDescriptor {
                        key: "client_secret".into(),
                        label: "Client Secret".into(),
                        secret: true,
                        required: true,
                        placeholder: "Bilibili Open Platform client_secret".into(),
                        help: None,
                        advanced: false,
                    },
                    AuthFieldDescriptor {
                        key: "redirect_uri".into(),
                        label: "HTTPS Redirect URI".into(),
                        secret: false,
                        required: true,
                        placeholder: "https://your-domain.example/bilibili/callback".into(),
                        help: Some("Must match your registered enterprise callback URL.".into()),
                        advanced: false,
                    },
                    AuthFieldDescriptor {
                        key: "code".into(),
                        label: "Authorization Code".into(),
                        secret: true,
                        required: false,
                        placeholder: "Paste the code returned to your HTTPS redirect URI".into(),
                        help: Some("Paste after authorizing in your browser.".into()),
                        advanced: false,
                    },
                ],
            },
        ],
        capabilities: PlatformCapabilities {
            max_length: 2000,
            length_unit: LengthUnit::Chars,
            media_caption_limit: None,
            max_tags: Some(10),
            supports_title: true,
            requires_title: true,
            supports_tags: true,
            supports_target_selector: false,
            target_label: None,
            supports_draft_mode: false,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Plain,
            supports_manual_import: true,
            manual_import_url: Some(BILIBILI_CREATOR_URL.into()),
            supports_test_draft: false,
            supports_permission_probe: false,
            supports_dynamic_limit: false,
            requires_media: true,
            accepted_media_kinds: vec!["video".into()],
            requires_public_media_url: false,
            requires_client_review_for_public: true,
            requires_https_redirect: true,
            ai_label_api_field: None,
        },
        ai_disclosure: cac_ai_disclosure_policy(),
        strategy: StrategyCard {
            rewrite_guide: "Write an information-dense description with chapter timestamps (00:00), source references, and a clear value promise; Bilibili rewards high completion rate, coins, favorites, and bullet-comment density.".into(),
            hook_guide: "Pair a crisp 16:9 thumbnail (clean focal subject + 1 short punchline) with an <= 80-char title that signals concrete depth or novelty without clickbait backlash.".into(),
            link_and_compliance_guide: "Never include unapproved commercial links in description (follow official sponsorship and pinned-comment rules); declare AI-generated video/voice in Creator Center self-declaration.".into(),
            preflight_summary: "Verify title <= 80 chars, description <= 2,000 chars, 3-10 precise partition tags, 16:9 video file ready, and copyright/repost flag noted.".into(),
            recommended_formats: vec!["16:9 deep-dive video".into(), "Tutorial with chapter timestamps".into(), "Documentary / breakdown essay".into()],
            auto_adapt_prompt_hint: "Write an <= 80-char Bilibili title, an information-dense description under 2,000 chars with 00:00 chapter timestamps, and 3-10 precise tags.".into(),
            preflight_rules: vec!["bilibili_video_required".into(), "bilibili_title_80".into(), "bilibili_description_2000".into(), "bilibili_max_10_tags".into()],
            distribution_model: "recommendation".into(),
            primary_signals: vec!["completion".into(), "comments".into(), "favorites".into(), "likes".into()],
            signal_guide: "Open with a clear hook, give viewers a specific reason to pass it on, and earn the next second so completion, comments, favorites can grow.".into(),
            evolve_focus: "Watch completion per reach after publishing; if it is low, next time tighten the opening and cut dead seconds.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::None,
            summary: "No metrics fetched automatically.".into(),
            fields: vec![],
            honest_note: "Track views, completion rate, coins, and favorites in Bilibili Creator Center.".into(),
        },
    }
}

fn douyin_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "douyin".into(),
        display_name: "Douyin".into(),
        category: "video".into(),
        batch: 3,
        notice: Some(
            "Creator Studio Export is recommended for personal and commercial creators. Direct API publishing (video.create.bind) is restricted solely to government and public-institution web apps."
                .into(),
        ),
        auth_modes: vec![
            AuthModeDescriptor {
                id: "import_only".into(),
                label: "Creator Studio Export".into(),
                recommended: true,
                url_kind: UrlKind::Static,
                official_url: DOUYIN_CREATOR_URL.into(),
                requires_instance_host: false,
                hint: Some(
                    "Copy caption and hashtags, copy your local video or image path, and upload in Douyin Creator Studio."
                        .into(),
                ),
                warning: None,
                fields: vec![],
            },
            AuthModeDescriptor {
                id: "oauth2".into(),
                label: "OAuth 2.0 API (Institutional Only)".into(),
                recommended: false,
                url_kind: UrlKind::Oauth2Dynamic,
                official_url: DOUYIN_OPEN_URL.into(),
                requires_instance_host: false,
                hint: Some(
                    "Uses manual HTTPS authorization code exchange with Douyin's client_key parameter."
                        .into(),
                ),
                warning: Some(
                    "Restricted strictly to approved government and public-institution web apps. Personal and standard commercial apps are ineligible for video.create.bind."
                        .into(),
                ),
                fields: vec![
                    AuthFieldDescriptor {
                        key: "client_key".into(),
                        label: "Client Key (client_key)".into(),
                        secret: false,
                        required: true,
                        placeholder: "Douyin client_key".into(),
                        help: None,
                        advanced: false,
                    },
                    AuthFieldDescriptor {
                        key: "client_secret".into(),
                        label: "Client Secret".into(),
                        secret: true,
                        required: true,
                        placeholder: "Douyin client_secret".into(),
                        help: None,
                        advanced: false,
                    },
                    AuthFieldDescriptor {
                        key: "redirect_uri".into(),
                        label: "HTTPS Redirect URI".into(),
                        secret: false,
                        required: true,
                        placeholder: "https://your-domain.example/douyin/callback".into(),
                        help: Some("Must match your approved institutional callback URL.".into()),
                        advanced: false,
                    },
                    AuthFieldDescriptor {
                        key: "code".into(),
                        label: "Authorization Code".into(),
                        secret: true,
                        required: false,
                        placeholder: "Paste the code returned to your HTTPS redirect URI".into(),
                        help: Some("Paste after authorizing in your browser.".into()),
                        advanced: false,
                    },
                ],
            },
        ],
        capabilities: PlatformCapabilities {
            max_length: 1000,
            length_unit: LengthUnit::Chars,
            media_caption_limit: None,
            max_tags: Some(5),
            supports_title: true,
            requires_title: false,
            supports_tags: true,
            supports_target_selector: false,
            target_label: None,
            supports_draft_mode: false,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Plain,
            supports_manual_import: true,
            manual_import_url: Some(DOUYIN_CREATOR_URL.into()),
            supports_test_draft: false,
            supports_permission_probe: false,
            supports_dynamic_limit: false,
            requires_media: true,
            accepted_media_kinds: vec!["video".into(), "image".into()],
            requires_public_media_url: false,
            requires_client_review_for_public: true,
            requires_https_redirect: true,
            ai_label_api_field: None,
        },
        ai_disclosure: cac_ai_disclosure_policy(),
        strategy: StrategyCard {
            rewrite_guide: "Keep captions punchy (50-150 chars) with a search-friendly keyword phrase and 1-5 targeted # hashtags; Douyin's multi-tier traffic pool optimizes for first-3s retention, full completion, rewatch rate, and search intent.".into(),
            hook_guide: "Open with an immediate pattern-interrupt visual or contrarian claim in the first 1.5-3 seconds and place large safe-zone subtitles above the bottom UI overlay.".into(),
            link_and_compliance_guide: "Strictly avoid off-platform funnel cues (contact IDs, QR codes, external URLs) in captions or frames; enable Douyin's mandatory AI-generated content label for realistic AI visuals or voices.".into(),
            preflight_summary: "Verify vertical 9:16 video <= 15 min / <= 4 GB (or image-carousel assets), title <= 30 chars, caption <= 1,000 chars, <= 5 hashtags, and zero off-platform contact strings.".into(),
            recommended_formats: vec!["Vertical 9:16 short video".into(), "Swipeable image carousel".into(), "Search-friendly explainer clip".into()],
            auto_adapt_prompt_hint: "Write a punchy Douyin caption (50-150 chars preferred, max 1,000 chars), optional <= 30-char title, and 1-5 topic #hashtags with zero off-platform redirects.".into(),
            preflight_rules: vec!["douyin_media_required".into(), "douyin_title_30".into(), "douyin_caption_1000".into(), "douyin_max_5_tags".into()],
            distribution_model: "recommendation".into(),
            primary_signals: vec!["completion and rewatch".into(), "shares".into(), "comments".into(), "likes".into()],
            signal_guide: "Open with a clear hook, give viewers a specific reason to pass it on, and earn the next second so completion and rewatch, shares, comments can grow.".into(),
            evolve_focus: "Watch completion and rewatch per reach after publishing; if it is low, next time tighten the opening and add a rewatch payoff.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::None,
            summary: "No metrics fetched automatically.".into(),
            fields: vec![],
            honest_note: "Track completion rate, 3s hold, and search traffic inside Douyin Creator Studio.".into(),
        },
    }
}

fn toutiao_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "toutiao".into(),
        display_name: "Toutiao".into(),
        category: "blog".into(),
        batch: 3,
        notice: Some(
            "Toutiao has no official publishing API for articles or micro-posts. Use Creator Studio Export to preflight, copy, and publish in Toutiao Creator Studio."
                .into(),
        ),
        auth_modes: vec![AuthModeDescriptor {
            id: "import_only".into(),
            label: "Creator Studio Export".into(),
            recommended: true,
            url_kind: UrlKind::Static,
            official_url: TOUTIAO_CREATOR_URL.into(),
            requires_instance_host: false,
            hint: Some(
                "Copy formatted Markdown article or micro-post and publish directly in Toutiao Creator Studio."
                    .into(),
            ),
            warning: None,
            fields: vec![],
        }],
        capabilities: PlatformCapabilities {
            max_length: 30_000,
            length_unit: LengthUnit::Chars,
            media_caption_limit: None,
            max_tags: Some(5),
            supports_title: true,
            requires_title: false,
            supports_tags: true,
            supports_target_selector: false,
            target_label: None,
            supports_draft_mode: false,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Markdown,
            supports_manual_import: true,
            manual_import_url: Some(TOUTIAO_CREATOR_URL.into()),
            supports_test_draft: false,
            supports_permission_probe: false,
            supports_dynamic_limit: false,
            requires_media: false,
            accepted_media_kinds: vec!["image".into()],
            requires_public_media_url: false,
            requires_client_review_for_public: false,
            requires_https_redirect: false,
            ai_label_api_field: None,
        },
        ai_disclosure: cac_ai_disclosure_policy(),
        strategy: StrategyCard {
            rewrite_guide: "Use clear inverted-pyramid storytelling with short mobile paragraphs and concrete numbers or examples; Toutiao's interest-graph feed rewards high CTR paired with sustained reading depth.".into(),
            hook_guide: "Craft a 15-30 character title with explicit subject plus conflict or outcome (avoid vague literary titles) and attach 1 or 3 crisp horizontal cover images (3-image layout lifts mobile feed CTR).".into(),
            link_and_compliance_guide: "External URLs are stripped or penalized; avoid exaggerated health or finance claims and declare AI-assisted realistic images in Toutiao's publish drawer.".into(),
            preflight_summary: "Verify title 5-30 chars, clean Markdown structure, 1 or 3 horizontal cover images prepared, and zero external redirect links.".into(),
            recommended_formats: vec!["Inverted-pyramid article".into(), "3-image horizontal feed post".into(), "Micro-post update".into()],
            auto_adapt_prompt_hint: "Write a mobile-friendly Toutiao Markdown article with a 5-30 char outcome-driven title, concrete examples, <= 5 tags, and zero external redirect links.".into(),
            preflight_rules: vec!["toutiao_title_5_30".into(), "toutiao_length_30000".into(), "toutiao_max_5_tags".into()],
            distribution_model: "recommendation".into(),
            primary_signals: vec!["click-through".into(), "reading completion".into(), "comments".into(), "shares".into()],
            signal_guide: "Open with a clear hook, give viewers a specific reason to pass it on, and earn the next second so click-through, reading completion, comments can grow.".into(),
            evolve_focus: "Watch click-through per reach after publishing; if it is low, next time make the title and first frame promise clearer.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::None,
            summary: "No metrics fetched automatically.".into(),
            fields: vec![],
            honest_note: "Track impressions, CTR, and read depth inside Toutiao Creator Studio.".into(),
        },
    }
}

fn rednote_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "rednote".into(),
        display_name: "RedNote (XHS)".into(),
        category: "social".into(),
        batch: 3,
        notice: Some(
            "RedNote (XHS) has no public personal publishing API. Use Creator Studio Export to preflight, copy, and publish in RedNote Creator Studio."
                .into(),
        ),
        auth_modes: vec![AuthModeDescriptor {
            id: "import_only".into(),
            label: "Creator Studio Export".into(),
            recommended: true,
            url_kind: UrlKind::Static,
            official_url: REDNOTE_CREATOR_URL.into(),
            requires_instance_host: false,
            hint: Some(
                "Copy Title, Body, and Tags and publish directly in RedNote Creator Studio."
                    .into(),
            ),
            warning: None,
            fields: vec![],
        }],
        capabilities: PlatformCapabilities {
            max_length: 1000,
            length_unit: LengthUnit::Chars,
            media_caption_limit: None,
            max_tags: Some(10),
            supports_title: true,
            requires_title: true,
            supports_tags: true,
            supports_target_selector: false,
            target_label: None,
            supports_draft_mode: false,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Plain,
            supports_manual_import: true,
            manual_import_url: Some(REDNOTE_CREATOR_URL.into()),
            supports_test_draft: false,
            supports_permission_probe: false,
            supports_dynamic_limit: false,
            requires_media: true,
            accepted_media_kinds: vec!["image".into(), "video".into()],
            requires_public_media_url: false,
            requires_client_review_for_public: false,
            requires_https_redirect: false,
            ai_label_api_field: None,
        },
        ai_disclosure: cac_ai_disclosure_policy(),
        strategy: StrategyCard {
            rewrite_guide: "Write first-person, utility-rich notes broken into airy bullet points with light emoji anchors; RedNote's CES (Community Engagement Score) weights saves (collects) and comments far above passive likes.".into(),
            hook_guide: "Design a 3:4 vertical cover image with clean big-font value text and pair it with an <= 20-char search-keyword title (users treat RedNote as a visual search engine).".into(),
            link_and_compliance_guide: "Strictly prohibit external URLs, WeChat/contact solicitation, and absolute superlative ad words (\"#1\", \"best ever\"); use RedNote's native AI content declaration for realistic AI imagery.".into(),
            preflight_summary: "Verify title <= 20 chars, body <= 1,000 chars, at least 1 3:4 image or video attached, 5-10 search-relevant # tags, and zero prohibited contact/external-link patterns.".into(),
            recommended_formats: vec!["3:4 image carousel".into(), "Vertical tutorial note".into(), "Checklist guide".into()],
            auto_adapt_prompt_hint: "Write a first-person RedNote note with an <= 20-char search-keyword title, airy bullet points under 1,000 chars, 5-10 relevant # tags, and zero external URLs or contact solicitation.".into(),
            preflight_rules: vec!["rednote_title_20".into(), "rednote_length_1000".into(), "rednote_max_10_tags".into(), "rednote_media_required".into()],
            distribution_model: "recommendation".into(),
            primary_signals: vec!["saves".into(), "likes".into(), "comments".into(), "search keywords".into()],
            signal_guide: "Open with a clear hook, give viewers a specific reason to pass it on, and earn the next second so saves, likes, comments can grow.".into(),
            evolve_focus: "Watch saves per reach after publishing; if it is low, next time add a save-worthy checklist or reference.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::None,
            summary: "No metrics fetched automatically.".into(),
            fields: vec![],
            honest_note: "Track impressions, saves, comments, and search traffic inside RedNote Creator Studio.".into(),
        },
    }
}

fn wechat_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "wechat".into(),
        display_name: "WeChat Channels".into(),
        category: "video".into(),
        batch: 3,
        notice: Some(
            "WeChat Channels has no public personal publishing API. Use Creator Studio Export to preflight, copy, and publish in WeChat Channels Studio."
                .into(),
        ),
        auth_modes: vec![AuthModeDescriptor {
            id: "import_only".into(),
            label: "Creator Studio Export".into(),
            recommended: true,
            url_kind: UrlKind::Static,
            official_url: WECHAT_CHANNELS_CREATOR_URL.into(),
            requires_instance_host: false,
            hint: Some(
                "Copy Caption and Tags and publish directly in WeChat Channels Studio."
                    .into(),
            ),
            warning: None,
            fields: vec![],
        }],
        capabilities: PlatformCapabilities {
            max_length: 1000,
            length_unit: LengthUnit::Chars,
            media_caption_limit: None,
            max_tags: Some(5),
            supports_title: true,
            requires_title: false,
            supports_tags: true,
            supports_target_selector: false,
            target_label: None,
            supports_draft_mode: false,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Plain,
            supports_manual_import: true,
            manual_import_url: Some(WECHAT_CHANNELS_CREATOR_URL.into()),
            supports_test_draft: false,
            supports_permission_probe: false,
            supports_dynamic_limit: false,
            requires_media: true,
            accepted_media_kinds: vec!["video".into(), "image".into()],
            requires_public_media_url: false,
            requires_client_review_for_public: false,
            requires_https_redirect: false,
            ai_label_api_field: None,
        },
        ai_disclosure: cac_ai_disclosure_policy(),
        strategy: StrategyCard {
            rewrite_guide: "Keep descriptions concise and share-worthy for private WeChat groups and Moments; WeChat Channels' social-recommendation engine amplifies videos that earn friend Likes (red hearts) and group forwards.".into(),
            hook_guide: "Deliver an emotionally resonant or practical takeaway within 3 seconds and craft a clean 6-16 char short title that renders clearly on Moments preview cards.".into(),
            link_and_compliance_guide: "Use native WeChat Official Account article links (extended link slot) rather than raw external URLs; disclose realistic AI video/audio via Channels' creator toggle.".into(),
            preflight_summary: "Verify video attached (<= 1 hour, MP4/H.264), short title 6-16 chars, caption <= 1,000 chars, <= 5 # tags, and optional linked WeChat OA article noted.".into(),
            recommended_formats: vec!["Short social video".into(), "Moments-ready vertical clip".into(), "Linked OA teaser".into()],
            auto_adapt_prompt_hint: "Write a concise WeChat Channels caption under 1,000 chars with a 6-16 char short title for Moments preview cards, <= 5 # tags, and no raw external URLs.".into(),
            preflight_rules: vec!["wechat_short_title_6_16".into(), "wechat_caption_1000".into(), "wechat_max_5_tags".into(), "wechat_media_required".into()],
            distribution_model: "recommendation".into(),
            primary_signals: vec!["completion".into(), "forwards to friends".into(), "likes".into(), "comments".into()],
            signal_guide: "Open with a clear hook, give viewers a specific reason to pass it on, and earn the next second so completion, forwards to friends, likes can grow.".into(),
            evolve_focus: "Watch completion per reach after publishing; if it is low, next time tighten the opening and cut dead seconds.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::None,
            summary: "No metrics fetched automatically.".into(),
            fields: vec![],
            honest_note: "Track views, friend Likes, forwards, and completion rate inside WeChat Channels Studio.".into(),
        },
    }
}

fn zhihu_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "zhihu".into(),
        display_name: "Zhihu".into(),
        category: "blog".into(),
        batch: 3,
        notice: Some(
            "Zhihu has no public personal publishing API. Use Creator Studio Export to preflight, copy Markdown, and publish in Zhihu Column Editor."
                .into(),
        ),
        auth_modes: vec![AuthModeDescriptor {
            id: "import_only".into(),
            label: "Creator Studio Export".into(),
            recommended: true,
            url_kind: UrlKind::Static,
            official_url: ZHIHU_EDITOR_URL.into(),
            requires_instance_host: false,
            hint: Some(
                "Copy formatted Markdown and publish directly in Zhihu Column Editor."
                    .into(),
            ),
            warning: None,
            fields: vec![],
        }],
        capabilities: PlatformCapabilities {
            max_length: 50_000,
            length_unit: LengthUnit::Chars,
            media_caption_limit: None,
            max_tags: Some(5),
            supports_title: true,
            requires_title: true,
            supports_tags: true,
            supports_target_selector: false,
            target_label: None,
            supports_draft_mode: false,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Markdown,
            supports_manual_import: true,
            manual_import_url: Some(ZHIHU_EDITOR_URL.into()),
            supports_test_draft: false,
            supports_permission_probe: false,
            supports_dynamic_limit: false,
            requires_media: false,
            accepted_media_kinds: vec!["image".into()],
            requires_public_media_url: false,
            requires_client_review_for_public: false,
            requires_https_redirect: false,
            ai_label_api_field: None,
        },
        ai_disclosure: cac_ai_disclosure_policy(),
        strategy: StrategyCard {
            rewrite_guide: "Open with a crisp TL;DR conclusion backed by structured evidence, data tables, or first-hand methodology; Zhihu's professionalism ranking rewards high upvote-to-view ratio and long-tail search authority.".into(),
            hook_guide: "Frame the title around a concrete \"How / Why / Breakdown\" question or counter-intuitive finding and preview the core takeaway in the first 100 characters.".into(),
            link_and_compliance_guide: "External commercial links or QR codes trigger fold/removal; cite authoritative sources neutrally and toggle Zhihu's AI-assisted creation declaration when using realistic AI visuals.".into(),
            preflight_summary: "Verify title <= 100 chars, valid Markdown headings/code blocks, 3-5 topic tags selected, and zero hard-sell external redirects.".into(),
            recommended_formats: vec!["Deep-dive column article".into(), "Data-backed breakdown".into(), "Methodology guide".into()],
            auto_adapt_prompt_hint: "Write a structured Zhihu Markdown column article with a <= 100-char How/Why/Breakdown title, crisp TL;DR opening, evidence-backed sections, 3-5 topic tags, and zero hard-sell external redirects.".into(),
            preflight_rules: vec!["zhihu_title_100".into(), "zhihu_length_50000".into(), "zhihu_max_5_tags".into()],
            distribution_model: "search".into(),
            primary_signals: vec!["upvotes".into(), "comments".into(), "favorites".into(), "search intent".into()],
            signal_guide: "Match the words people search for, answer the intent early, and structure for upvotes, comments, favorites.".into(),
            evolve_focus: "Watch upvotes per reach after publishing; if it is low, next time strengthen the opening hook.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::None,
            summary: "No metrics fetched automatically.".into(),
            fields: vec![],
            honest_note: "Track views, upvotes, favorites, and search impressions inside Zhihu Creator Center.".into(),
        },
    }
}

fn ximalaya_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "ximalaya".into(),
        display_name: "Ximalaya".into(),
        category: "audio".into(),
        batch: 3,
        notice: Some(
            "Ximalaya has no public personal publishing API. Use Creator Studio Export to preflight, copy Title and Show Notes, and upload in Ximalaya Studio."
                .into(),
        ),
        auth_modes: vec![AuthModeDescriptor {
            id: "import_only".into(),
            label: "Creator Studio Export".into(),
            recommended: true,
            url_kind: UrlKind::Static,
            official_url: XIMALAYA_STUDIO_URL.into(),
            requires_instance_host: false,
            hint: Some(
                "Copy Episode Title and Show Notes and upload your audio in Ximalaya Studio."
                    .into(),
            ),
            warning: None,
            fields: vec![],
        }],
        capabilities: PlatformCapabilities {
            max_length: 5000,
            length_unit: LengthUnit::Chars,
            media_caption_limit: None,
            max_tags: Some(5),
            supports_title: true,
            requires_title: true,
            supports_tags: true,
            supports_target_selector: false,
            target_label: None,
            supports_draft_mode: false,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Plain,
            supports_manual_import: true,
            manual_import_url: Some(XIMALAYA_STUDIO_URL.into()),
            supports_test_draft: false,
            supports_permission_probe: false,
            supports_dynamic_limit: false,
            requires_media: true,
            accepted_media_kinds: vec!["audio".into()],
            requires_public_media_url: false,
            requires_client_review_for_public: false,
            requires_https_redirect: false,
            ai_label_api_field: None,
        },
        ai_disclosure: cac_ai_disclosure_policy(),
        strategy: StrategyCard {
            rewrite_guide: "Structure show notes with episode highlights, timestamped segments, and a recurring series callout; Ximalaya prioritizes album subscription conversion and average listening completion.".into(),
            hook_guide: "Use a clear episode numbering + topic benefit title (<= 40 chars) and hook listeners in the first 15 seconds of audio before music/intro credits.".into(),
            link_and_compliance_guide: "Avoid off-platform commercial links or phone/WeChat handles in show notes; declare AI-synthesized voice/narration when using TTS or cloned audio.".into(),
            preflight_summary: "Verify audio file attached (MP3/WAV/M4A), title <= 40 chars, show notes <= 5,000 chars, album/category ready, and AI-voice disclosure checked if TTS/cloned audio is used.".into(),
            recommended_formats: vec!["Audio episode with show notes".into(), "Series deep dive".into(), "Timestamped recap".into()],
            auto_adapt_prompt_hint: "Write Ximalaya episode metadata with an <= 40-char episode number + benefit title, show notes under 5,000 chars with timestamped segments, <= 5 tags, and zero off-platform contact links.".into(),
            preflight_rules: vec!["ximalaya_title_40".into(), "ximalaya_notes_5000".into(), "ximalaya_max_5_tags".into(), "ximalaya_audio_required".into()],
            distribution_model: "recommendation".into(),
            primary_signals: vec!["plays".into(), "completion".into(), "subscriptions".into(), "comments".into()],
            signal_guide: "Open with a clear hook, give viewers a specific reason to pass it on, and earn the next second so plays, completion, subscriptions can grow.".into(),
            evolve_focus: "Watch plays per reach after publishing; if it is low, next time strengthen the opening hook.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::None,
            summary: "No metrics fetched automatically.".into(),
            fields: vec![],
            honest_note: "Track plays, album subscriptions, and listening completion inside Ximalaya Studio.".into(),
        },
    }
}

fn substack_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "substack".into(),
        display_name: "Substack".into(),
        category: "blog".into(),
        batch: 4,
        notice: Some("Substack does not offer an official publishing API. Prepare clean newsletter HTML/Markdown and Note teasers, copy or export them locally, and open your Substack editor or Notes composer directly.".into()),
        auth_modes: vec![AuthModeDescriptor {
            id: "assisted_export".into(),
            label: "Assisted Export (Zero Cookie Risk)".into(),
            recommended: true,
            url_kind: UrlKind::Static,
            official_url: SUBSTACK_PUBLISH_URL.into(),
            requires_instance_host: false,
            hint: Some("Enter your Substack publication subdomain (e.g. mynewsletter) to build direct editor links and optionally verify connectivity via your public RSS feed.".into()),
            warning: None,
            fields: vec![
                field("publication_subdomain", "Publication subdomain", false, true, "mynewsletter", Some("Single-label subdomain only; builds https://<subdomain>.substack.com/publish/post."), false),
                field("rss_feed_url", "RSS feed URL (optional)", false, false, "https://mynewsletter.substack.com/feed", Some("Optional read-only RSS probe URL to verify publication title and recent posts."), true),
            ],
        }],
        capabilities: PlatformCapabilities {
            max_length: 100_000,
            length_unit: LengthUnit::Chars,
            max_tags: Some(5),
            supports_title: true,
            requires_title: true,
            supports_tags: true,
            supports_target_selector: false,
            target_label: None,
            supports_draft_mode: true,
            default_publish_mode: "draft".into(),
            content_format: ContentFormat::Markdown,
            supports_manual_import: true,
            manual_import_url: Some(SUBSTACK_PUBLISH_URL.into()),
            supports_permission_probe: true,
            ..Default::default()
        },
        ai_disclosure: no_platform_ai_rule(),
        strategy: StrategyCard {
            rewrite_guide: "Newsletter long-form (1,200-2,500 words) with clear subheadings, scannable pull-quotes, and a single mid-post or closing subscribe CTA; pair every issue with 1-2 short conversational Substack Notes (150-400 chars).".into(),
            hook_guide: "Treat the post title as an email subject line (<= 60 chars) and the subtitle as inbox preview text (<= 110 chars) — open rates drive Substack recommendation velocity.".into(),
            link_and_compliance_guide: "In Substack Notes, lead with a standalone insight rather than a bare external link; keep affiliate or sponsorship disclosures explicit at the top of the issue.".into(),
            preflight_summary: "Subject-line length check (<= 60 chars), subtitle/preview check, clean HTML/Markdown validation, and companion Note teaser check.".into(),
            recommended_formats: vec!["newsletter_issue".into(), "substack_note".into()],
            auto_adapt_prompt_hint: "Format as a Substack newsletter issue with a punchy <=60-char email subject title, <=110-char subtitle, clear H2 sections, one subscribe CTA, plus a standalone 200-char Substack Note teaser.".into(),
            preflight_rules: vec!["substack_subject_60".into(), "substack_subtitle_110".into(), "substack_publication_subdomain_valid".into()],
            distribution_model: "subscription".into(),
            primary_signals: vec!["email opens".into(), "clicks".into(), "paid conversion".into(), "restacks".into()],
            signal_guide: "Serve subscribers first: a subject or title worth opening, then depth that earns email opens, clicks, paid conversion.".into(),
            evolve_focus: "Watch email opens per reach after publishing; if it is low, next time make the subject line specific.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::None,
            summary: "Optional read-only RSS metadata probe only.".into(),
            fields: vec!["recent_post_links".into()],
            honest_note: "Substack does not provide a public analytics API; view email open rates, subscriber conversions, and Note restacks in your Substack Dashboard.".into(),
        },
    }
}

fn whatsapp_business_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "whatsapp_business".into(),
        display_name: "WhatsApp Business".into(),
        category: "channel".into(),
        batch: 4,
        notice: Some("Connects to the official Meta WhatsApp Business Cloud API v22.0 (per-message template billing applies since July 2025). Public WhatsApp Channels do not have an official write API.".into()),
        auth_modes: vec![
            AuthModeDescriptor {
                id: "system_user_token".into(),
                label: "System User Permanent Token".into(),
                recommended: true,
                url_kind: UrlKind::Static,
                official_url: WHATSAPP_BUSINESS_SYSTEM_USERS_URL.into(),
                requires_instance_host: false,
                hint: Some("Create a System User in Meta Business Settings, assign your WhatsApp Business Account with whatsapp_business_messaging and whatsapp_business_management, and generate a permanent token.".into()),
                warning: Some("Meta bills per delivered template message (Marketing/Utility/Auth). Only message opted-in recipients to protect your WABA quality rating.".into()),
                fields: vec![
                    field("access_token", "System User access token", true, true, "EAA...", Some("Stored strictly in your OS Keychain."), false),
                    field("phone_number_id", "Phone Number ID", false, true, "123456789012345", Some("Numeric Phone Number ID from Meta Developer Portal."), false),
                    field("waba_id", "WABA ID (optional)", false, false, "987654321098765", Some("Optional WhatsApp Business Account ID to list approved templates."), false),
                    field("default_recipient", "Default test recipient (E.164)", false, false, "14155552671", Some("Optional default E.164 phone number (digits only, no +)."), true),
                ],
            },
            AuthModeDescriptor {
                id: "temporary_test_token".into(),
                label: "Temporary Test Token (24h)".into(),
                recommended: false,
                url_kind: UrlKind::Static,
                official_url: META_APPS_URL.into(),
                requires_instance_host: false,
                hint: Some("Quickstart testing via Meta App Dashboard -> WhatsApp -> API Setup.".into()),
                warning: Some("Temporary test tokens expire after 24 hours and can only message pre-registered test numbers.".into()),
                fields: vec![
                    field("access_token", "Temporary access token", true, true, "EAA...", Some("Stored strictly in your OS Keychain."), false),
                    field("phone_number_id", "Phone Number ID", false, true, "123456789012345", None, false),
                    field("waba_id", "WABA ID (optional)", false, false, "987654321098765", None, false),
                    field("default_recipient", "Default test recipient (E.164)", false, false, "14155552671", Some("Optional default E.164 phone number (digits only, no +)."), true),
                ],
            },
        ],
        capabilities: PlatformCapabilities {
            max_length: 1024,
            length_unit: LengthUnit::Chars,
            supports_title: false,
            requires_title: false,
            supports_tags: false,
            supports_target_selector: true,
            target_label: Some("Approved Template".into()),
            supports_draft_mode: false,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Plain,
            supports_permission_probe: true,
            requires_client_review_for_public: true,
            accepted_media_kinds: vec!["image".into(), "video".into(), "audio".into(), "document".into()],
            ..Default::default()
        },
        ai_disclosure: no_platform_ai_rule(),
        strategy: StrategyCard {
            rewrite_guide: "Keep WhatsApp Business updates under 1,024 chars (template body limit), lead with the concrete utility or offer, and avoid ALL-CAPS or spam phrasing that degrades your WABA quality rating.".into(),
            hook_guide: "Put the recipient's core benefit in the first 90 characters so lock-screen notifications earn opens instead of blocks or reports.".into(),
            link_and_compliance_guide: "Proactive sends outside the 24-hour customer window require a pre-approved Meta template and prior user opt-in; include a clear opt-out instruction (e.g., Reply STOP) on marketing templates.".into(),
            preflight_summary: "Template/1,024-char limit, E.164 recipient validation, <=50 recipient batch cap, media size check (5 MB image / 16 MB video), and Meta per-message billing notice.".into(),
            recommended_formats: vec!["approved_template".into(), "session_update".into()],
            auto_adapt_prompt_hint: "Rewrite as a concise, opt-in-friendly WhatsApp Business message under 600 chars with a clear opening value line, one clean link or CTA, and zero spam triggers.".into(),
            preflight_rules: vec!["whatsapp_body_1024".into(), "whatsapp_e164_recipients".into(), "whatsapp_batch_cap_50".into(), "whatsapp_media_size_limit".into()],
            distribution_model: "messaging".into(),
            primary_signals: vec!["replies".into(), "read rate".into(), "clicks".into()],
            signal_guide: "Direct channel, no public algorithm: be useful in one glance and make replies, read rate, clicks effortless.".into(),
            evolve_focus: "Watch replies per reach after publishing; if it is low, next time end with a real question.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::None,
            summary: "Returns Meta message acceptance ID only.".into(),
            fields: vec!["message_id".into()],
            honest_note: "WhatsApp Cloud API returns messages[0].id on acceptance; delivery and read receipts require an HTTPS webhook server.".into(),
        },
    }
}

fn vk_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "vk".into(),
        display_name: "VK".into(),
        category: "social".into(),
        batch: 4,
        notice: Some("Use a VK API User Token (vk1.a.*) for full text, photo, and video publishing, or a Community Token for text/link posts to a community wall. VK ID OAuth tokens (vk2.a.*) are rejected by VK's wall.post API (error 1051).".into()),
        auth_modes: vec![
            AuthModeDescriptor {
                id: "user_token".into(),
                label: "VK API User Token (vk1.a.*)".into(),
                recommended: true,
                url_kind: UrlKind::Static,
                official_url: VK_ACCESS_TOKEN_GUIDE_URL.into(),
                requires_instance_host: false,
                hint: Some("Provide a VK API User Access Token (vk1.a.*) with wall, photos, video, and groups permissions. Leave Community Group ID empty for your personal wall, or enter a positive numeric group ID to post as your community.".into()),
                warning: Some("Do NOT paste a VK ID OAuth 2.1 token (vk2.a.*) — VK's wall.post API rejects vk2.a.* tokens with error 1051.".into()),
                fields: vec![
                    field("access_token", "VK API User Token", true, true, "vk1.a...", Some("Stored strictly in your OS Keychain."), false),
                    field("group_id", "Community Group ID (optional)", false, false, "123456789", Some("Positive numeric digits only; leave empty for personal wall."), false),
                ],
            },
            AuthModeDescriptor {
                id: "community_token".into(),
                label: "Community Token (Text / Link Only)".into(),
                recommended: false,
                url_kind: UrlKind::Static,
                official_url: VK_ADMIN_GROUPS_URL.into(),
                requires_instance_host: false,
                hint: Some("Open your community -> Manage -> API usage -> Access tokens -> Create token with wall permissions.".into()),
                warning: Some("VK Community Tokens support text and link posts only; VK blocks photos.getWallUploadServer with error 27 under community auth. Switch to User Token to attach local photos or videos.".into()),
                fields: vec![
                    field("access_token", "Community Access Token", true, true, "vk1.a...", Some("Stored strictly in your OS Keychain."), false),
                    field("group_id", "Community Group ID", false, true, "123456789", Some("Positive numeric digits only."), false),
                ],
            },
        ],
        capabilities: PlatformCapabilities {
            max_length: 15_895,
            length_unit: LengthUnit::Chars,
            supports_title: false,
            requires_title: false,
            supports_tags: false,
            supports_target_selector: false,
            target_label: None,
            supports_draft_mode: false,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Plain,
            supports_permission_probe: true,
            accepted_media_kinds: vec!["image".into(), "video".into()],
            ..Default::default()
        },
        ai_disclosure: no_platform_ai_rule(),
        strategy: StrategyCard {
            rewrite_guide: "Lead with a strong 2-3 line hook (~220 chars) before VK's 'Show more' fold; pair long-form value posts (up to 15,895 chars) with native photo carousels or VK Video rather than bare external links.".into(),
            hook_guide: "Ask a specific community question or state a bold takeaway in lines 1-2 to drive comments and reposts, which heavily weight VK's Smart Feed.".into(),
            link_and_compliance_guide: "VK's Smart Feed throttles posts whose primary focus is an external link; attach native media and place secondary links at the end or in the first comment. Follow applicable advertising disclosure rules for sponsored posts.".into(),
            preflight_summary: "15,895-char cap, 10-attachment limit, vk2.a.* token rejection, positive group_id validation, and community-token media upload guard (error 27 prevention).".into(),
            recommended_formats: vec!["wall_post_with_media".into(), "community_update".into()],
            auto_adapt_prompt_hint: "Write a VK wall post with a 220-char hook above the fold, structured paragraphs, 3-5 focused hashtags at the bottom, and a closing discussion question.".into(),
            preflight_rules: vec!["vk_char_15895".into(), "vk_media_max_10".into(), "vk_reject_vk2_token".into(), "vk_community_token_no_media".into()],
            distribution_model: "recommendation".into(),
            primary_signals: vec!["shares".into(), "comments".into(), "likes".into(), "views".into()],
            signal_guide: "Open with a clear hook, give viewers a specific reason to pass it on, and earn the next second so shares, comments, likes can grow.".into(),
            evolve_focus: "Watch shares per reach after publishing; if it is low, next time sharpen the share reason.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::Partial,
            summary: "Fetches likes, reposts, comments, and views via wall.getById when connected with a User Token.".into(),
            fields: vec!["likes".into(), "reposts".into(), "comments".into(), "views".into()],
            honest_note: "Full demographic reach requires VK Community Stats.".into(),
        },
    }
}

fn spotify_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "spotify".into(),
        display_name: "Spotify (Podcast RSS)".into(),
        category: "design_audio".into(),
        batch: 4,
        notice: Some("Spotify does not offer a public API to upload podcast episodes directly. Crevv validates your podcast RSS 2.0 feed, generates Spotify-compliant episode XML, and opens Spotify for Creators directly.".into()),
        auth_modes: vec![AuthModeDescriptor {
            id: "podcast_rss_feed".into(),
            label: "Podcast RSS 2.0 Feed".into(),
            recommended: true,
            url_kind: UrlKind::Static,
            official_url: SPOTIFY_CREATORS_SUBMIT_URL.into(),
            requires_instance_host: false,
            hint: Some("Enter your public HTTPS podcast RSS feed URL (and optional show defaults). Crevv validates Spotify's RSS Delivery Spec v1.10 and generates ready-to-publish episode XML.".into()),
            warning: None,
            fields: vec![
                field("feed_url", "Podcast RSS feed URL", false, true, "https://feeds.example.com/show.xml", Some("Public HTTPS RSS 2.0 feed URL (port 443)."), false),
                field("show_title", "Show title (optional)", false, false, "My Podcast", Some("Auto-filled from your live RSS feed if left blank."), false),
                field("owner_email", "Owner email (optional)", false, false, "owner@example.com", Some("Used by Spotify for 8-digit RSS ownership verification."), false),
                field("artwork_url", "Cover artwork URL (optional)", false, false, "https://cdn.example.com/cover.jpg", Some("1400–3000 px square JPEG or PNG over HTTPS."), true),
            ],
        }],
        capabilities: PlatformCapabilities {
            max_length: 4000,
            length_unit: LengthUnit::Chars,
            supports_title: true,
            requires_title: true,
            supports_tags: false,
            supports_target_selector: false,
            target_label: None,
            supports_draft_mode: false,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Html,
            supports_manual_import: true,
            manual_import_url: Some(SPOTIFY_CREATORS_SUBMIT_URL.into()),
            supports_permission_probe: true,
            requires_public_media_url: true,
            accepted_media_kinds: vec!["audio".into()],
            ..Default::default()
        },
        ai_disclosure: no_platform_ai_rule(),
        strategy: StrategyCard {
            rewrite_guide: "Package episodes for Spotify mobile discovery: <=60-char front-loaded title, punchy 2-line show-notes hook, clickable 00:00 chapter timestamps, and a closing listener Q&A/poll prompt.".into(),
            hook_guide: "The first 120 characters of your episode description appear in Spotify's browse cards — state the core guest/topic and listener payoff immediately.".into(),
            link_and_compliance_guide: "Host audio as MP3 (>=128 kbps) or MP4 AAC-LC (max 12h) on a public HTTPS URL; always use a new media URL when replacing audio or cover art, and never impersonate real voices without consent.".into(),
            preflight_summary: "RSS 2.0 + iTunes XML validation, 4,000-char description limit, public HTTPS enclosure check, artwork 1400–3000 px check, and unique-GUID verification.".into(),
            recommended_formats: vec!["podcast_episode_rss".into(), "show_notes".into()],
            auto_adapt_prompt_hint: "Write Spotify podcast episode metadata: a <=60-char title, a 2-sentence hook, bulleted key takeaways, 00:00 chapter timestamps, and a listener poll question.".into(),
            preflight_rules: vec!["podcast_rss_valid_xml".into(), "spotify_desc_4000".into(), "podcast_enclosure_https".into(), "podcast_guid_unique".into()],
            distribution_model: "subscription".into(),
            primary_signals: vec!["plays".into(), "completion".into(), "follows".into(), "saves".into()],
            signal_guide: "Serve subscribers first: a subject or title worth opening, then depth that earns plays, completion, follows.".into(),
            evolve_focus: "Watch plays per reach after publishing; if it is low, next time strengthen the opening hook.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::None,
            summary: "No public episode analytics API.".into(),
            fields: vec![],
            honest_note: "Spotify Web API does not expose creator episode streams or retention; view plays, starts, and audience demographics in Spotify for Creators.".into(),
        },
    }
}

fn apple_podcasts_descriptor() -> PlatformDescriptor {
    PlatformDescriptor {
        id: "apple_podcasts".into(),
        display_name: "Apple Podcasts".into(),
        category: "design_audio".into(),
        batch: 4,
        notice: Some("Individual creators distribute episodes via RSS 2.0 in Apple Podcasts Connect (Delegated Delivery API is restricted to participating hosting providers). Crevv validates Apple's strict RSS & byte-range requirements, generates episode XML, and opens Apple Podcasts Connect.".into()),
        auth_modes: vec![AuthModeDescriptor {
            id: "podcast_rss_feed".into(),
            label: "Podcast RSS 2.0 Feed".into(),
            recommended: true,
            url_kind: UrlKind::Static,
            official_url: APPLE_PODCASTS_CONNECT_URL.into(),
            requires_instance_host: false,
            hint: Some("Enter your canonical public HTTPS podcast RSS feed URL. Crevv checks Apple's official category taxonomy, artwork rules (1400–3000 px), and HTTP byte-range support (206 Partial Content).".into()),
            warning: None,
            fields: vec![
                field("feed_url", "Podcast RSS feed URL", false, true, "https://feeds.example.com/show.xml", Some("Canonical public HTTPS RSS 2.0 feed URL."), false),
                field("primary_category", "Primary Apple category (optional)", false, false, "Technology", Some("Must match Apple Podcasts official category taxonomy."), false),
                field("explicit", "Explicit flag (optional)", false, false, "false", Some("Lowercase boolean: true or false."), false),
                field("owner_email", "Owner email (optional)", false, false, "owner@example.com", Some("Used for show ownership contact in <itunes:owner>."), false),
            ],
        }],
        capabilities: PlatformCapabilities {
            max_length: 4000,
            length_unit: LengthUnit::Chars,
            supports_title: true,
            requires_title: true,
            supports_tags: false,
            supports_target_selector: false,
            target_label: None,
            supports_draft_mode: false,
            default_publish_mode: "publish".into(),
            content_format: ContentFormat::Html,
            supports_manual_import: true,
            manual_import_url: Some(APPLE_PODCASTS_CONNECT_URL.into()),
            supports_permission_probe: true,
            requires_public_media_url: true,
            accepted_media_kinds: vec!["audio".into()],
            ..Default::default()
        },
        ai_disclosure: AiDisclosurePolicy {
            requires_label_or_throttles: true,
            has_api_label_field: false,
            tip_message: Some("Recommended to check: Apple Podcasts Guideline 1.11 requires disclosing synthetic voices or AI-generated audio in both episode metadata and audio. Plain-text AI script assistance does not require disclosure.".into()),
        },
        strategy: StrategyCard {
            rewrite_guide: "Keep episode titles clean and searchable without 'Ep. 12' prefixes (put numbers in <itunes:episode> and <itunes:season>); structure HTML show notes with <p>, <ul>, and timestamped highlights.".into(),
            hook_guide: "Apple Podcasts ranks shows heavily on follower growth and episode completion — open with a tight 60-second audio hook and match the title to the exact listener search query.".into(),
            link_and_compliance_guide: "Ensure artwork is 1400×1400–3000×3000 px RGB JPEG/PNG, audio hosting supports HTTP byte-range requests (206 Partial Content), and synthetic voices/AI audio are disclosed in both audio and metadata per Apple Guideline 1.11.".into(),
            preflight_summary: "Apple category taxonomy check, <itunes:explicit> boolean check, HTTP byte-range (206) probe, artwork spec check, and Guideline 1.11 AI-audio reminder.".into(),
            recommended_formats: vec!["podcast_episode_rss".into(), "apple_show_notes".into()],
            auto_adapt_prompt_hint: "Write Apple Podcasts episode metadata: a clean searchable title (no episode number prefix), structured HTML show notes with bulleted takeaways and resource links, and suggested Apple category.".into(),
            preflight_rules: vec!["podcast_rss_valid_xml".into(), "apple_category_taxonomy".into(), "apple_byte_range_206".into(), "apple_explicit_boolean".into()],
            distribution_model: "subscription".into(),
            primary_signals: vec!["plays".into(), "completion".into(), "follows".into(), "ratings".into()],
            signal_guide: "Serve subscribers first: a subject or title worth opening, then depth that earns plays, completion, follows.".into(),
            evolve_focus: "Watch plays per reach after publishing; if it is low, next time strengthen the opening hook.".into(),
        },
        metrics_capability: MetricsCapability {
            mode: MetricsMode::None,
            summary: "No public creator analytics API.".into(),
            fields: vec![],
            honest_note: "Apple Podcasts Connect does not expose a public creator analytics API; view listeners, engaged listeners, and average consumption in Apple Podcasts Connect.".into(),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn registry_contains_all_41_platforms_with_distinct_strategies() {
        let all = all_platform_descriptors();
        assert_eq!(all.len(), ALL_PLATFORM_IDS.len());
        assert_eq!(all.len(), 41);

        let ids: HashSet<&str> = all.iter().map(|p| p.id.as_str()).collect();
        for expected in ALL_PLATFORM_IDS {
            assert!(ids.contains(expected), "missing platform {expected}");
        }

        // Every platform must have a unique rewrite guide and preflight rule set.
        let rewrite_guides: HashSet<&str> =
            all.iter().map(|p| p.strategy.rewrite_guide.as_str()).collect();
        assert_eq!(rewrite_guides.len(), all.len(), "rewrite guides must be distinct");

        let preflight_sets: HashSet<Vec<String>> =
            all.iter().map(|p| p.strategy.preflight_rules.clone()).collect();
        assert_eq!(preflight_sets.len(), all.len(), "preflight rules must be distinct");
    }

    #[test]
    fn batch3_pr3a_ai_disclosure_policy_nudges_only_realistic_media() {
        for id in [
            "wechatmp", "weibo", "kuaishou", "bilibili", "douyin", "toutiao",
            "rednote", "wechat", "zhihu", "ximalaya",
        ] {
            assert!(!evaluate_ai_disclosure_hint(id, AiMediaKind::None, false).should_nudge);
            assert!(!evaluate_ai_disclosure_hint(id, AiMediaKind::TextOnly, false).should_nudge);
            for kind in [
                AiMediaKind::RealisticImage,
                AiMediaKind::RealisticVideo,
                AiMediaKind::RealisticAudio,
            ] {
                let hint = evaluate_ai_disclosure_hint(id, kind, false);
                assert!(hint.should_nudge, "{id} should nudge for {kind:?}");
                assert!(!hint.supports_api_label, "{id} has no API AI label field");
            }
        }
    }

    #[test]
    fn ai_disclosure_policy_matches_strict_platform_only_rule() {
        // Plain text and none MUST never nudge on any platform.
        for id in ALL_PLATFORM_IDS {
            assert!(!evaluate_ai_disclosure_hint(id, AiMediaKind::None, false).should_nudge);
            assert!(!evaluate_ai_disclosure_hint(id, AiMediaKind::TextOnly, false).should_nudge);
            assert!(!evaluate_ai_disclosure_hint(id, AiMediaKind::TextOnly, true).should_nudge);
        }

        // Community/server/instance rules and non-API platforms (per D8 Option A) MUST NOT auto-trigger tips.
        for community in [
            "mastodon",
            "nostr",
            "lemmy",
            "farcaster",
            "wordpress",
            "ghost",
            "devto",
            "hashnode",
            "tumblr",
            "telegram",
            "discord",
            "slack",
            "bluesky",
            "x",
            "linkedin",
            "dribbble",
            "twitch",
            "reddit",
            "soundcloud",
            "substack",
            "whatsapp_business",
            "vk",
            "spotify",
        ] {
            let hint = evaluate_ai_disclosure_hint(community, AiMediaKind::RealisticImage, true);
            assert!(
                !hint.should_nudge,
                "{community} must not auto-trigger AI disclosure tip"
            );
        }

        // Apple Podcasts nudges on realistic AI audio (Guideline 1.11) without an API field.
        assert!(!evaluate_ai_disclosure_hint("apple_podcasts", AiMediaKind::None, false).should_nudge);
        assert!(!evaluate_ai_disclosure_hint("apple_podcasts", AiMediaKind::TextOnly, false).should_nudge);
        let apple_audio_hint =
            evaluate_ai_disclosure_hint("apple_podcasts", AiMediaKind::RealisticAudio, false);
        assert!(apple_audio_hint.should_nudge);
        assert!(!apple_audio_hint.supports_api_label);
        assert!(apple_audio_hint.message.contains("1.11"));

        // Medium has platform-level distribution policy for undisclosed AI media (no API field).
        let medium_hint = evaluate_ai_disclosure_hint("medium", AiMediaKind::RealisticImage, true);
        assert!(medium_hint.should_nudge);
        assert!(!medium_hint.supports_api_label);
        assert!(medium_hint.message.contains("Medium"));

        // Pinterest has platform-level AI label API field (`ai_disclosures.values`).
        let pinterest_hint =
            evaluate_ai_disclosure_hint("pinterest", AiMediaKind::RealisticImage, false);
        assert!(pinterest_hint.should_nudge);
        assert!(pinterest_hint.supports_api_label);
        assert!(pinterest_hint.message.contains("Pinterest"));

        // Meta platforms (Threads, Instagram, Facebook) all nudge on realistic AI media and have API label fields.
        for (pid, name, expected_field) in [
            ("threads", "Threads", "is_made_with_ai"),
            ("instagram", "Instagram", "is_ai_generated"),
            ("facebook", "Facebook Pages", "is_ai_generated"),
            ("youtube", "YouTube", "status.containsSyntheticMedia"),
            ("tiktok", "TikTok", "is_aigc"),
        ] {
            let hint = evaluate_ai_disclosure_hint(pid, AiMediaKind::RealisticImage, false);
            assert!(hint.should_nudge, "{pid} should nudge on realistic AI media");
            assert!(hint.supports_api_label, "{pid} has native API AI label field");
            assert!(
                !hint.message.is_empty(),
                "{pid} hint message should not be empty for {name}"
            );
            let desc = platform_descriptor(pid).unwrap();
            assert_eq!(
                desc.capabilities.ai_label_api_field.as_deref(),
                Some(expected_field)
            );
        }
    }

    #[test]
    fn cv139_every_platform_has_honest_signal_strategy() {
        let all = all_platform_descriptors();
        assert_eq!(all.len(), 41);
        let models = ["recommendation", "chronological", "search", "community", "subscription", "messaging"];
        for p in &all {
            assert!(models.contains(&p.strategy.distribution_model.as_str()), "{} model", p.id);
            assert!(!p.strategy.primary_signals.is_empty(), "{} signals", p.id);
            assert!(!p.strategy.signal_guide.is_empty(), "{} guide", p.id);
            assert!(p.strategy.evolve_focus.contains("per reach"), "{} evolve", p.id);
        }
        // Chronological/search exceptions must not be dressed as recommendation.
        for id in ["bluesky", "mastodon", "nostr"] {
            assert_eq!(platform_descriptor(id).unwrap().strategy.distribution_model, "chronological", "{id}");
        }
        for id in ["pinterest", "zhihu", "wordpress"] {
            assert_eq!(platform_descriptor(id).unwrap().strategy.distribution_model, "search", "{id}");
        }
        let ig = platform_descriptor("instagram").unwrap();
        assert_eq!(ig.strategy.primary_signals[0], "sends per reach");
    }

    #[test]
    fn registry_does_not_leak_internal_ids_or_banned_deai_terms() {
        let json = serde_json::to_string(&all_platform_descriptors()).unwrap();
        assert!(!json.contains("CV-"));
        assert!(!json.contains("_briefs"));
        assert!(!json.contains("_reports"));
        assert!(!json.contains("crevv-wt"));
        assert!(!json.contains("/Users/"));
    }
}
