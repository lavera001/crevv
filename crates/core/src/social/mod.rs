//! Social platform batch-1 adapters, credential storage, metadata persistence,
//! and preflight/publish orchestration.
//!
//! Security rules enforced across all batch-1 adapters:
//! - Secrets live exclusively in OS Keychain under `social:<platform_id>:<slot>`
//!   and must stay strictly under 2,560 bytes.
//! - Non-secret account metadata (handle, targets, instance URL, relays, auth mode)
//!   is stored separately under `<data_root>/social/<platform_id>.json`.
//! - Self-hosted HTTP and Nostr WSS endpoints enforce public HTTPS/WSS port 443
//!   via `crevv_adapters::{validate_public_url_443, build_public_https_agent, is_ip_allowed}`.
//! - Errors never echo tokens, passwords, private keys, bunker URIs, or webhook URLs.

pub mod batch2_pr2a;
pub mod batch2_pr2b;
pub mod batch2_pr2c;
pub mod batch3_pr3a;
pub mod batch3_pr3b;
pub mod batch3_pr3c;
pub mod batch4_pr4a;
pub mod batch4_pr4b;
pub mod http;
pub mod nostr;
pub mod oauth2;
pub mod platforms;
pub mod podcast_rss;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::keyring::{KeyringError, KeyringStore, SecretString};
use crate::platform_registry::AiDisclosureHint;

/// Windows Credential Manager per-entry limit; reject secrets at or above this size.
pub const MAX_KEYRING_SECRET_BYTES: usize = 2500;

/// Ordered list of batch-1 platform IDs handled by this module.
pub const BATCH1_PLATFORM_IDS: &[&str] = &[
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
];

/// Ordered list of batch-2 PR-2a platform IDs handled by `social::batch2_pr2a`.
pub const BATCH2_PR2A_PLATFORM_IDS: &[&str] = &[
    "linkedin",
    "pinterest",
    "dribbble",
    "twitch",
    "reddit",
];

/// Ordered list of batch-2 PR-2b Meta platform IDs handled by `social::batch2_pr2b`.
pub const BATCH2_PR2B_PLATFORM_IDS: &[&str] = &["threads", "instagram", "facebook"];

/// Ordered list of batch-2 PR-2c video/audio platform IDs handled by `social::batch2_pr2c`.
pub const BATCH2_PR2C_PLATFORM_IDS: &[&str] = &["youtube", "tiktok", "soundcloud"];

/// Ordered list of batch-3 PR-3a platform IDs handled by `social::batch3_pr3a`.
pub const BATCH3_PR3A_PLATFORM_IDS: &[&str] = &["wechatmp", "weibo", "kuaishou"];

/// Ordered list of batch-3 PR-3b platform IDs handled by `social::batch3_pr3b`.
pub const BATCH3_PR3B_PLATFORM_IDS: &[&str] = &["bilibili", "douyin", "toutiao"];

/// Ordered list of batch-3 PR-3c platform IDs handled by `social::batch3_pr3c`.
pub const BATCH3_PR3C_PLATFORM_IDS: &[&str] = &["rednote", "wechat", "zhihu", "ximalaya"];

/// Ordered list of batch-4 PR-4a platform IDs handled by `social::batch4_pr4a`.
pub const BATCH4_PR4A_PLATFORM_IDS: &[&str] = &["vk", "whatsapp_business", "substack"];

/// Ordered list of batch-4 PR-4b platform IDs handled by `social::batch4_pr4b`.
pub const BATCH4_PR4B_PLATFORM_IDS: &[&str] = &["spotify", "apple_podcasts"];

pub fn is_batch1_platform(platform: &str) -> bool {
    let p = platform.trim();
    BATCH1_PLATFORM_IDS.contains(&p)
        || BATCH2_PR2A_PLATFORM_IDS.contains(&p)
        || BATCH2_PR2B_PLATFORM_IDS.contains(&p)
        || BATCH2_PR2C_PLATFORM_IDS.contains(&p)
        || BATCH3_PR3A_PLATFORM_IDS.contains(&p)
        || BATCH3_PR3B_PLATFORM_IDS.contains(&p)
        || BATCH3_PR3C_PLATFORM_IDS.contains(&p)
        || BATCH4_PR4A_PLATFORM_IDS.contains(&p)
        || BATCH4_PR4B_PLATFORM_IDS.contains(&p)
}

pub fn is_batch2_pr2a_platform(platform: &str) -> bool {
    BATCH2_PR2A_PLATFORM_IDS.contains(&platform.trim())
}

pub fn is_batch2_pr2b_platform(platform: &str) -> bool {
    BATCH2_PR2B_PLATFORM_IDS.contains(&platform.trim())
}

pub fn is_batch2_pr2c_platform(platform: &str) -> bool {
    BATCH2_PR2C_PLATFORM_IDS.contains(&platform.trim())
}

pub fn is_batch3_pr3a_platform(platform: &str) -> bool {
    BATCH3_PR3A_PLATFORM_IDS.contains(&platform.trim())
}

pub fn is_batch3_pr3b_platform(platform: &str) -> bool {
    BATCH3_PR3B_PLATFORM_IDS.contains(&platform.trim())
}

pub fn is_batch3_pr3c_platform(platform: &str) -> bool {
    BATCH3_PR3C_PLATFORM_IDS.contains(&platform.trim())
}

pub fn is_batch4_pr4a_platform(platform: &str) -> bool {
    BATCH4_PR4A_PLATFORM_IDS.contains(&platform.trim())
}

pub fn is_batch4_pr4b_platform(platform: &str) -> bool {
    BATCH4_PR4B_PLATFORM_IDS.contains(&platform.trim())
}

pub fn is_managed_social_platform(platform: &str) -> bool {
    is_batch1_platform(platform)
}

/// Keyring key namespace for batch-1 platforms (preserves existing Bluesky/X slots).
pub fn social_key_ref(platform: &str, slot: &str) -> String {
    format!("social:{platform}:{slot}")
}

/// Write a secret to OS Keychain enforcing the Windows Credential Manager size bound.
pub fn save_secret_bounded(
    keyring: &dyn KeyringStore,
    platform: &str,
    slot: &str,
    raw: &str,
) -> Result<(), SocialAdapterError> {
    if raw.len() >= MAX_KEYRING_SECRET_BYTES {
        return Err(SocialAdapterError::new(
            "credential_too_large",
            "Credential exceeds the OS Keychain storage limit.",
        ));
    }
    let key_ref = social_key_ref(platform, slot);
    keyring
        .set(&key_ref, &SecretString::new(raw.to_string()))
        .map_err(|_| {
            SocialAdapterError::new(
                "keyring_error",
                "Could not store credential in the OS Keychain.",
            )
        })
}

pub fn load_secret(keyring: &dyn KeyringStore, platform: &str, slot: &str) -> Result<Option<SecretString>, SocialAdapterError> {
    let key_ref = social_key_ref(platform, slot);
    match keyring.get(&key_ref) {
        Ok(secret) => Ok(Some(secret)),
        Err(KeyringError::NotFound) => Ok(None),
        Err(_) => Err(SocialAdapterError::new(
            "keyring_error",
            "Could not read credential from the OS Keychain.",
        )),
    }
}

pub fn delete_secret(keyring: &dyn KeyringStore, platform: &str, slot: &str) {
    let key_ref = social_key_ref(platform, slot);
    let _ = keyring.delete(&key_ref);
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SocialTarget {
    pub id: String,
    pub label: String,
}

/// Non-secret metadata persisted in `<data_root>/social/<platform>.json`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SocialAccountMeta {
    pub platform: String,
    pub auth_mode: String,
    pub account_id: String,
    pub handle: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance_host: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_target_id: Option<String>,
    #[serde(default)]
    pub targets: Vec<SocialTarget>,
    #[serde(default)]
    pub relays: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub char_limit: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chat_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bunker_connected_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token_expires_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audit_tier: Option<String>,
    /// Non-secret platform-specific metadata (e.g. group_id, phone_number_id, publication_subdomain).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub extra: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_author: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub safe_domain_url: Option<String>,
    pub updated_at: String,
}

fn meta_path(root: &Path, platform: &str) -> PathBuf {
    root.join("social").join(format!("{platform}.json"))
}

pub fn save_meta(root: &Path, meta: &SocialAccountMeta) -> Result<(), SocialAdapterError> {
    let path = meta_path(root, &meta.platform);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|_| {
            SocialAdapterError::new("storage_error", "Could not create social metadata directory.")
        })?;
    }
    let bytes = serde_json::to_vec_pretty(meta).map_err(|_| {
        SocialAdapterError::new("storage_error", "Could not serialize social metadata.")
    })?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, bytes).map_err(|_| {
        SocialAdapterError::new("storage_error", "Could not write social metadata.")
    })?;
    std::fs::rename(&tmp, &path).map_err(|_| {
        SocialAdapterError::new("storage_error", "Could not commit social metadata.")
    })
}

pub fn load_meta(root: &Path, platform: &str) -> Result<Option<SocialAccountMeta>, SocialAdapterError> {
    let path = meta_path(root, platform);
    match std::fs::read_to_string(&path) {
        Ok(raw) => {
            let meta: SocialAccountMeta = serde_json::from_str(&raw).map_err(|_| {
                SocialAdapterError::new("storage_error", "Saved social account metadata is corrupted.")
            })?;
            Ok(Some(meta))
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(SocialAdapterError::new(
            "storage_error",
            "Could not read social account metadata.",
        )),
    }
}

pub fn delete_meta(root: &Path, platform: &str) {
    let _ = std::fs::remove_file(meta_path(root, platform));
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SocialAdapterError {
    pub kind: &'static str,
    pub message: String,
    pub uncertain_outcome: bool,
}

impl SocialAdapterError {
    pub fn new(kind: &'static str, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
            uncertain_outcome: false,
        }
    }

    pub fn unknown(message: impl Into<String>) -> Self {
        Self {
            kind: "unknown_outcome",
            message: message.into(),
            uncertain_outcome: true,
        }
    }
}

impl std::fmt::Display for SocialAdapterError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SocialStatusInfo {
    pub platform: String,
    pub status: String,
    pub handle: Option<String>,
    pub account_id: Option<String>,
    pub auth_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance_host: Option<String>,
    #[serde(default)]
    pub targets: Vec<SocialTarget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub char_limit: Option<usize>,
    pub checked_at: String,
}

impl SocialStatusInfo {
    pub fn disconnected(platform: &str, checked_at: String) -> Self {
        Self {
            platform: platform.to_string(),
            status: "disconnected".to_string(),
            handle: None,
            account_id: None,
            auth_mode: None,
            instance_host: None,
            targets: Vec::new(),
            char_limit: None,
            checked_at,
        }
    }

    pub fn to_json(&self) -> Value {
        let mut obj = serde_json::json!({
            "platform": self.platform,
            "status": self.status,
            "handle": self.handle,
            "account_id": self.account_id,
            "auth_mode": self.auth_mode,
            "checked_at": self.checked_at,
        });
        if let Some(ref host) = self.instance_host {
            obj["instance_host"] = Value::String(host.clone());
        }
        if !self.targets.is_empty() {
            obj["targets"] = serde_json::to_value(&self.targets).unwrap_or(Value::Array(vec![]));
        }
        if let Some(limit) = self.char_limit {
            obj["char_limit"] = Value::Number(limit.into());
        }
        obj
    }
}

#[derive(Debug, Clone, Default)]
pub struct SocialPublishRequest {
    pub text: String,
    pub title: Option<String>,
    pub tags: Vec<String>,
    pub target_id: Option<String>,
    pub publish_mode: String,
    pub content_format: Option<String>,
    pub ai_media_kind: crate::platform_registry::AiMediaKind,
    pub ai_disclosure_selected: bool,
    pub has_media_caption: bool,
    pub media_url: Option<String>,
    pub media_urls: Vec<String>,
    pub media_artifact_id: Option<String>,
    pub media_base64: Option<String>,
    pub media_width: Option<u32>,
    pub media_height: Option<u32>,
    pub media_bytes: Option<usize>,
    pub media_mime: Option<String>,
    pub media_filename: Option<String>,
    pub media_raw_bytes: Option<Vec<u8>>,
    pub alt_text: Option<String>,
    pub destination_url: Option<String>,
    pub announcement_color: Option<String>,
    pub use_sandbox: bool,
    pub privacy_status: Option<String>,
    pub disable_comment: bool,
    pub disable_duet: bool,
    pub disable_stitch: bool,
    pub genre: Option<String>,
    pub digest: Option<String>,
    pub content_source_url: Option<String>,
    pub podcast_season: Option<u32>,
    pub podcast_episode: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PodcastExportPayload {
    pub feed_path: String,
    pub item_xml: String,
    pub show_notes: String,
    pub warnings: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ai_audio_reminder: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub official_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SocialPublishOutcome {
    pub external_id: String,
    pub url: Option<String>,
    pub handle: Option<String>,
    pub publish_mode: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PermissionProbeResult {
    pub ok: bool,
    pub can_post: Option<bool>,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub creator_info: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PreflightCheckItem {
    pub id: String,
    pub ok: bool,
    /// `"pass"` | `"warn"` | `"block"`
    pub level: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SocialPreflightOutcome {
    pub ok: bool,
    pub checks: Vec<PreflightCheckItem>,
    pub measured: usize,
    pub limit: usize,
    pub length_unit: String,
    pub bytes: usize,
    pub byte_limit: usize,
    pub ai_disclosure_hint: AiDisclosureHint,
}
