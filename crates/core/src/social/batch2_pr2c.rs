//! Batch-2 PR-2c video and audio social platform adapters (3 platforms):
//! YouTube (Data API v3 resumable upload), TikTok (Login Kit Desktop + Content
//! Posting API), and SoundCloud (OAuth 2.1 + single-use rotating refresh tokens).
//!
//! Security & correctness rules:
//! - All binary uploads (YouTube video, TikTok video chunks, SoundCloud audio
//!   multipart) transmit **raw decoded binary bytes** via `execute_bytes` — never
//!   base64 text.
//! - Dynamically returned upload URLs (YouTube `Location`, TikTok `upload_url`)
//!   are strictly validated as public HTTPS URLs on expected hosts before any
//!   bytes are sent (SSRF guard).
//! - SoundCloud uses `Authorization: OAuth <token>` (NOT `Bearer`) and persists
//!   rotated single-use refresh tokens atomically before returning.
//! - TikTok enforces mandatory `creator_info/query` and an explicit
//!   `privacy_level` with NO default.
//! - Errors never echo access tokens, refresh tokens, client secrets, or raw
//!   provider token prefixes.

use std::path::Path;

use serde_json::{json, Value};

use crate::adapter_config::rfc3339_now;
use crate::keyring::KeyringStore;
use crate::platform_registry::evaluate_ai_disclosure_hint;
use crate::social::http::{SocialHttpBytesRequest, SocialHttpRequest, SocialHttpTransport};
use crate::social::oauth2::{refresh_oauth2_token, static_oauth2_provider_config};
use crate::social::{
    delete_meta, delete_secret, load_meta, load_secret, save_meta, save_secret_bounded,
    PermissionProbeResult, PreflightCheckItem, SocialAccountMeta, SocialAdapterError,
    SocialPreflightOutcome, SocialPublishOutcome, SocialPublishRequest, SocialStatusInfo,
};
use crate::x_crypto::base64_decode;

pub const YOUTUBE_CHANNELS_URL: &str =
    "https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true";
pub const YOUTUBE_RESUMABLE_UPLOAD_URL: &str =
    "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status";

pub const TIKTOK_CREATOR_INFO_URL: &str =
    "https://open.tiktokapis.com/v2/post/publish/creator_info/query/";
pub const TIKTOK_VIDEO_INIT_URL: &str =
    "https://open.tiktokapis.com/v2/post/publish/video/init/";
pub const TIKTOK_PHOTO_INIT_URL: &str =
    "https://open.tiktokapis.com/v2/post/publish/content/init/";

pub const SOUNDCLOUD_ME_URL: &str = "https://api.soundcloud.com/me";
pub const SOUNDCLOUD_TRACKS_URL: &str = "https://api.soundcloud.com/tracks";

/// TikTok single-chunk threshold (64 MB).
pub const TIKTOK_SINGLE_CHUNK_MAX_BYTES: usize = 64 * 1024 * 1024;
/// TikTok multi-chunk target size (10 MB; final chunk absorbs remainder).
pub const TIKTOK_MULTI_CHUNK_BYTES: usize = 10 * 1024 * 1024;
/// SoundCloud maximum audio upload size (4 GB).
pub const SOUNDCLOUD_MAX_FILE_BYTES: usize = 4 * 1024 * 1024 * 1024;

const SUPPORTED_AUDIO_EXTENSIONS: &[&str] = &[
    "aiff", "aif", "wav", "flac", "ogg", "mp2", "mp3", "aac", "amr", "wma",
];

fn req_str(params: &Value, key: &str) -> Result<String, SocialAdapterError> {
    params
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .ok_or_else(|| SocialAdapterError::new("invalid_params", format!("{key} is required.")))
}

fn opt_str(params: &Value, key: &str) -> Option<String> {
    params
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn is_token_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.')
}

/// Redact known provider token prefixes (`ya29.`, `1//`, `act.`, `rft.`) and any
/// explicitly supplied secret values.
pub fn redact_pr2c_tokens(input: &str, extra_secrets: &[&str]) -> String {
    let mut out = input.to_string();
    for secret in extra_secrets {
        let trimmed = secret.trim();
        if trimmed.len() >= 4 && out.contains(trimmed) {
            out = out.replace(trimmed, "[redacted]");
        }
    }
    const PREFIXES: &[&str] = &["ya29.", "1//", "act.", "rft."];
    let mut result = String::with_capacity(out.len());
    let mut i = 0;
    let bytes = out.as_bytes();
    while i < bytes.len() {
        let matched = PREFIXES.iter().find(|p| out[i..].starts_with(**p));
        if let Some(prefix) = matched {
            let start = i;
            let prev_is_tok = start > 0 && is_token_char(bytes[start - 1]);
            let mut end = i + prefix.len();
            while end < bytes.len() && is_token_char(bytes[end]) {
                end += 1;
            }
            if !prev_is_tok && end - start >= 10 {
                result.push_str("[redacted]");
                i = end;
                continue;
            }
        }
        let ch = out[i..].chars().next().unwrap();
        result.push(ch);
        i += ch.len_utf8();
    }
    result
}

fn redact_err(err: SocialAdapterError, secrets: &[&str]) -> SocialAdapterError {
    SocialAdapterError {
        kind: err.kind,
        message: redact_pr2c_tokens(&err.message, secrets),
        uncertain_outcome: err.uncertain_outcome,
    }
}

/// SSRF guard for YouTube resumable upload `Location` URLs.
pub fn validate_youtube_upload_url(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim();
    let (parsed, _) = crevv_adapters::validate_public_url_443(trimmed, "https")
        .map_err(|_| "YouTube upload URL must be a valid HTTPS URL on port 443.")?;
    let host = parsed
        .host_str()
        .map(|h| h.to_ascii_lowercase())
        .unwrap_or_default();
    if host == "www.googleapis.com" || host.ends_with(".googleapis.com") {
        Ok(trimmed.to_string())
    } else {
        Err("YouTube upload URL host is not allowed.")
    }
}

/// SSRF guard for TikTok Content Posting `upload_url` values.
pub fn validate_tiktok_upload_url(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim();
    let (parsed, _) = crevv_adapters::validate_public_url_443(trimmed, "https")
        .map_err(|_| "TikTok upload URL must be a valid HTTPS URL on port 443.")?;
    let host = parsed
        .host_str()
        .map(|h| h.to_ascii_lowercase())
        .unwrap_or_default();
    if host == "open-upload.tiktokapis.com"
        || host.ends_with(".tiktokapis.com")
        || host.ends_with(".tiktokv.com")
    {
        Ok(trimmed.to_string())
    } else {
        Err("TikTok upload URL host is not allowed.")
    }
}

/// Compute TikTok `FILE_UPLOAD` `(chunk_size, total_chunk_count)`.
///
/// Files `<= 64 MB` upload in a single chunk. Larger files use 10 MB chunks,
/// with `total_chunk_count = floor(total / chunk_size)` so the final chunk
/// absorbs the remainder (per TikTok Content Posting API specification).
pub fn compute_tiktok_chunks(total_bytes: usize) -> (usize, usize) {
    if total_bytes <= TIKTOK_SINGLE_CHUNK_MAX_BYTES {
        (total_bytes.max(1), 1)
    } else {
        let count = (total_bytes / TIKTOK_MULTI_CHUNK_BYTES).max(1);
        (TIKTOK_MULTI_CHUNK_BYTES, count)
    }
}

fn decode_media_base64(raw: &str) -> Result<Vec<u8>, SocialAdapterError> {
    let trimmed = raw.trim();
    let payload = if let Some(rest) = trimmed.strip_prefix("data:") {
        rest.split_once(";base64,")
            .map(|(_, b64)| b64)
            .unwrap_or(trimmed)
    } else {
        trimmed
    };
    let compact: String = payload.chars().filter(|c| !c.is_whitespace()).collect();
    if compact.is_empty() {
        return Err(SocialAdapterError::new(
            "invalid_params",
            "Media payload is empty.",
        ));
    }
    base64_decode(&compact).ok_or_else(|| {
        SocialAdapterError::new("invalid_params", "Media payload is not valid base64.")
    })
}

/// Extract raw decoded binary bytes from a publish request.
/// Never returns base64 text.
fn resolve_raw_media_bytes(req: &SocialPublishRequest) -> Result<Vec<u8>, SocialAdapterError> {
    if let Some(ref raw) = req.media_raw_bytes {
        if !raw.is_empty() {
            return Ok(raw.clone());
        }
    }
    if let Some(ref b64) = req.media_base64 {
        return decode_media_base64(b64);
    }
    Err(SocialAdapterError::new(
        "content_rejected",
        "A local media file is required for this platform.",
    ))
}

fn has_media_ref(req: &SocialPublishRequest) -> bool {
    req.media_raw_bytes.as_ref().is_some_and(|b| !b.is_empty())
        || req
            .media_base64
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty())
        || req
            .media_artifact_id
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty())
        || req.media_bytes.is_some_and(|n| n > 0)
}

fn is_supported_audio_mime_or_ext(mime: Option<&str>, filename: Option<&str>) -> bool {
    if let Some(m) = mime {
        let lower = m.trim().to_ascii_lowercase();
        if lower.starts_with("audio/")
            || matches!(
                lower.as_str(),
                "application/ogg" | "application/x-flac"
            )
        {
            return true;
        }
    }
    if let Some(name) = filename {
        if let Some((_, ext)) = name.rsplit_once('.') {
            if SUPPORTED_AUDIO_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()) {
                return true;
            }
        }
    }
    false
}

fn is_image_mime(mime: Option<&str>) -> bool {
    mime.is_some_and(|m| m.trim().to_ascii_lowercase().starts_with("image/"))
}

fn is_video_mime(mime: Option<&str>) -> bool {
    mime.is_some_and(|m| m.trim().to_ascii_lowercase().starts_with("video/"))
}

fn push_check(
    checks: &mut Vec<PreflightCheckItem>,
    id: &str,
    ok: bool,
    level: &str,
    message: impl AsRef<str>,
) {
    checks.push(PreflightCheckItem {
        id: id.into(),
        ok,
        level: level.into(),
        message: message.as_ref().to_string(),
        detail: None,
    });
}

fn build_soundcloud_multipart(
    boundary: &str,
    fields: &[(&str, &str)],
    file_field: &str,
    filename: &str,
    content_type: &str,
    raw_bytes: &[u8],
) -> Vec<u8> {
    let mut body = Vec::with_capacity(raw_bytes.len() + 1024);
    for (name, value) in fields {
        body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
        body.extend_from_slice(
            format!("Content-Disposition: form-data; name=\"{name}\"\r\n\r\n").as_bytes(),
        );
        body.extend_from_slice(value.as_bytes());
        body.extend_from_slice(b"\r\n");
    }
    let safe_name = filename.replace('"', "_");
    body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
    body.extend_from_slice(
        format!(
            "Content-Disposition: form-data; name=\"{file_field}\"; filename=\"{safe_name}\"\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(format!("Content-Type: {content_type}\r\n\r\n").as_bytes());
    body.extend_from_slice(raw_bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    body
}

fn parse_tiktok_creator_info(json: &Value) -> Result<Value, SocialAdapterError> {
    let data = json.get("data").unwrap_or(json);
    let nickname = data
        .get("creator_nickname")
        .and_then(Value::as_str)
        .unwrap_or("TikTok Creator");
    let options: Vec<String> = data
        .get("privacy_level_options")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let max_dur = data
        .get("max_video_post_duration_sec")
        .and_then(Value::as_u64);
    let comment_disabled = data
        .get("comment_disabled")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let duet_disabled = data
        .get("duet_disabled")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let stitch_disabled = data
        .get("stitch_disabled")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let is_unaudited = options.len() == 1 && options[0] == "SELF_ONLY";
    Ok(json!({
        "creator_nickname": nickname,
        "privacy_level_options": options,
        "max_video_post_duration_sec": max_dur,
        "comment_disabled": comment_disabled,
        "duet_disabled": duet_disabled,
        "stitch_disabled": stitch_disabled,
        "is_unaudited": is_unaudited,
    }))
}

fn query_tiktok_creator_info(
    token: &str,
    http: &mut dyn SocialHttpTransport,
) -> Result<Value, SocialAdapterError> {
    let resp = http
        .execute(&SocialHttpRequest {
            method: "POST".into(),
            url: TIKTOK_CREATOR_INFO_URL.into(),
            headers: vec![("Authorization".into(), format!("Bearer {token}"))],
            body: Some("{}".into()),
            form_encoded: false, max_response_bytes: None,
        })
        .map_err(|e| SocialAdapterError::new("network", redact_pr2c_tokens(e.message, &[token])))?;
    if resp.status == 401 {
        return Err(SocialAdapterError::new(
            "auth_expired",
            "TikTok access token expired or was revoked. Reconnect your account.",
        ));
    }
    if resp.status == 429 {
        return Err(SocialAdapterError::new(
            "rate_limited",
            "TikTok rate limit reached. Wait a moment and try again.",
        ));
    }
    if !(200..300).contains(&resp.status) {
        return Err(SocialAdapterError::new(
            "publish_failed",
            format!("TikTok creator info query failed (HTTP {}).", resp.status),
        ));
    }
    let body = resp.json().ok_or_else(|| {
        SocialAdapterError::new("invalid_response", "Invalid TikTok creator info response.")
    })?;
    if let Some(code) = body.pointer("/error/code").and_then(Value::as_str) {
        if code != "ok" && !code.is_empty() {
            return Err(map_tiktok_error_code(code));
        }
    }
    parse_tiktok_creator_info(&body)
}

fn map_tiktok_error_code(code: &str) -> SocialAdapterError {
    match code {
        "spam_risk_too_many_posts" => SocialAdapterError::new(
            "rate_limited",
            "TikTok rejected this post: too many posts in a short window (spam_risk_too_many_posts).",
        ),
        "reached_active_user_cap" => SocialAdapterError::new(
            "rate_limited",
            "TikTok unaudited client reached its daily active user cap (reached_active_user_cap).",
        ),
        "access_token_invalid" | "scope_not_authorized" => SocialAdapterError::new(
            "auth_expired",
            "TikTok access token is invalid or missing required scopes. Reconnect your account.",
        ),
        "unaudited_client_can_only_post_to_private_accounts" => SocialAdapterError::new(
            "content_rejected",
            "Unaudited TikTok clients can only post with SELF_ONLY visibility.",
        ),
        _ => SocialAdapterError::new(
            "publish_failed",
            format!("TikTok rejected the request ({code})."),
        ),
    }
}

/// Probe creator info for TikTok (`social.probe_permissions`).
pub fn probe_permissions_pr2c(
    platform: &str,
    root: &Path,
    keyring: &dyn KeyringStore,
    http: &mut dyn SocialHttpTransport,
) -> Result<PermissionProbeResult, SocialAdapterError> {
    if platform != "tiktok" {
        return Err(SocialAdapterError::new(
            "unsupported",
            "Permission probe is only supported for TikTok in this group.",
        ));
    }
    let _meta = load_meta(root, "tiktok")?
        .ok_or_else(|| SocialAdapterError::new("not_connected", "Connect TikTok first."))?;
    let token = load_secret(keyring, "tiktok", "access")?
        .ok_or_else(|| SocialAdapterError::new("auth_expired", "TikTok access token missing."))?;
    let info = query_tiktok_creator_info(token.expose(), http)?;
    let nickname = info
        .get("creator_nickname")
        .and_then(Value::as_str)
        .unwrap_or("TikTok Creator");
    let unaudited = info
        .get("is_unaudited")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let summary = if unaudited {
        format!("{nickname} — Sandbox / Private Only (unaudited)")
    } else {
        format!("{nickname} — ready to post")
    };
    Ok(PermissionProbeResult {
        ok: true,
        can_post: Some(true),
        summary,
        creator_info: Some(info),
    })
}

pub fn connect_pr2c(
    platform: &str,
    params: &Value,
    root: &Path,
    keyring: &dyn KeyringStore,
    http: &mut dyn SocialHttpTransport,
    _now_secs: u64,
) -> Result<SocialStatusInfo, SocialAdapterError> {
    let checked_at = rfc3339_now();
    let access_token = req_str(params, "access_token")?;
    let refresh_token = opt_str(params, "refresh_token");
    let client_id = opt_str(params, "client_id").or_else(|| opt_str(params, "client_key"));
    let client_secret = opt_str(params, "client_secret");
    let token_expires_at = params.get("token_expires_at").and_then(Value::as_u64);

    match platform {
        "youtube" => {
            let resp = http
                .execute(&SocialHttpRequest {
                    method: "GET".into(),
                    url: YOUTUBE_CHANNELS_URL.into(),
                    headers: vec![("Authorization".into(), format!("Bearer {access_token}"))],
                    body: None,
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|e| {
                    SocialAdapterError::new(
                        "network",
                        redact_pr2c_tokens(e.message, &[&access_token]),
                    )
                })?;
            if resp.status == 401 {
                return Err(SocialAdapterError::new(
                    "auth_expired",
                    "YouTube rejected the access token. Reconnect your account.",
                ));
            }
            if !(200..300).contains(&resp.status) {
                return Err(SocialAdapterError::new(
                    "invalid_credentials",
                    format!("Could not verify YouTube channel (HTTP {}).", resp.status),
                ));
            }
            let body = resp.json().unwrap_or(Value::Null);
            let channel_id = body
                .pointer("/items/0/id")
                .and_then(Value::as_str)
                .unwrap_or("youtube-channel")
                .to_string();
            let handle = body
                .pointer("/items/0/snippet/title")
                .and_then(Value::as_str)
                .unwrap_or("YouTube Channel")
                .to_string();

            save_secret_bounded(keyring, "youtube", "access", &access_token)?;
            if let Some(ref r) = refresh_token {
                save_secret_bounded(keyring, "youtube", "refresh", r)?;
            }
            if let Some(ref cs) = client_secret {
                save_secret_bounded(keyring, "youtube", "client_secret", cs)?;
            }
            let meta = SocialAccountMeta {
                platform: "youtube".into(),
                auth_mode: "oauth2".into(),
                account_id: channel_id.clone(),
                handle: handle.clone(),
                client_id,
                token_expires_at,
                updated_at: checked_at.clone(),
                ..Default::default()
            };
            save_meta(root, &meta)?;
            Ok(SocialStatusInfo {
                platform: "youtube".into(),
                status: "connected".into(),
                handle: Some(handle),
                account_id: Some(channel_id),
                auth_mode: Some("oauth2".into()),
                instance_host: None,
                targets: Vec::new(),
                char_limit: Some(5000),
                checked_at,
            })
        }
        "tiktok" => {
            let info = query_tiktok_creator_info(&access_token, http)?;
            let handle = info
                .get("creator_nickname")
                .and_then(Value::as_str)
                .unwrap_or("TikTok Creator")
                .to_string();
            let is_unaudited = info
                .get("is_unaudited")
                .and_then(Value::as_bool)
                .unwrap_or(false);

            save_secret_bounded(keyring, "tiktok", "access", &access_token)?;
            if let Some(ref r) = refresh_token {
                save_secret_bounded(keyring, "tiktok", "refresh", r)?;
            }
            if let Some(ref cs) = client_secret {
                save_secret_bounded(keyring, "tiktok", "client_secret", cs)?;
            }
            let meta = SocialAccountMeta {
                platform: "tiktok".into(),
                auth_mode: "oauth2".into(),
                account_id: handle.clone(),
                handle: handle.clone(),
                client_id,
                token_expires_at,
                audit_tier: Some(if is_unaudited {
                    "unaudited".into()
                } else {
                    "standard".into()
                }),
                updated_at: checked_at.clone(),
                ..Default::default()
            };
            save_meta(root, &meta)?;
            Ok(SocialStatusInfo {
                platform: "tiktok".into(),
                status: "connected".into(),
                handle: Some(handle.clone()),
                account_id: Some(handle),
                auth_mode: Some("oauth2".into()),
                instance_host: None,
                targets: Vec::new(),
                char_limit: Some(2200),
                checked_at,
            })
        }
        "soundcloud" => {
            // SoundCloud requires `Authorization: OAuth <token>` (NOT Bearer).
            let resp = http
                .execute(&SocialHttpRequest {
                    method: "GET".into(),
                    url: SOUNDCLOUD_ME_URL.into(),
                    headers: vec![("Authorization".into(), format!("OAuth {access_token}"))],
                    body: None,
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|e| {
                    SocialAdapterError::new(
                        "network",
                        redact_pr2c_tokens(e.message, &[&access_token]),
                    )
                })?;
            if resp.status == 401 {
                return Err(SocialAdapterError::new(
                    "auth_expired",
                    "SoundCloud rejected the access token. Reconnect your account.",
                ));
            }
            if !(200..300).contains(&resp.status) {
                return Err(SocialAdapterError::new(
                    "invalid_credentials",
                    format!("Could not verify SoundCloud account (HTTP {}).", resp.status),
                ));
            }
            let body = resp.json().unwrap_or(Value::Null);
            let account_id = body
                .get("id")
                .map(|v| v.to_string())
                .unwrap_or_else(|| "soundcloud-user".into());
            let handle = body
                .get("username")
                .or_else(|| body.get("permalink"))
                .and_then(Value::as_str)
                .unwrap_or("SoundCloud Creator")
                .to_string();

            if let Some(ref r) = refresh_token {
                save_secret_bounded(keyring, "soundcloud", "refresh", r)?;
            }
            save_secret_bounded(keyring, "soundcloud", "access", &access_token)?;
            if let Some(ref cs) = client_secret {
                save_secret_bounded(keyring, "soundcloud", "client_secret", cs)?;
            }
            let meta = SocialAccountMeta {
                platform: "soundcloud".into(),
                auth_mode: "oauth2".into(),
                account_id: account_id.clone(),
                handle: handle.clone(),
                client_id,
                token_expires_at,
                updated_at: checked_at.clone(),
                ..Default::default()
            };
            save_meta(root, &meta)?;
            Ok(SocialStatusInfo {
                platform: "soundcloud".into(),
                status: "connected".into(),
                handle: Some(handle),
                account_id: Some(account_id),
                auth_mode: Some("oauth2".into()),
                instance_host: None,
                targets: Vec::new(),
                char_limit: Some(4000),
                checked_at,
            })
        }
        _ => Err(SocialAdapterError::new(
            "unsupported_platform",
            "Unsupported video/audio platform.",
        )),
    }
}

pub fn status_pr2c(
    platform: &str,
    root: &Path,
    keyring: &dyn KeyringStore,
    _now_secs: u64,
) -> Result<SocialStatusInfo, SocialAdapterError> {
    let checked_at = rfc3339_now();
    let Some(meta) = load_meta(root, platform)? else {
        return Ok(SocialStatusInfo::disconnected(platform, checked_at));
    };
    let has_token = load_secret(keyring, platform, "access")?.is_some();
    if !has_token {
        return Ok(SocialStatusInfo::disconnected(platform, checked_at));
    }
    Ok(SocialStatusInfo {
        platform: platform.to_string(),
        status: "connected".to_string(),
        handle: Some(meta.handle),
        account_id: Some(meta.account_id),
        auth_mode: Some(meta.auth_mode),
        instance_host: meta.instance_host,
        targets: meta.targets,
        char_limit: meta.char_limit,
        checked_at,
    })
}

pub fn disconnect_pr2c(platform: &str, root: &Path, keyring: &dyn KeyringStore) {
    for slot in ["access", "refresh", "client_secret"] {
        delete_secret(keyring, platform, slot);
    }
    delete_meta(root, platform);
}

pub fn preflight_pr2c(
    platform: &str,
    req: &SocialPublishRequest,
    meta: Option<&SocialAccountMeta>,
) -> SocialPreflightOutcome {
    let mut checks = Vec::new();
    let text = req.text.trim();
    let bytes = text.len();
    let ai_disclosure_hint =
        evaluate_ai_disclosure_hint(platform, req.ai_media_kind, req.ai_disclosure_selected);

    let (measured, limit, unit, byte_limit) = match platform {
        "youtube" => {
            let has_media = has_media_ref(req);
            if !has_media {
                push_check(
                    &mut checks,
                    "media_required",
                    false,
                    "block",
                    "YouTube requires a video file to upload.",
                );
            } else if req.media_mime.is_some() && !is_video_mime(req.media_mime.as_deref()) {
                push_check(
                    &mut checks,
                    "media_mime",
                    false,
                    "block",
                    "YouTube only accepts video files.",
                );
            } else {
                push_check(&mut checks, "media_required", true, "pass", "Video file attached.");
            }
            let title = req.title.as_deref().unwrap_or("").trim();
            let title_len = title.chars().count();
            if title.is_empty() {
                push_check(&mut checks, "title", false, "block", "YouTube video title is required.");
            } else if title_len > 100 {
                push_check(
                    &mut checks,
                    "title",
                    false,
                    "block",
                    "YouTube title must be 100 characters or fewer.",
                );
            } else {
                push_check(&mut checks, "title", true, "pass", "Title length is valid.");
            }
            let desc_ok = bytes <= 5000;
            push_check(
                &mut checks,
                "description_bytes",
                desc_ok,
                if desc_ok { "pass" } else { "block" },
                if desc_ok {
                    "Description fits within 5,000 UTF-8 bytes."
                } else {
                    "YouTube description exceeds 5,000 UTF-8 bytes."
                },
            );
            let tags_total: usize = req.tags.iter().map(|t| t.chars().count()).sum();
            let tags_ok = tags_total <= 500;
            push_check(
                &mut checks,
                "tags_length",
                tags_ok,
                if tags_ok { "pass" } else { "block" },
                if tags_ok {
                    "Tags fit within 500 characters."
                } else {
                    "YouTube tags total exceeds 500 characters."
                },
            );
            let privacy = req
                .privacy_status
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("private");
            let privacy_ok = matches!(privacy, "public" | "unlisted" | "private");
            push_check(
                &mut checks,
                "privacy_status",
                privacy_ok,
                if privacy_ok { "pass" } else { "block" },
                if privacy_ok {
                    "Privacy status is valid."
                } else {
                    "YouTube privacy status must be public, unlisted, or private."
                },
            );
            (bytes, 5000, "bytes", 5000)
        }
        "tiktok" => {
            let photo_mode = is_image_mime(req.media_mime.as_deref());
            if !has_media_ref(req) {
                push_check(
                    &mut checks,
                    "media_required",
                    false,
                    "block",
                    "TikTok requires a video or photo file (text-only posts are not supported).",
                );
            } else {
                push_check(&mut checks, "media_required", true, "pass", "Media file attached.");
            }
            let measured = if photo_mode {
                text.chars().count()
            } else {
                text.encode_utf16().count()
            };
            let limit = if photo_mode { 4000 } else { 2200 };
            let unit = if photo_mode { "chars" } else { "utf16_units" };
            let cap_ok = measured <= limit;
            push_check(
                &mut checks,
                "caption_limit",
                cap_ok,
                if cap_ok { "pass" } else { "block" },
                if cap_ok {
                    "Caption fits within TikTok limits."
                } else if photo_mode {
                    "TikTok photo description exceeds 4,000 characters."
                } else {
                    "TikTok video caption exceeds 2,200 UTF-16 code units."
                },
            );
            let privacy = req
                .privacy_status
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            match privacy {
                None => push_check(
                    &mut checks,
                    "privacy_level",
                    false,
                    "block",
                    "Select a TikTok privacy level before publishing (no default is pre-selected).",
                ),
                Some("SELF_ONLY") => push_check(
                    &mut checks,
                    "privacy_level",
                    true,
                    "warn",
                    "Sandbox / Private Only (unaudited): this post will be visible only to you.",
                ),
                Some(_) => push_check(
                    &mut checks,
                    "privacy_level",
                    true,
                    "pass",
                    "Explicit TikTok privacy level selected.",
                ),
            }
            if meta.and_then(|m| m.audit_tier.as_deref()) == Some("unaudited") {
                push_check(
                    &mut checks,
                    "audit_tier",
                    true,
                    "warn",
                    "TikTok app is unaudited — posts are restricted to SELF_ONLY until Direct Post Audit.",
                );
            }
            (measured, limit, unit, 8800)
        }
        "soundcloud" => {
            if !has_media_ref(req) {
                push_check(
                    &mut checks,
                    "audio_required",
                    false,
                    "block",
                    "SoundCloud requires a supported audio file.",
                );
            } else if !is_supported_audio_mime_or_ext(
                req.media_mime.as_deref(),
                req.media_filename.as_deref(),
            ) {
                push_check(
                    &mut checks,
                    "audio_format",
                    false,
                    "block",
                    "Unsupported audio format. Use AIFF, WAV, FLAC, OGG, MP2, MP3, AAC, AMR, or WMA.",
                );
            } else {
                push_check(
                    &mut checks,
                    "audio_required",
                    true,
                    "pass",
                    "Supported audio file attached.",
                );
            }
            let file_size = req
                .media_raw_bytes
                .as_ref()
                .map(|b| b.len())
                .or(req.media_bytes)
                .unwrap_or(0);
            if file_size > SOUNDCLOUD_MAX_FILE_BYTES {
                push_check(
                    &mut checks,
                    "audio_size",
                    false,
                    "block",
                    "SoundCloud audio file exceeds the 4 GB limit.",
                );
            }
            let title = req.title.as_deref().unwrap_or("").trim();
            let title_len = title.chars().count();
            if title.is_empty() {
                push_check(&mut checks, "title", false, "block", "SoundCloud track title is required.");
            } else if title_len > 255 {
                push_check(
                    &mut checks,
                    "title",
                    false,
                    "block",
                    "SoundCloud track title must be 255 characters or fewer.",
                );
            } else {
                push_check(&mut checks, "title", true, "pass", "Track title length is valid.");
            }
            let chars = text.chars().count();
            let desc_ok = chars <= 4000;
            push_check(
                &mut checks,
                "description",
                desc_ok,
                if desc_ok { "pass" } else { "block" },
                if desc_ok {
                    "Track description fits within 4,000 characters."
                } else {
                    "SoundCloud description exceeds 4,000 characters."
                },
            );
            (chars, 4000, "chars", 16000)
        }
        _ => (text.chars().count(), 4000, "chars", 16000),
    };

    let ok = checks.iter().all(|c| c.level != "block");
    SocialPreflightOutcome {
        ok,
        checks,
        measured,
        limit,
        length_unit: unit.into(),
        bytes,
        byte_limit,
        ai_disclosure_hint,
    }
}

pub fn publish_pr2c(
    platform: &str,
    req: &SocialPublishRequest,
    root: &Path,
    keyring: &dyn KeyringStore,
    http: &mut dyn SocialHttpTransport,
    now_secs: u64,
) -> Result<SocialPublishOutcome, SocialAdapterError> {
    let meta = load_meta(root, platform)?
        .ok_or_else(|| SocialAdapterError::new("not_connected", "Connect this platform first."))?;
    match platform {
        "youtube" => publish_youtube(req, &meta, keyring, http),
        "tiktok" => publish_tiktok(req, &meta, keyring, http),
        "soundcloud" => publish_soundcloud(req, &meta, root, keyring, http, now_secs),
        _ => Err(SocialAdapterError::new(
            "unsupported_platform",
            "Unsupported video/audio platform.",
        )),
    }
}

fn publish_youtube(
    req: &SocialPublishRequest,
    meta: &SocialAccountMeta,
    keyring: &dyn KeyringStore,
    http: &mut dyn SocialHttpTransport,
) -> Result<SocialPublishOutcome, SocialAdapterError> {
    let token = load_secret(keyring, "youtube", "access")?
        .ok_or_else(|| SocialAdapterError::new("auth_expired", "YouTube access token missing."))?;
    let tok = token.expose();
    let raw_bytes = resolve_raw_media_bytes(req)?;
    let content_type = req
        .media_mime
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("video/mp4");
    let title = req
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SocialAdapterError::new("content_rejected", "YouTube title is required."))?;
    let privacy = req
        .privacy_status
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("private");
    if !matches!(privacy, "public" | "unlisted" | "private") {
        return Err(SocialAdapterError::new(
            "content_rejected",
            "YouTube privacy status must be public, unlisted, or private.",
        ));
    }

    let payload = json!({
        "snippet": {
            "title": title,
            "description": req.text.trim(),
            "tags": req.tags,
        },
        "status": {
            "privacyStatus": privacy,
            "containsSyntheticMedia": req.ai_disclosure_selected,
        },
    });

    let init = http
        .execute_with_headers(&SocialHttpRequest {
            method: "POST".into(),
            url: YOUTUBE_RESUMABLE_UPLOAD_URL.into(),
            headers: vec![
                ("Authorization".into(), format!("Bearer {tok}")),
                ("X-Upload-Content-Type".into(), content_type.to_string()),
                ("X-Upload-Content-Length".into(), raw_bytes.len().to_string()),
            ],
            body: Some(payload.to_string()),
            form_encoded: false, max_response_bytes: None,
        })
        .map_err(|e| SocialAdapterError::new("network", redact_pr2c_tokens(e.message, &[tok])))?;

    if init.status == 401 {
        return Err(SocialAdapterError::new(
            "auth_expired",
            "YouTube access token expired or was revoked. Reconnect your account.",
        ));
    }
    if init.status == 429
        || (init.status == 403 && init.body.contains("quotaExceeded"))
    {
        return Err(SocialAdapterError::new(
            "rate_limited",
            "YouTube daily upload quota exceeded (default bucket: 100 uploads/day/project).",
        ));
    }
    if !(200..300).contains(&init.status) {
        return Err(SocialAdapterError::new(
            "publish_failed",
            redact_pr2c_tokens(
                &format!("YouTube upload initialization failed (HTTP {}).", init.status),
                &[tok],
            ),
        ));
    }

    let location = init.header("location").ok_or_else(|| {
        SocialAdapterError::new(
            "invalid_response",
            "YouTube did not return a resumable upload Location header.",
        )
    })?;
    let upload_url = validate_youtube_upload_url(location)
        .map_err(|msg| SocialAdapterError::new("invalid_url", msg))?;

    let put = http
        .execute_bytes(&SocialHttpBytesRequest {
            method: "PUT".into(),
            url: upload_url,
            headers: vec![
                ("Content-Type".into(), content_type.to_string()),
                ("Content-Length".into(), raw_bytes.len().to_string()),
            ],
            body: raw_bytes,
        })
        .map_err(|e| {
            SocialAdapterError::unknown(redact_pr2c_tokens(
                &format!("YouTube upload outcome is uncertain: {}", e.message),
                &[tok],
            ))
        })?;

    if put.status == 401 {
        return Err(SocialAdapterError::new(
            "auth_expired",
            "YouTube access token expired during upload. Reconnect your account.",
        ));
    }
    if put.status == 429
        || (put.status == 403 && put.body.contains("quotaExceeded"))
    {
        return Err(SocialAdapterError::new(
            "rate_limited",
            "YouTube daily upload quota exceeded (default bucket: 100 uploads/day/project).",
        ));
    }
    if put.status >= 500 {
        return Err(SocialAdapterError::unknown(
            "YouTube returned a server error after upload began. Check YouTube Studio before retrying.",
        ));
    }
    if !(200..300).contains(&put.status) {
        return Err(SocialAdapterError::new(
            "publish_failed",
            format!("YouTube video upload failed (HTTP {}).", put.status),
        ));
    }
    let body = put.json().unwrap_or(Value::Null);
    let video_id = body
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("youtube-video")
        .to_string();
    Ok(SocialPublishOutcome {
        url: Some(format!("https://www.youtube.com/watch?v={video_id}")),
        external_id: video_id,
        handle: Some(meta.handle.clone()),
        publish_mode: privacy.to_string(),
    })
}

fn publish_tiktok(
    req: &SocialPublishRequest,
    meta: &SocialAccountMeta,
    keyring: &dyn KeyringStore,
    http: &mut dyn SocialHttpTransport,
) -> Result<SocialPublishOutcome, SocialAdapterError> {
    let token = load_secret(keyring, "tiktok", "access")?
        .ok_or_else(|| SocialAdapterError::new("auth_expired", "TikTok access token missing."))?;
    let tok = token.expose();

    let privacy = req
        .privacy_status
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            SocialAdapterError::new(
                "content_rejected",
                "Explicit privacy_level selection is required before posting to TikTok.",
            )
        })?;

    // Mandatory creator_info/query check before init.
    let info = query_tiktok_creator_info(tok, http).map_err(|e| redact_err(e, &[tok]))?;
    let allowed_privacy: Vec<&str> = info
        .get("privacy_level_options")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    if !allowed_privacy.is_empty() && !allowed_privacy.contains(&privacy) {
        return Err(SocialAdapterError::new(
            "content_rejected",
            format!("Selected privacy_level ({privacy}) is not allowed for this TikTok account."),
        ));
    }

    let raw_bytes = resolve_raw_media_bytes(req)?;
    let total_size = raw_bytes.len();
    let is_photo = is_image_mime(req.media_mime.as_deref());
    let content_type = req
        .media_mime
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(if is_photo { "image/jpeg" } else { "video/mp4" });

    let (init_url, init_payload) = if is_photo {
        (
            TIKTOK_PHOTO_INIT_URL,
            json!({
                "post_mode": "DIRECT_POST",
                "media_type": "PHOTO",
                "is_aigc": req.ai_disclosure_selected,
                "post_info": {
                    "title": req.title.as_deref().unwrap_or(""),
                    "description": req.text.trim(),
                    "privacy_level": privacy,
                    "disable_comment": req.disable_comment,
                },
                "source_info": {
                    "source": "FILE_UPLOAD",
                },
            }),
        )
    } else {
        let (chunk_size, total_chunk_count) = compute_tiktok_chunks(total_size);
        (
            TIKTOK_VIDEO_INIT_URL,
            json!({
                "post_info": {
                    "title": req.text.trim(),
                    "privacy_level": privacy,
                    "disable_comment": req.disable_comment,
                    "disable_duet": req.disable_duet,
                    "disable_stitch": req.disable_stitch,
                    "is_aigc": req.ai_disclosure_selected,
                },
                "source_info": {
                    "source": "FILE_UPLOAD",
                    "video_size": total_size,
                    "chunk_size": chunk_size,
                    "total_chunk_count": total_chunk_count,
                },
            }),
        )
    };

    let init = http
        .execute(&SocialHttpRequest {
            method: "POST".into(),
            url: init_url.into(),
            headers: vec![("Authorization".into(), format!("Bearer {tok}"))],
            body: Some(init_payload.to_string()),
            form_encoded: false, max_response_bytes: None,
        })
        .map_err(|e| SocialAdapterError::new("network", redact_pr2c_tokens(e.message, &[tok])))?;

    if init.status == 401 {
        return Err(SocialAdapterError::new(
            "auth_expired",
            "TikTok access token expired or was revoked. Reconnect your account.",
        ));
    }
    if init.status == 429 {
        return Err(SocialAdapterError::new(
            "rate_limited",
            "TikTok rate limit reached. Wait a moment and try again.",
        ));
    }
    let init_json = init.json().unwrap_or(Value::Null);
    if let Some(code) = init_json.pointer("/error/code").and_then(Value::as_str) {
        if code != "ok" && !code.is_empty() {
            return Err(redact_err(map_tiktok_error_code(code), &[tok]));
        }
    }
    if !(200..300).contains(&init.status) {
        return Err(SocialAdapterError::new(
            "publish_failed",
            format!("TikTok publish init failed (HTTP {}).", init.status),
        ));
    }

    let publish_id = init_json
        .pointer("/data/publish_id")
        .and_then(Value::as_str)
        .unwrap_or("tiktok-post")
        .to_string();
    let raw_upload_url = init_json
        .pointer("/data/upload_url")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            SocialAdapterError::new(
                "invalid_response",
                "TikTok init did not return an upload_url.",
            )
        })?;
    let upload_url = validate_tiktok_upload_url(raw_upload_url)
        .map_err(|msg| SocialAdapterError::new("invalid_url", msg))?;

    let (chunk_size, total_chunks) = compute_tiktok_chunks(total_size);
    for idx in 0..total_chunks {
        let start = idx * chunk_size;
        let end_exclusive = if idx + 1 == total_chunks {
            total_size
        } else {
            (start + chunk_size).min(total_size)
        };
        let chunk = &raw_bytes[start..end_exclusive];
        let content_range = format!("bytes {start}-{}/{total_size}", end_exclusive - 1);
        let put = http
            .execute_bytes(&SocialHttpBytesRequest {
                method: "PUT".into(),
                url: upload_url.clone(),
                headers: vec![
                    ("Content-Type".into(), content_type.to_string()),
                    ("Content-Range".into(), content_range),
                    ("Content-Length".into(), chunk.len().to_string()),
                ],
                body: chunk.to_vec(),
            })
            .map_err(|e| {
                SocialAdapterError::unknown(redact_pr2c_tokens(
                    &format!("TikTok upload outcome is uncertain: {}", e.message),
                    &[tok],
                ))
            })?;
        if put.status == 401 {
            return Err(SocialAdapterError::new(
                "auth_expired",
                "TikTok access token expired during upload. Reconnect your account.",
            ));
        }
        if put.status == 429 {
            return Err(SocialAdapterError::new(
                "rate_limited",
                "TikTok rate limit reached during upload.",
            ));
        }
        if put.status >= 500 {
            return Err(SocialAdapterError::unknown(
                "TikTok returned a server error after upload began. Check TikTok before retrying.",
            ));
        }
        if !(200..300).contains(&put.status) {
            return Err(SocialAdapterError::new(
                "publish_failed",
                format!("TikTok chunk upload failed (HTTP {}).", put.status),
            ));
        }
    }

    Ok(SocialPublishOutcome {
        external_id: publish_id,
        url: None,
        handle: Some(meta.handle.clone()),
        publish_mode: privacy.to_string(),
    })
}

fn send_soundcloud_upload(
    token: &str,
    req: &SocialPublishRequest,
    raw_bytes: &[u8],
    http: &mut dyn SocialHttpTransport,
) -> Result<crate::social::http::SocialHttpResponseWithHeaders, SocialAdapterError> {
    let title = req
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            SocialAdapterError::new("content_rejected", "SoundCloud track title is required.")
        })?;
    let sharing = match req.privacy_status.as_deref().map(str::trim) {
        Some("private") => "private",
        _ => "public",
    };
    let genre = req.genre.as_deref().map(str::trim).unwrap_or("");
    let tag_list = req.tags.join(" ");
    let filename = req
        .media_filename
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("track.mp3");
    let content_type = req
        .media_mime
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("audio/mpeg");

    let boundary = "----CrevvSoundCloudBoundary7MA4YWxkTrZu0gW";
    let mut fields = vec![
        ("track[title]", title),
        ("track[description]", req.text.trim()),
        ("track[sharing]", sharing),
    ];
    if !genre.is_empty() {
        fields.push(("track[genre]", genre));
    }
    if !tag_list.is_empty() {
        fields.push(("track[tag_list]", &tag_list));
    }
    let body = build_soundcloud_multipart(
        boundary,
        &fields,
        "track[asset_data]",
        filename,
        content_type,
        raw_bytes,
    );

    // Send raw multipart bytes via execute_bytes with `Authorization: OAuth <token>`.
    let resp = http
        .execute_bytes(&SocialHttpBytesRequest {
            method: "POST".into(),
            url: SOUNDCLOUD_TRACKS_URL.into(),
            headers: vec![
                ("Authorization".into(), format!("OAuth {token}")),
                (
                    "Content-Type".into(),
                    format!("multipart/form-data; boundary={boundary}"),
                ),
            ],
            body,
        })
        .map_err(|e| {
            SocialAdapterError::unknown(redact_pr2c_tokens(
                &format!("SoundCloud upload outcome is uncertain: {}", e.message),
                &[token],
            ))
        })?;
    Ok(crate::social::http::SocialHttpResponseWithHeaders {
        status: resp.status,
        headers: Vec::new(),
        body: resp.body,
    })
}

fn publish_soundcloud(
    req: &SocialPublishRequest,
    meta: &SocialAccountMeta,
    root: &Path,
    keyring: &dyn KeyringStore,
    http: &mut dyn SocialHttpTransport,
    now_secs: u64,
) -> Result<SocialPublishOutcome, SocialAdapterError> {
    let mut token = load_secret(keyring, "soundcloud", "access")?
        .ok_or_else(|| {
            SocialAdapterError::new("auth_expired", "SoundCloud access token missing.")
        })?
        .expose()
        .to_string();
    let raw_bytes = resolve_raw_media_bytes(req)?;

    let mut resp = send_soundcloud_upload(&token, req, &raw_bytes, http)?;
    if resp.status == 401 {
        // Attempt single-use rotating refresh token once.
        let cfg = static_oauth2_provider_config("soundcloud").ok_or_else(|| {
            SocialAdapterError::new("auth_expired", "SoundCloud OAuth config missing.")
        })?;
        let client_id = meta.client_id.as_deref().unwrap_or("");
        if client_id.is_empty() {
            return Err(SocialAdapterError::new(
                "auth_expired",
                "SoundCloud session expired. Reconnect your account.",
            ));
        }
        let refreshed = refresh_oauth2_token(&cfg, client_id, now_secs, keyring, http)
            .map_err(|e| redact_err(e, &[&token]))?;
        token = refreshed.access_token;
        let mut updated = meta.clone();
        updated.token_expires_at = refreshed.expires_at;
        updated.updated_at = rfc3339_now();
        let _ = save_meta(root, &updated);
        resp = send_soundcloud_upload(&token, req, &raw_bytes, http)?;
    }

    if resp.status == 401 {
        return Err(SocialAdapterError::new(
            "auth_expired",
            "SoundCloud access token expired or was revoked. Reconnect your account.",
        ));
    }
    if resp.status == 429 {
        return Err(SocialAdapterError::new(
            "rate_limited",
            "SoundCloud rate limit reached (check X-Ratelimit-* headers). Wait and try again.",
        ));
    }
    if resp.status >= 500 {
        return Err(SocialAdapterError::unknown(
            "SoundCloud returned a server error after upload began. Check your SoundCloud tracks before retrying.",
        ));
    }
    if !(200..300).contains(&resp.status) {
        return Err(SocialAdapterError::new(
            "publish_failed",
            format!("SoundCloud track upload failed (HTTP {}).", resp.status),
        ));
    }
    let body = resp.json().unwrap_or(Value::Null);
    let track_id = body
        .get("id")
        .map(|v| v.to_string())
        .unwrap_or_else(|| "soundcloud-track".into());
    let url = body
        .get("permalink_url")
        .and_then(Value::as_str)
        .map(str::to_string);
    Ok(SocialPublishOutcome {
        external_id: track_id,
        url,
        handle: Some(meta.handle.clone()),
        publish_mode: req
            .privacy_status
            .clone()
            .unwrap_or_else(|| "public".into()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keyring::{KeyringError, SecretString};
    use crate::platform_registry::AiMediaKind;
    use crate::social::http::{SocialHttpError, SocialHttpResponse, SocialHttpResponseWithHeaders};
    use crate::x_crypto::base64_encode;
    use std::collections::HashMap;
    use std::sync::Mutex;

    struct InMemoryKeyring(Mutex<HashMap<String, String>>);
    impl InMemoryKeyring {
        fn new() -> Self {
            Self(Mutex::new(HashMap::new()))
        }
    }
    impl KeyringStore for InMemoryKeyring {
        fn set(&self, key_ref: &str, secret: &SecretString) -> Result<(), KeyringError> {
            self.0
                .lock()
                .unwrap()
                .insert(key_ref.to_string(), secret.expose().to_string());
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

    enum MockCall {
        Text(SocialHttpRequest),
        Bytes(SocialHttpBytesRequest),
    }

    struct QueueMockHttp {
        responses: Vec<Result<SocialHttpResponseWithHeaders, SocialHttpError>>,
        calls: Vec<MockCall>,
    }

    impl QueueMockHttp {
        fn new(responses: Vec<Result<SocialHttpResponseWithHeaders, SocialHttpError>>) -> Self {
            Self {
                responses,
                calls: Vec::new(),
            }
        }
        fn next_resp(&mut self) -> Result<SocialHttpResponseWithHeaders, SocialHttpError> {
            self.responses.remove(0)
        }
    }

    impl SocialHttpTransport for QueueMockHttp {
        fn execute(&mut self, req: &SocialHttpRequest) -> Result<SocialHttpResponse, SocialHttpError> {
            self.calls.push(MockCall::Text(req.clone()));
            let r = self.next_resp()?;
            Ok(SocialHttpResponse {
                status: r.status,
                body: r.body,
            })
        }
        fn execute_with_headers(
            &mut self,
            req: &SocialHttpRequest,
        ) -> Result<SocialHttpResponseWithHeaders, SocialHttpError> {
            self.calls.push(MockCall::Text(req.clone()));
            self.next_resp()
        }
        fn execute_bytes(
            &mut self,
            req: &SocialHttpBytesRequest,
        ) -> Result<SocialHttpResponse, SocialHttpError> {
            self.calls.push(MockCall::Bytes(req.clone()));
            let r = self.next_resp()?;
            Ok(SocialHttpResponse {
                status: r.status,
                body: r.body,
            })
        }
    }

    fn ok_resp(status: u16, body: &str) -> Result<SocialHttpResponseWithHeaders, SocialHttpError> {
        Ok(SocialHttpResponseWithHeaders {
            status,
            headers: Vec::new(),
            body: body.to_string(),
        })
    }

    fn temp_root(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("crevv-pr2c-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn redacts_tokens_and_guards_dynamic_upload_urls() {
        let msg = "err ya29.a0AfH6SMC_1234567890 act.secret_tok_987654 customSecret";
        let redacted = redact_pr2c_tokens(msg, &["customSecret"]);
        assert!(!redacted.contains("ya29."));
        assert!(!redacted.contains("act."));
        assert!(!redacted.contains("customSecret"));

        assert!(validate_youtube_upload_url("https://www.googleapis.com/upload/youtube/v3/videos?upload_id=abc").is_ok());
        assert!(validate_youtube_upload_url("https://evil.example.com/upload").is_err());
        assert!(validate_youtube_upload_url("http://www.googleapis.com/upload").is_err());

        assert!(validate_tiktok_upload_url("https://open-upload.tiktokapis.com/video/upload?id=1").is_ok());
        assert!(validate_tiktok_upload_url("https://evil.example.com/video").is_err());
    }

    #[test]
    fn tiktok_chunking_math_handles_single_and_multi_chunk() {
        assert_eq!(compute_tiktok_chunks(1024), (1024, 1));
        assert_eq!(
            compute_tiktok_chunks(TIKTOK_SINGLE_CHUNK_MAX_BYTES),
            (TIKTOK_SINGLE_CHUNK_MAX_BYTES, 1)
        );
        // 75 MB -> 10 MB chunks, floor(75/10) = 7 chunks (last chunk is 15 MB).
        let (size, count) = compute_tiktok_chunks(75 * 1024 * 1024);
        assert_eq!(size, TIKTOK_MULTI_CHUNK_BYTES);
        assert_eq!(count, 7);
    }

    #[test]
    fn youtube_resumable_upload_sends_raw_bytes_and_synthetic_media_flag() {
        let root = temp_root("yt-pub");
        let kr = InMemoryKeyring::new();
        let raw_video = b"\x00\x00\x00\x18ftypmp42\xde\xad\xbe\xef".to_vec();
        let b64 = base64_encode(&raw_video);

        let mut http = QueueMockHttp::new(vec![
            // connect verify
            ok_resp(200, r#"{"items":[{"id":"UC123","snippet":{"title":"Demo Channel"}}]}"#),
            // init resumable upload with Location header
            Ok(SocialHttpResponseWithHeaders {
                status: 200,
                headers: vec![(
                    "location".into(),
                    "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=u1".into(),
                )],
                body: "".into(),
            }),
            // PUT raw bytes
            ok_resp(200, r#"{"id":"vid42"}"#),
        ]);

        let status = connect_pr2c(
            "youtube",
            &json!({"access_token": "ya29.test_youtube_token_123456"}),
            &root,
            &kr,
            &mut http,
            1000,
        )
        .unwrap();
        assert_eq!(status.status, "connected");
        assert_eq!(status.handle.as_deref(), Some("Demo Channel"));

        let req = SocialPublishRequest {
            text: "Watch this breakdown".into(),
            title: Some("My Video".into()),
            tags: vec!["rust".into(), "demo".into()],
            privacy_status: Some("unlisted".into()),
            ai_media_kind: AiMediaKind::RealisticVideo,
            ai_disclosure_selected: true,
            media_base64: Some(b64.clone()),
            media_mime: Some("video/mp4".into()),
            ..Default::default()
        };
        let pf = preflight_pr2c("youtube", &req, None);
        assert!(pf.ok);
        assert!(pf.ai_disclosure_hint.should_nudge);

        let out = publish_pr2c("youtube", &req, &root, &kr, &mut http, 1000).unwrap();
        assert_eq!(out.external_id, "vid42");
        assert_eq!(out.url.as_deref(), Some("https://www.youtube.com/watch?v=vid42"));

        match &http.calls[1] {
            MockCall::Text(r) => {
                let body = r.body.as_deref().unwrap();
                assert!(body.contains(r#""containsSyntheticMedia":true"#));
                assert!(body.contains(r#""privacyStatus":"unlisted""#));
            }
            _ => panic!("expected init text request"),
        }
        match &http.calls[2] {
            MockCall::Bytes(r) => {
                assert_eq!(r.method, "PUT");
                assert_eq!(r.body, raw_video);
                assert_ne!(r.body, b64.as_bytes());
            }
            _ => panic!("expected raw bytes PUT"),
        }

        // Quota exceeded error check
        let mut quota_http = QueueMockHttp::new(vec![ok_resp(
            403,
            r#"{"error":{"errors":[{"reason":"quotaExceeded"}]}}"#,
        )]);
        let err = publish_pr2c("youtube", &req, &root, &kr, &mut quota_http, 1000).unwrap_err();
        assert_eq!(err.kind, "rate_limited");
        assert!(err.message.contains("100 uploads/day/project"));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn tiktok_requires_explicit_privacy_queries_creator_info_and_sends_raw_bytes() {
        let root = temp_root("tt-pub");
        let kr = InMemoryKeyring::new();
        let raw_video = b"\x00\x00\x00\x20ftypisom\xca\xfe\xba\xbe".to_vec();

        // Preflight rejects missing privacy_level.
        let missing_privacy = SocialPublishRequest {
            text: "Hello TikTok".into(),
            media_raw_bytes: Some(raw_video.clone()),
            media_mime: Some("video/mp4".into()),
            ..Default::default()
        };
        let pf = preflight_pr2c("tiktok", &missing_privacy, None);
        assert!(!pf.ok);

        // UTF-16 caption limit (1101 emoji = 2202 UTF-16 units > 2200).
        let over_utf16 = SocialPublishRequest {
            text: "🔥".repeat(1101),
            privacy_status: Some("SELF_ONLY".into()),
            media_raw_bytes: Some(raw_video.clone()),
            media_mime: Some("video/mp4".into()),
            ..Default::default()
        };
        assert!(!preflight_pr2c("tiktok", &over_utf16, None).ok);

        let mut http = QueueMockHttp::new(vec![
            // connect -> creator_info/query
            ok_resp(
                200,
                r#"{"data":{"creator_nickname":"alice_tt","privacy_level_options":["SELF_ONLY"],"max_video_post_duration_sec":60}}"#,
            ),
            // publish -> mandatory creator_info/query
            ok_resp(
                200,
                r#"{"data":{"creator_nickname":"alice_tt","privacy_level_options":["SELF_ONLY"],"max_video_post_duration_sec":60}}"#,
            ),
            // publish -> video/init
            ok_resp(
                200,
                r#"{"error":{"code":"ok"},"data":{"publish_id":"pub_99","upload_url":"https://open-upload.tiktokapis.com/video/?upload_id=99"}}"#,
            ),
            // publish -> PUT chunk
            ok_resp(201, ""),
        ]);

        let st = connect_pr2c(
            "tiktok",
            &json!({"access_token": "act.tiktok_secret_token_12345"}),
            &root,
            &kr,
            &mut http,
            1000,
        )
        .unwrap();
        assert_eq!(st.status, "connected");

        let req = SocialPublishRequest {
            text: "Clip test".into(),
            privacy_status: Some("SELF_ONLY".into()),
            ai_media_kind: AiMediaKind::RealisticVideo,
            ai_disclosure_selected: true,
            media_raw_bytes: Some(raw_video.clone()),
            media_mime: Some("video/mp4".into()),
            ..Default::default()
        };
        let out = publish_pr2c("tiktok", &req, &root, &kr, &mut http, 1000).unwrap();
        assert_eq!(out.external_id, "pub_99");

        match &http.calls[2] {
            MockCall::Text(r) => {
                let body = r.body.as_deref().unwrap();
                assert!(body.contains(r#""is_aigc":true"#));
                assert!(body.contains(r#""privacy_level":"SELF_ONLY""#));
                assert!(body.contains(r#""source":"FILE_UPLOAD""#));
            }
            _ => panic!("expected init text request"),
        }
        match &http.calls[3] {
            MockCall::Bytes(r) => {
                assert_eq!(r.method, "PUT");
                assert_eq!(r.body, raw_video);
                assert!(r.headers.iter().any(|(k, v)| k == "Content-Range" && v.starts_with("bytes 0-")));
            }
            _ => panic!("expected raw chunk PUT"),
        }

        // Spam risk error mapping
        let mut spam_http = QueueMockHttp::new(vec![
            ok_resp(200, r#"{"data":{"creator_nickname":"alice_tt","privacy_level_options":["SELF_ONLY"]}}"#),
            ok_resp(200, r#"{"error":{"code":"spam_risk_too_many_posts"}}"#),
        ]);
        let err = publish_pr2c("tiktok", &req, &root, &kr, &mut spam_http, 1000).unwrap_err();
        assert_eq!(err.kind, "rate_limited");
        assert!(err.message.contains("spam_risk_too_many_posts"));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn soundcloud_uses_oauth_header_rotates_refresh_and_uploads_raw_audio() {
        let root = temp_root("sc-pub");
        let kr = InMemoryKeyring::new();
        let raw_audio = b"ID3\x03\x00\x00\x00\x00\x00\x00RAW_MP3_BYTES".to_vec();

        // SoundCloud MUST NOT nudge for AI disclosure (D8 Option A).
        let pf = preflight_pr2c(
            "soundcloud",
            &SocialPublishRequest {
                text: "Synthwave demo".into(),
                title: Some("Midnight Drive".into()),
                media_raw_bytes: Some(raw_audio.clone()),
                media_mime: Some("audio/mpeg".into()),
                media_filename: Some("track.mp3".into()),
                ai_media_kind: AiMediaKind::RealisticAudio,
                ..Default::default()
            },
            None,
        );
        assert!(pf.ok);
        assert!(!pf.ai_disclosure_hint.should_nudge);

        let mut http = QueueMockHttp::new(vec![
            // connect /me
            ok_resp(200, r#"{"id":77,"username":"dj_crevv"}"#),
            // first upload -> 401 triggers rotating refresh
            ok_resp(401, ""),
            // token refresh returns new access + new single-use refresh
            ok_resp(200, r#"{"access_token":"sc_new_acc","refresh_token":"sc_new_ref","expires_in":3600}"#),
            // retry upload -> 201
            ok_resp(201, r#"{"id":555,"permalink_url":"https://soundcloud.com/dj_crevv/midnight-drive"}"#),
        ]);

        let st = connect_pr2c(
            "soundcloud",
            &json!({
                "access_token": "sc_old_acc",
                "refresh_token": "sc_old_ref",
                "client_id": "sc_client_id",
            }),
            &root,
            &kr,
            &mut http,
            1000,
        )
        .unwrap();
        assert_eq!(st.status, "connected");
        // /me MUST use Authorization: OAuth (NOT Bearer)
        match &http.calls[0] {
            MockCall::Text(r) => {
                let auth = r.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case("authorization")).unwrap();
                assert_eq!(auth.1, "OAuth sc_old_acc");
            }
            _ => panic!("expected /me GET"),
        }

        let req = SocialPublishRequest {
            text: "Track notes".into(),
            title: Some("Midnight Drive".into()),
            genre: Some("Electronic".into()),
            tags: vec!["synthwave".into()],
            privacy_status: Some("private".into()),
            media_raw_bytes: Some(raw_audio.clone()),
            media_mime: Some("audio/mpeg".into()),
            media_filename: Some("midnight.mp3".into()),
            ..Default::default()
        };
        let out = publish_pr2c("soundcloud", &req, &root, &kr, &mut http, 2000).unwrap();
        assert_eq!(out.external_id, "555");
        assert_eq!(
            out.url.as_deref(),
            Some("https://soundcloud.com/dj_crevv/midnight-drive")
        );
        // Verify rotated single-use refresh token persisted to Keychain!
        assert_eq!(kr.get("social:soundcloud:refresh").unwrap().expose(), "sc_new_ref");
        assert_eq!(kr.get("social:soundcloud:access").unwrap().expose(), "sc_new_acc");

        // Verify multipart upload uses Authorization: OAuth and raw audio bytes.
        match &http.calls[3] {
            MockCall::Bytes(r) => {
                let auth = r.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case("authorization")).unwrap();
                assert_eq!(auth.1, "OAuth sc_new_acc");
                assert!(r.body.windows(raw_audio.len()).any(|w| w == raw_audio.as_slice()));
            }
            _ => panic!("expected multipart raw bytes POST"),
        }

        let _ = std::fs::remove_dir_all(&root);
    }
}
