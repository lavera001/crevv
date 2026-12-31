//! Batch-3 PR-3b platform adapters (3 platforms):
//! Bilibili (`bilibili`), Douyin (`douyin`), and Toutiao (`toutiao`).
//!
//! Security & correctness rules:
//! - All 3 platforms default to `import_only` (Creator Studio Export) with zero
//!   OS Keychain secrets required.
//! - Bilibili supports optional manual HTTPS OAuth 2.0 code exchange for
//!   enterprise `arcopen` video upload (init -> chunk upload -> complete -> submit).
//! - Douyin supports optional manual HTTPS OAuth 2.0 code exchange for
//!   institutional `video.create.bind` (`upload_video` -> `create_video`).
//! - Toutiao is `import_only` only (no official article/micro-post API).
//! - Every dynamically returned upload/complete endpoint is validated with
//!   `crevv_adapters::validate_public_url_443` before sending bytes.
//! - Raw decoded media bytes are sent via `execute_bytes`.
//! - Errors never echo secrets, access tokens, client secrets, or raw provider bodies.

use std::path::Path;

use serde_json::{json, Value};

use crate::adapter_config::rfc3339_now;
use crate::keyring::KeyringStore;
use crate::platform_registry::evaluate_ai_disclosure_hint;
use crate::social::http::{SocialHttpBytesRequest, SocialHttpRequest, SocialHttpTransport};
use crate::social::oauth2::{exchange_manual_oauth2_code, static_oauth2_provider_config};
use crate::social::{
    delete_meta, delete_secret, load_meta, load_secret, save_meta,
    PreflightCheckItem, SocialAccountMeta, SocialAdapterError, SocialPreflightOutcome,
    SocialPublishOutcome, SocialPublishRequest, SocialStatusInfo,
};

pub const BILIBILI_USER_INFO_URL: &str =
    "https://member.bilibili.com/arcopen/fn/user/account/info";
pub const BILIBILI_ARCOPEN_INIT_URL: &str =
    "https://member.bilibili.com/arcopen/fn/archive/video/init";
pub const BILIBILI_ARCOPEN_ADD_URL: &str =
    "https://member.bilibili.com/arcopen/fn/archive/add-by-utoken";

pub const DOUYIN_USER_INFO_URL: &str = "https://open.douyin.com/oauth/userinfo/";
pub const DOUYIN_UPLOAD_VIDEO_URL: &str =
    "https://open.douyin.com/api/douyin/v1/video/upload_video/";
pub const DOUYIN_CREATE_VIDEO_URL: &str =
    "https://open.douyin.com/api/douyin/v1/video/create_video/";

const BILIBILI_TITLE_MAX_CHARS: usize = 80;
const BILIBILI_DESC_MAX_CHARS: usize = 2000;
const BILIBILI_MAX_TAGS: usize = 10;

const DOUYIN_TITLE_MAX_CHARS: usize = 30;
const DOUYIN_CAPTION_MAX_CHARS: usize = 1000;
const DOUYIN_MAX_TAGS: usize = 5;

const TOUTIAO_TITLE_MIN_CHARS: usize = 5;
const TOUTIAO_TITLE_MAX_CHARS: usize = 30;
const TOUTIAO_BODY_MAX_CHARS: usize = 30_000;
const TOUTIAO_MAX_TAGS: usize = 5;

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

/// Format an honest Creator Studio export payload for clipboard handoff.
pub fn format_studio_export_payload(platform: &str, req: &SocialPublishRequest) -> String {
    let body = req.text.trim();
    match platform {
        "bilibili" => {
            let mut parts: Vec<String> = Vec::new();
            if let Some(title) = req.title.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                parts.push(format!("Title: {title}"));
            }
            if !body.is_empty() {
                parts.push(body.to_string());
            }
            if !req.tags.is_empty() {
                let tags = req
                    .tags
                    .iter()
                    .take(BILIBILI_MAX_TAGS)
                    .map(|t| t.trim().trim_start_matches('#'))
                    .filter(|t| !t.is_empty())
                    .collect::<Vec<_>>()
                    .join(", ");
                if !tags.is_empty() {
                    parts.push(format!("Tags: {tags}"));
                }
            }
            parts.join("\n\n")
        }
        "douyin" => {
            let mut out = String::new();
            if let Some(title) = req.title.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                out.push_str(title);
                if !body.is_empty() {
                    out.push('\n');
                }
            }
            out.push_str(body);
            let tags = req
                .tags
                .iter()
                .take(DOUYIN_MAX_TAGS)
                .map(|t| t.trim().trim_start_matches('#'))
                .filter(|t| !t.is_empty())
                .map(|t| format!("#{t}"))
                .collect::<Vec<_>>();
            if !tags.is_empty() {
                if !out.is_empty() {
                    out.push(' ');
                }
                out.push_str(&tags.join(" "));
            }
            out
        }
        "toutiao" => {
            if let Some(title) = req.title.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                if body.starts_with("# ") {
                    body.to_string()
                } else {
                    format!("# {title}\n\n{body}")
                }
            } else {
                body.to_string()
            }
        }
        _ => body.to_string(),
    }
}

fn validate_dynamic_endpoint(url: &str, label: &str) -> Result<String, SocialAdapterError> {
    crevv_adapters::validate_public_url_443(url, "https")
        .map(|_| url.to_string())
        .map_err(|_| {
            SocialAdapterError::new(
                "invalid_url",
                format!("{label} returned an invalid or non-public HTTPS endpoint."),
            )
        })
}

pub fn connect_pr3b(
    platform: &str,
    params: &Value,
    root: &Path,
    keyring: &dyn KeyringStore,
    http: &mut dyn SocialHttpTransport,
    now_secs: u64,
) -> Result<SocialStatusInfo, SocialAdapterError> {
    let checked_at = rfc3339_now();
    match platform {
        "bilibili" => {
            let client_id = req_str(params, "client_id")?;
            let client_secret = req_str(params, "client_secret")?;
            let redirect_uri = req_str(params, "redirect_uri")?;
            let code = req_str(params, "code")?;
            let cfg = static_oauth2_provider_config("bilibili").ok_or_else(|| {
                SocialAdapterError::new("invalid_params", "Bilibili OAuth 2.0 is unavailable.")
            })?;
            let exchanged = exchange_manual_oauth2_code(
                &cfg,
                &client_id,
                &client_secret,
                &redirect_uri,
                &code,
                now_secs,
                keyring,
                http,
            )?;
            let access_token = exchanged.access_token;

            let info_resp = http
                .execute(&SocialHttpRequest {
                    method: "GET".into(),
                    url: BILIBILI_USER_INFO_URL.into(),
                    headers: vec![
                        ("access-token".into(), access_token.clone()),
                        ("client-id".into(), client_id.clone()),
                    ],
                    body: None,
                    form_encoded: false,
                    max_response_bytes: None,
                })
                .map_err(|e| SocialAdapterError::new("network", e.message))?;
            if info_resp.status != 200 {
                return Err(SocialAdapterError::new(
                    "auth_failed",
                    "Bilibili rejected the OAuth access token. Ensure enterprise arcopen access is enabled.",
                ));
            }
            let info_json: Value = serde_json::from_str(&info_resp.body).unwrap_or(Value::Null);
            let account_id = info_json
                .pointer("/data/openid")
                .and_then(Value::as_str)
                .map(str::to_string)
                .or_else(|| opt_str(params, "open_id"))
                .unwrap_or_else(|| "bilibili-user".into());
            let handle = info_json
                .pointer("/data/name")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| "Bilibili Creator".into());

            let meta = SocialAccountMeta {
                platform: "bilibili".into(),
                auth_mode: "oauth2".into(),
                account_id: account_id.clone(),
                handle: handle.clone(),
                client_id: Some(client_id),
                token_expires_at: exchanged.expires_at,
                updated_at: checked_at.clone(),
                ..Default::default()
            };
            save_meta(root, &meta)?;
            Ok(SocialStatusInfo {
                platform: "bilibili".into(),
                status: "connected".into(),
                handle: Some(handle),
                account_id: Some(account_id),
                auth_mode: Some("oauth2".into()),
                instance_host: None,
                targets: vec![],
                char_limit: Some(BILIBILI_DESC_MAX_CHARS),
                checked_at,
            })
        }
        "douyin" => {
            let client_key = opt_str(params, "client_key")
                .or_else(|| opt_str(params, "client_id"))
                .ok_or_else(|| {
                    SocialAdapterError::new("invalid_params", "client_key is required.")
                })?;
            let client_secret = req_str(params, "client_secret")?;
            let redirect_uri = req_str(params, "redirect_uri")?;
            let code = req_str(params, "code")?;
            let cfg = static_oauth2_provider_config("douyin").ok_or_else(|| {
                SocialAdapterError::new("invalid_params", "Douyin OAuth 2.0 is unavailable.")
            })?;
            let exchanged = exchange_manual_oauth2_code(
                &cfg,
                &client_key,
                &client_secret,
                &redirect_uri,
                &code,
                now_secs,
                keyring,
                http,
            )?;
            let access_token = exchanged.access_token;
            let open_id = opt_str(params, "open_id")
                .unwrap_or_else(|| "douyin-institution".into());

            let info_resp = http
                .execute(&SocialHttpRequest {
                    method: "POST".into(),
                    url: DOUYIN_USER_INFO_URL.into(),
                    headers: vec![("access-token".into(), access_token.clone())],
                    body: Some(json!({ "open_id": open_id, "access_token": access_token }).to_string()),
                    form_encoded: false,
                    max_response_bytes: None,
                })
                .map_err(|e| SocialAdapterError::new("network", e.message))?;
            if info_resp.status != 200 {
                return Err(SocialAdapterError::new(
                    "auth_failed",
                    "Douyin rejected the OAuth access token. Ensure institutional video.create.bind access is approved.",
                ));
            }
            let info_json: Value = serde_json::from_str(&info_resp.body).unwrap_or(Value::Null);
            let open_id = info_json
                .pointer("/data/open_id")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or(open_id);
            let handle = info_json
                .pointer("/data/nickname")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| "Douyin Account".into());

            let meta = SocialAccountMeta {
                platform: "douyin".into(),
                auth_mode: "oauth2".into(),
                account_id: open_id.clone(),
                handle: handle.clone(),
                client_id: Some(client_key),
                token_expires_at: exchanged.expires_at,
                updated_at: checked_at.clone(),
                ..Default::default()
            };
            save_meta(root, &meta)?;
            Ok(SocialStatusInfo {
                platform: "douyin".into(),
                status: "connected".into(),
                handle: Some(handle),
                account_id: Some(open_id),
                auth_mode: Some("oauth2".into()),
                instance_host: None,
                targets: vec![],
                char_limit: Some(DOUYIN_CAPTION_MAX_CHARS),
                checked_at,
            })
        }
        "toutiao" => Err(SocialAdapterError::new(
            "invalid_params",
            "Toutiao has no official publishing API for articles or micro-posts. Enable Creator Studio Export instead.",
        )),
        _ => Err(SocialAdapterError::new(
            "unsupported_platform",
            "Platform is not supported by batch-3 PR-3b.",
        )),
    }
}

pub fn status_pr3b(
    platform: &str,
    root: &Path,
    keyring: &dyn KeyringStore,
    _now_secs: u64,
) -> Result<SocialStatusInfo, SocialAdapterError> {
    let checked_at = rfc3339_now();
    let Some(meta) = load_meta(root, platform)? else {
        return Ok(SocialStatusInfo::disconnected(platform, checked_at));
    };
    let char_limit = match platform {
        "bilibili" => Some(BILIBILI_DESC_MAX_CHARS),
        "douyin" => Some(DOUYIN_CAPTION_MAX_CHARS),
        "toutiao" => Some(TOUTIAO_BODY_MAX_CHARS),
        _ => None,
    };
    if meta.auth_mode == "import_only" {
        return Ok(SocialStatusInfo {
            platform: platform.to_string(),
            status: "connected".into(),
            handle: Some(meta.handle),
            account_id: Some(meta.account_id),
            auth_mode: Some("import_only".into()),
            instance_host: None,
            targets: meta.targets,
            char_limit,
            checked_at,
        });
    }
    if load_secret(keyring, platform, "access")?.is_none() {
        return Ok(SocialStatusInfo::disconnected(platform, checked_at));
    }
    Ok(SocialStatusInfo {
        platform: platform.to_string(),
        status: "connected".into(),
        handle: Some(meta.handle),
        account_id: Some(meta.account_id),
        auth_mode: Some(meta.auth_mode),
        instance_host: None,
        targets: meta.targets,
        char_limit,
        checked_at,
    })
}

pub fn disconnect_pr3b(platform: &str, root: &Path, keyring: &dyn KeyringStore) {
    for slot in ["access", "refresh", "client_secret"] {
        delete_secret(keyring, platform, slot);
    }
    delete_meta(root, platform);
}

pub fn preflight_pr3b(
    platform: &str,
    req: &SocialPublishRequest,
    meta: Option<&SocialAccountMeta>,
) -> SocialPreflightOutcome {
    let mut checks: Vec<PreflightCheckItem> = Vec::new();
    let body = req.text.trim();
    let body_chars = body.chars().count();
    let title = req.title.as_deref().map(str::trim).unwrap_or("");
    let title_chars = title.chars().count();
    let has_media = req.media_raw_bytes.is_some()
        || req.media_base64.is_some()
        || req.media_artifact_id.is_some()
        || req.media_url.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false)
        || !req.media_urls.is_empty();
    let is_export = meta.map(|m| m.auth_mode == "import_only").unwrap_or(false)
        || req.publish_mode == "export";

    let limit = match platform {
        "bilibili" => {
            if title.is_empty() {
                checks.push(PreflightCheckItem {
                    id: "bilibili_title_required".into(),
                    ok: false,
                    level: "block".into(),
                    message: "Bilibili requires a title (up to 80 characters).".into(),
                    detail: None,
                });
            } else if title_chars > BILIBILI_TITLE_MAX_CHARS {
                checks.push(PreflightCheckItem {
                    id: "bilibili_title_80".into(),
                    ok: false,
                    level: "block".into(),
                    message: format!(
                        "Bilibili title is {title_chars} characters (max {BILIBILI_TITLE_MAX_CHARS})."
                    ),
                    detail: None,
                });
            }
            if body_chars > BILIBILI_DESC_MAX_CHARS {
                checks.push(PreflightCheckItem {
                    id: "bilibili_description_2000".into(),
                    ok: false,
                    level: "block".into(),
                    message: format!(
                        "Bilibili description is {body_chars} characters (max {BILIBILI_DESC_MAX_CHARS})."
                    ),
                    detail: None,
                });
            }
            if req.tags.len() > BILIBILI_MAX_TAGS {
                checks.push(PreflightCheckItem {
                    id: "bilibili_max_10_tags".into(),
                    ok: false,
                    level: "block".into(),
                    message: format!(
                        "Bilibili allows up to {BILIBILI_MAX_TAGS} tags (got {}).",
                        req.tags.len()
                    ),
                    detail: None,
                });
            }
            if !has_media {
                checks.push(PreflightCheckItem {
                    id: "bilibili_video_required".into(),
                    ok: is_export,
                    level: if is_export { "warn" } else { "block" }.into(),
                    message: if is_export {
                        "Attach a video file or select it inside Bilibili Creator Center.".into()
                    } else {
                        "Bilibili requires a video file for arcopen submission.".into()
                    },
                    detail: None,
                });
            }
            BILIBILI_DESC_MAX_CHARS
        }
        "douyin" => {
            if title_chars > DOUYIN_TITLE_MAX_CHARS {
                checks.push(PreflightCheckItem {
                    id: "douyin_title_30".into(),
                    ok: false,
                    level: "block".into(),
                    message: format!(
                        "Douyin title is {title_chars} characters (max {DOUYIN_TITLE_MAX_CHARS})."
                    ),
                    detail: None,
                });
            }
            if body_chars > DOUYIN_CAPTION_MAX_CHARS {
                checks.push(PreflightCheckItem {
                    id: "douyin_caption_1000".into(),
                    ok: false,
                    level: "block".into(),
                    message: format!(
                        "Douyin caption is {body_chars} characters (max {DOUYIN_CAPTION_MAX_CHARS})."
                    ),
                    detail: None,
                });
            }
            if req.tags.len() > DOUYIN_MAX_TAGS {
                checks.push(PreflightCheckItem {
                    id: "douyin_max_5_tags".into(),
                    ok: false,
                    level: "block".into(),
                    message: format!(
                        "Douyin allows up to {DOUYIN_MAX_TAGS} topic hashtags (got {}).",
                        req.tags.len()
                    ),
                    detail: None,
                });
            }
            if !has_media {
                checks.push(PreflightCheckItem {
                    id: "douyin_media_required".into(),
                    ok: is_export,
                    level: if is_export { "warn" } else { "block" }.into(),
                    message: if is_export {
                        "Attach a video or image carousel or upload it inside Douyin Creator Studio.".into()
                    } else {
                        "Douyin requires a video file for API publishing.".into()
                    },
                    detail: None,
                });
            }
            DOUYIN_CAPTION_MAX_CHARS
        }
        "toutiao" => {
            if title_chars > TOUTIAO_TITLE_MAX_CHARS {
                checks.push(PreflightCheckItem {
                    id: "toutiao_title_max_30".into(),
                    ok: false,
                    level: "block".into(),
                    message: format!(
                        "Toutiao title is {title_chars} characters (max {TOUTIAO_TITLE_MAX_CHARS})."
                    ),
                    detail: None,
                });
            } else if title_chars > 0 && title_chars < TOUTIAO_TITLE_MIN_CHARS {
                checks.push(PreflightCheckItem {
                    id: "toutiao_title_min_5".into(),
                    ok: true,
                    level: "warn".into(),
                    message: format!(
                        "Toutiao recommends titles of {TOUTIAO_TITLE_MIN_CHARS}-{TOUTIAO_TITLE_MAX_CHARS} characters (got {title_chars})."
                    ),
                    detail: None,
                });
            }
            if body_chars > TOUTIAO_BODY_MAX_CHARS {
                checks.push(PreflightCheckItem {
                    id: "toutiao_length_30000".into(),
                    ok: false,
                    level: "block".into(),
                    message: format!(
                        "Toutiao body is {body_chars} characters (max {TOUTIAO_BODY_MAX_CHARS})."
                    ),
                    detail: None,
                });
            }
            if req.tags.len() > TOUTIAO_MAX_TAGS {
                checks.push(PreflightCheckItem {
                    id: "toutiao_max_5_tags".into(),
                    ok: false,
                    level: "block".into(),
                    message: format!(
                        "Toutiao recommends up to {TOUTIAO_MAX_TAGS} tags (got {}).",
                        req.tags.len()
                    ),
                    detail: None,
                });
            }
            TOUTIAO_BODY_MAX_CHARS
        }
        _ => 2000,
    };

    let ai_disclosure_hint =
        evaluate_ai_disclosure_hint(platform, req.ai_media_kind, req.ai_disclosure_selected);
    if ai_disclosure_hint.should_nudge {
        checks.push(PreflightCheckItem {
            id: "ai_disclosure_hint".into(),
            ok: true,
            level: "warn".into(),
            message: ai_disclosure_hint.message.clone(),
            detail: None,
        });
    }

    let ok = checks.iter().all(|c| c.level != "block");
    SocialPreflightOutcome {
        ok,
        checks,
        measured: body_chars,
        limit,
        length_unit: "chars".into(),
        bytes: body.len(),
        byte_limit: 0,
        ai_disclosure_hint,
    }
}

pub fn publish_pr3b(
    platform: &str,
    req: &SocialPublishRequest,
    root: &Path,
    keyring: &dyn KeyringStore,
    http: &mut dyn SocialHttpTransport,
    _now_secs: u64,
) -> Result<SocialPublishOutcome, SocialAdapterError> {
    let meta = load_meta(root, platform)?
        .ok_or_else(|| SocialAdapterError::new("not_connected", "Connect this platform first."))?;
    let preflight = preflight_pr3b(platform, req, Some(&meta));
    if !preflight.ok {
        let msg = preflight
            .checks
            .iter()
            .find(|c| c.level == "block")
            .map(|c| c.message.clone())
            .unwrap_or_else(|| "Preflight checks failed.".into());
        return Err(SocialAdapterError::new("content_rejected", msg));
    }

    match platform {
        "bilibili" => {
            if meta.auth_mode != "oauth2" {
                return Err(SocialAdapterError::new(
                    "invalid_mode",
                    "Use Creator Studio Export for Bilibili import-only mode.",
                ));
            }
            let access_token = load_secret(keyring, "bilibili", "access")?
                .ok_or_else(|| {
                    SocialAdapterError::new("not_connected", "Reconnect Bilibili first.")
                })?
                .expose()
                .to_string();
            let client_id = meta.client_id.clone().unwrap_or_default();
            let video_bytes = req.media_raw_bytes.clone().ok_or_else(|| {
                SocialAdapterError::new(
                    "media_required",
                    "Bilibili requires a local video file for arcopen publishing.",
                )
            })?;
            let filename = req
                .media_filename
                .clone()
                .unwrap_or_else(|| "video.mp4".into());

            // Step 1: init arcopen upload
            let init_resp = http
                .execute(&SocialHttpRequest {
                    method: "POST".into(),
                    url: BILIBILI_ARCOPEN_INIT_URL.into(),
                    headers: vec![
                        ("access-token".into(), access_token.clone()),
                        ("client-id".into(), client_id.clone()),
                    ],
                    body: Some(json!({ "name": filename, "utype": "0" }).to_string()),
                    form_encoded: false,
                    max_response_bytes: None,
                })
                .map_err(|e| SocialAdapterError::new("network", e.message))?;
            if init_resp.status != 200 {
                return Err(SocialAdapterError::new(
                    "publish_failed",
                    "Bilibili failed to initialize video upload.",
                ));
            }
            let init_json: Value = serde_json::from_str(&init_resp.body).unwrap_or(Value::Null);
            let upload_token = init_json
                .pointer("/data/upload_token")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    SocialAdapterError::new(
                        "publish_failed",
                        "Bilibili init response was missing upload_token.",
                    )
                })?
                .to_string();
            let raw_upload_url = init_json
                .pointer("/data/upload_url")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    SocialAdapterError::new(
                        "publish_failed",
                        "Bilibili init response was missing upload_url.",
                    )
                })?;
            let upload_url = validate_dynamic_endpoint(raw_upload_url, "Bilibili upload")?;
            let complete_url = match init_json
                .pointer("/data/complete_url")
                .and_then(Value::as_str)
            {
                Some(u) if !u.trim().is_empty() => {
                    Some(validate_dynamic_endpoint(u, "Bilibili upload completion")?)
                }
                _ => None,
            };

            // Step 2: upload raw video bytes
            let content_type = req
                .media_mime
                .clone()
                .unwrap_or_else(|| "video/mp4".into());
            let upload_resp = http
                .execute_bytes(&SocialHttpBytesRequest {
                    method: "PUT".into(),
                    url: upload_url,
                    headers: vec![("Content-Type".into(), content_type)],
                    body: video_bytes,
                })
                .map_err(|e| SocialAdapterError::new("network", e.message))?;
            if !(200..300).contains(&upload_resp.status) {
                return Err(SocialAdapterError::new(
                    "publish_failed",
                    "Bilibili failed to upload video bytes.",
                ));
            }

            // Step 3: complete upload (when provided by init response)
            if let Some(comp_url) = complete_url {
                let comp_resp = http
                    .execute(&SocialHttpRequest {
                        method: "POST".into(),
                        url: comp_url,
                        headers: vec![
                            ("access-token".into(), access_token.clone()),
                            ("client-id".into(), client_id.clone()),
                        ],
                        body: Some(json!({ "upload_token": upload_token }).to_string()),
                        form_encoded: false,
                        max_response_bytes: None,
                    })
                    .map_err(|e| SocialAdapterError::new("network", e.message))?;
                if !(200..300).contains(&comp_resp.status) {
                    return Err(SocialAdapterError::new(
                        "publish_failed",
                        "Bilibili failed to finalize video upload.",
                    ));
                }
            }

            // Step 4: submit archive
            let tags_csv = req
                .tags
                .iter()
                .take(BILIBILI_MAX_TAGS)
                .map(|t| t.trim().trim_start_matches('#'))
                .filter(|t| !t.is_empty())
                .collect::<Vec<_>>()
                .join(",");
            let add_resp = http
                .execute(&SocialHttpRequest {
                    method: "POST".into(),
                    url: format!("{BILIBILI_ARCOPEN_ADD_URL}?upload_token={upload_token}"),
                    headers: vec![
                        ("access-token".into(), access_token),
                        ("client-id".into(), client_id),
                    ],
                    body: Some(
                        json!({
                            "title": req.title.as_deref().unwrap_or("").trim(),
                            "desc": req.text.trim(),
                            "tag": tags_csv,
                            "copyright": 1,
                        })
                        .to_string(),
                    ),
                    form_encoded: false,
                    max_response_bytes: None,
                })
                .map_err(|_| {
                    SocialAdapterError::unknown(
                        "Bilibili submission timed out; verify in Creator Center before retrying.",
                    )
                })?;
            if add_resp.status != 200 {
                return Err(SocialAdapterError::new(
                    "publish_failed",
                    "Bilibili rejected the video submission.",
                ));
            }
            let add_json: Value = serde_json::from_str(&add_resp.body).unwrap_or(Value::Null);
            let resource_id = add_json
                .pointer("/data/resource_id")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    SocialAdapterError::unknown(
                        "Bilibili returned an incomplete response; check Creator Center before retrying.",
                    )
                })?
                .to_string();
            Ok(SocialPublishOutcome {
                external_id: resource_id.clone(),
                url: Some(format!("https://www.bilibili.com/video/{resource_id}")),
                handle: Some(meta.handle),
                publish_mode: "api".into(),
            })
        }
        "douyin" => {
            if meta.auth_mode != "oauth2" {
                return Err(SocialAdapterError::new(
                    "invalid_mode",
                    "Use Creator Studio Export for Douyin import-only mode.",
                ));
            }
            let access_token = load_secret(keyring, "douyin", "access")?
                .ok_or_else(|| {
                    SocialAdapterError::new("not_connected", "Reconnect Douyin first.")
                })?
                .expose()
                .to_string();
            let video_bytes = req.media_raw_bytes.clone().ok_or_else(|| {
                SocialAdapterError::new(
                    "media_required",
                    "Douyin requires a local video file for video.create.bind publishing.",
                )
            })?;
            let content_type = req
                .media_mime
                .clone()
                .unwrap_or_else(|| "video/mp4".into());

            // Step 1: upload video bytes
            let upload_url = validate_dynamic_endpoint(
                &format!("{DOUYIN_UPLOAD_VIDEO_URL}?open_id={}", meta.account_id),
                "Douyin upload",
            )?;
            let upload_resp = http
                .execute_bytes(&SocialHttpBytesRequest {
                    method: "POST".into(),
                    url: upload_url,
                    headers: vec![
                        ("access-token".into(), access_token.clone()),
                        ("Content-Type".into(), content_type),
                    ],
                    body: video_bytes,
                })
                .map_err(|e| SocialAdapterError::new("network", e.message))?;
            if !(200..300).contains(&upload_resp.status) {
                return Err(SocialAdapterError::new(
                    "publish_failed",
                    "Douyin failed to upload video bytes.",
                ));
            }
            let upload_json: Value = serde_json::from_str(&upload_resp.body).unwrap_or(Value::Null);
            let video_id = upload_json
                .pointer("/data/video/video_id")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    SocialAdapterError::new(
                        "publish_failed",
                        "Douyin upload response was missing video_id.",
                    )
                })?
                .to_string();

            // Step 2: create video
            let text_with_tags = format_studio_export_payload("douyin", req);
            let create_resp = http
                .execute(&SocialHttpRequest {
                    method: "POST".into(),
                    url: format!("{DOUYIN_CREATE_VIDEO_URL}?open_id={}", meta.account_id),
                    headers: vec![("access-token".into(), access_token)],
                    body: Some(
                        json!({
                            "video_id": video_id,
                            "text": text_with_tags,
                        })
                        .to_string(),
                    ),
                    form_encoded: false,
                    max_response_bytes: None,
                })
                .map_err(|_| {
                    SocialAdapterError::unknown(
                        "Douyin video creation timed out; verify in Creator Studio before retrying.",
                    )
                })?;
            if create_resp.status != 200 {
                return Err(SocialAdapterError::new(
                    "publish_failed",
                    "Douyin rejected the video publish request.",
                ));
            }
            let create_json: Value = serde_json::from_str(&create_resp.body).unwrap_or(Value::Null);
            let item_id = create_json
                .pointer("/data/item_id")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    SocialAdapterError::unknown(
                        "Douyin returned an incomplete response; check Creator Studio before retrying.",
                    )
                })?
                .to_string();
            Ok(SocialPublishOutcome {
                external_id: item_id,
                url: None,
                handle: Some(meta.handle),
                publish_mode: "api".into(),
            })
        }
        "toutiao" => Err(SocialAdapterError::new(
            "invalid_mode",
            "Toutiao has no official publishing API for articles or micro-posts. Use Creator Studio Export instead.",
        )),
        _ => Err(SocialAdapterError::new(
            "unsupported_platform",
            "Platform is not supported by batch-3 PR-3b.",
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::social::save_secret_bounded;
    use crate::platform_registry::AiMediaKind;
    use crate::publish::MemoryKeyring;
    use crate::social::http::{SocialHttpError, SocialHttpErrorKind, SocialHttpResponse};
    use std::collections::VecDeque;

    struct MockHttp {
        responses: VecDeque<SocialHttpResponse>,
        requests: Vec<(String, String, Option<String>)>,
        byte_requests: Vec<(String, String, usize)>,
    }

    impl MockHttp {
        fn new(responses: Vec<SocialHttpResponse>) -> Self {
            Self {
                responses: responses.into(),
                requests: Vec::new(),
                byte_requests: Vec::new(),
            }
        }
    }

    impl SocialHttpTransport for MockHttp {
        fn execute(
            &mut self,
            req: &SocialHttpRequest,
        ) -> Result<SocialHttpResponse, SocialHttpError> {
            self.requests
                .push((req.method.clone(), req.url.clone(), req.body.clone()));
            self.responses.pop_front().ok_or(SocialHttpError {
                kind: SocialHttpErrorKind::Network,
                message: "No mock response left",
            })
        }

        fn execute_bytes(
            &mut self,
            req: &SocialHttpBytesRequest,
        ) -> Result<SocialHttpResponse, SocialHttpError> {
            self.byte_requests
                .push((req.method.clone(), req.url.clone(), req.body.len()));
            self.responses.pop_front().ok_or(SocialHttpError {
                kind: SocialHttpErrorKind::Network,
                message: "No mock response left",
            })
        }
    }

    fn ok_json(body: Value) -> SocialHttpResponse {
        SocialHttpResponse {
            status: 200,
            body: body.to_string(),
        }
    }

    #[test]
    fn studio_export_formatting_for_all_three_platforms() {
        let bili = SocialPublishRequest {
            title: Some("Deep Dive".into()),
            text: "00:00 Intro\n01:20 Demo".into(),
            tags: vec!["rust".into(), "#dev".into()],
            ..Default::default()
        };
        assert_eq!(
            format_studio_export_payload("bilibili", &bili),
            "Title: Deep Dive\n\n00:00 Intro\n01:20 Demo\n\nTags: rust, dev"
        );

        let dy = SocialPublishRequest {
            title: Some("Quick Tip".into()),
            text: "Try this shortcut".into(),
            tags: vec!["tech".into(), "#ai".into()],
            ..Default::default()
        };
        assert_eq!(
            format_studio_export_payload("douyin", &dy),
            "Quick Tip\nTry this shortcut #tech #ai"
        );

        let tt = SocialPublishRequest {
            title: Some("Market Note".into()),
            text: "Key findings below.".into(),
            ..Default::default()
        };
        assert_eq!(
            format_studio_export_payload("toutiao", &tt),
            "# Market Note\n\nKey findings below."
        );
    }

    #[test]
    fn import_only_status_needs_no_keyring_and_toutiao_rejects_api_connect() {
        let tmp = tempfile::tempdir().unwrap();
        let kr = MemoryKeyring::default();
        let mut http = MockHttp::new(vec![]);

        let meta = SocialAccountMeta {
            platform: "toutiao".into(),
            auth_mode: "import_only".into(),
            account_id: "studio_export:toutiao".into(),
            handle: "Creator Studio Export".into(),
            updated_at: "2026-12-31T00:00:00Z".into(),
            ..Default::default()
        };
        save_meta(tmp.path(), &meta).unwrap();
        let st = status_pr3b("toutiao", tmp.path(), &kr, 1000).unwrap();
        assert_eq!(st.status, "connected");
        assert_eq!(st.auth_mode.as_deref(), Some("import_only"));

        let err = connect_pr3b("toutiao", &json!({}), tmp.path(), &kr, &mut http, 1000).unwrap_err();
        assert_eq!(err.kind, "invalid_params");
    }

    #[test]
    fn bilibili_oauth2_connect_and_arcopen_upload_submit_flow() {
        let tmp = tempfile::tempdir().unwrap();
        let kr = MemoryKeyring::default();
        let mut http = MockHttp::new(vec![
            ok_json(json!({
                "access_token": "bili_tok_secret",
                "refresh_token": "bili_ref_secret",
                "expires_in": 3600,
                "openid": "open-123"
            })),
            ok_json(json!({
                "code": 0,
                "data": { "openid": "open-123", "name": "StudioBili" }
            })),
            ok_json(json!({
                "code": 0,
                "data": {
                    "upload_token": "utok_1",
                    "upload_url": "https://upos.bilivideo.com/chunk/1",
                    "complete_url": "https://upos.bilivideo.com/complete/1"
                }
            })),
            SocialHttpResponse {
                status: 200,
                body: String::new(),
            },
            ok_json(json!({ "code": 0 })),
            ok_json(json!({ "code": 0, "data": { "resource_id": "BV1test123" } })),
        ]);

        let st = connect_pr3b(
            "bilibili",
            &json!({
                "client_id": "bili_cid",
                "client_secret": "bili_csec",
                "redirect_uri": "https://example.com/bili/cb",
                "code": "auth_code_1"
            }),
            tmp.path(),
            &kr,
            &mut http,
            1000,
        )
        .unwrap();
        assert_eq!(st.status, "connected");
        assert_eq!(st.handle.as_deref(), Some("StudioBili"));

        let out = publish_pr3b(
            "bilibili",
            &SocialPublishRequest {
                title: Some("Bilibili Demo".into()),
                text: "00:00 Start".into(),
                tags: vec!["rust".into()],
                media_raw_bytes: Some(vec![1, 2, 3, 4]),
                media_filename: Some("demo.mp4".into()),
                media_mime: Some("video/mp4".into()),
                ..Default::default()
            },
            tmp.path(),
            &kr,
            &mut http,
            1001,
        )
        .unwrap();
        assert_eq!(out.external_id, "BV1test123");
        assert_eq!(http.byte_requests.len(), 1);
        assert_eq!(http.byte_requests[0].2, 4);
    }

    #[test]
    fn bilibili_rejects_ssrf_upload_url() {
        let tmp = tempfile::tempdir().unwrap();
        let kr = MemoryKeyring::default();
        save_secret_bounded(&kr, "bilibili", "access", "tok").unwrap();
        save_meta(
            tmp.path(),
            &SocialAccountMeta {
                platform: "bilibili".into(),
                auth_mode: "oauth2".into(),
                account_id: "open-1".into(),
                handle: "Bili".into(),
                client_id: Some("cid".into()),
                updated_at: "2026-12-31T00:00:00Z".into(),
                ..Default::default()
            },
        )
        .unwrap();

        let mut http = MockHttp::new(vec![ok_json(json!({
            "code": 0,
            "data": {
                "upload_token": "utok_1",
                "upload_url": "http://127.0.0.1:8080/upload"
            }
        }))]);

        let err = publish_pr3b(
            "bilibili",
            &SocialPublishRequest {
                title: Some("SSRF Test".into()),
                text: "Body".into(),
                media_raw_bytes: Some(vec![1, 2, 3]),
                ..Default::default()
            },
            tmp.path(),
            &kr,
            &mut http,
            1001,
        )
        .unwrap_err();
        assert_eq!(err.kind, "invalid_url");
        assert!(http.byte_requests.is_empty());
    }

    #[test]
    fn douyin_oauth2_connect_and_upload_create_flow() {
        let tmp = tempfile::tempdir().unwrap();
        let kr = MemoryKeyring::default();
        let mut http = MockHttp::new(vec![
            ok_json(json!({
                "access_token": "dy_tok_secret",
                "refresh_token": "dy_ref_secret",
                "expires_in": 3600,
                "open_id": "dy_open_1"
            })),
            ok_json(json!({
                "data": { "nickname": "CityGov" }
            })),
            ok_json(json!({
                "data": { "video": { "video_id": "v_999" } }
            })),
            ok_json(json!({
                "data": { "item_id": "item_777" }
            })),
        ]);

        let st = connect_pr3b(
            "douyin",
            &json!({
                "client_key": "dy_ck",
                "client_secret": "dy_cs",
                "redirect_uri": "https://gov.example/dy/cb",
                "code": "dy_code_1"
            }),
            tmp.path(),
            &kr,
            &mut http,
            1000,
        )
        .unwrap();
        assert_eq!(st.status, "connected");
        assert_eq!(st.handle.as_deref(), Some("CityGov"));

        let out = publish_pr3b(
            "douyin",
            &SocialPublishRequest {
                title: Some("Notice".into()),
                text: "Public update".into(),
                tags: vec!["update".into()],
                media_raw_bytes: Some(vec![9, 8, 7]),
                media_mime: Some("video/mp4".into()),
                ..Default::default()
            },
            tmp.path(),
            &kr,
            &mut http,
            1001,
        )
        .unwrap();
        assert_eq!(out.external_id, "item_777");
        assert_eq!(http.byte_requests.len(), 1);
    }

    #[test]
    fn preflight_enforces_limits_and_ai_disclosure_hints() {
        // Bilibili blocks missing title & too many tags
        let bili_bad = preflight_pr3b(
            "bilibili",
            &SocialPublishRequest {
                title: None,
                text: "desc".into(),
                tags: (0..11).map(|i| format!("t{i}")).collect(),
                ai_media_kind: AiMediaKind::RealisticVideo,
                ..Default::default()
            },
            None,
        );
        assert!(!bili_bad.ok);
        assert!(bili_bad.ai_disclosure_hint.should_nudge);
        assert!(!bili_bad.ai_disclosure_hint.supports_api_label);

        // Douyin blocks title > 30 and tags > 5
        let dy_bad = preflight_pr3b(
            "douyin",
            &SocialPublishRequest {
                title: Some("a".repeat(31)),
                text: "ok".into(),
                tags: (0..6).map(|i| format!("t{i}")).collect(),
                ai_media_kind: AiMediaKind::TextOnly,
                ..Default::default()
            },
            None,
        );
        assert!(!dy_bad.ok);
        assert!(!dy_bad.ai_disclosure_hint.should_nudge);

        // Toutiao warns on short title, never blocks realistic AI media
        let tt_short = preflight_pr3b(
            "toutiao",
            &SocialPublishRequest {
                title: Some("Hi".into()),
                text: "Valid body text".into(),
                ai_media_kind: AiMediaKind::RealisticImage,
                ..Default::default()
            },
            None,
        );
        assert!(tt_short.ok);
        assert!(tt_short.checks.iter().any(|c| c.id == "toutiao_title_min_5"));
        assert!(tt_short.ai_disclosure_hint.should_nudge);
    }
}
