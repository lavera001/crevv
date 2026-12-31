//! Batch-2 PR-2b Meta family social platform adapters (3 platforms):
//! Threads, Instagram, and Facebook Pages.
//!
//! Security rules:
//! - Default auth mode is long-lived access token paste (Meta requires HTTPS
//!   redirect URIs in production and rejects plain `http://127.0.0.1` loopback).
//! - Secrets live strictly in OS Keychain under `social:<platform_id>:<slot>`
//!   (`access`, `page_<id>`) and stay strictly under `MAX_KEYRING_SECRET_BYTES`.
//! - User-supplied public media URLs are validated via
//!   `crevv_adapters::validate_public_url_443` (public HTTPS port 443 only).
//! - Errors, logs, and metadata never echo tokens or Meta token prefixes
//!   (`EAA...`, `THAA...`, `IGAA...`).

use std::path::Path;

use serde_json::Value;

use crate::adapter_config::rfc3339_now;
use crate::keyring::KeyringStore;
use crate::platform_registry::{evaluate_ai_disclosure_hint, platform_descriptor};
use crate::social::http::{SocialHttpBytesRequest, SocialHttpRequest, SocialHttpTransport};
use crate::social::{
    delete_meta, delete_secret, load_meta, load_secret, save_meta, save_secret_bounded,
    PreflightCheckItem, SocialAccountMeta, SocialAdapterError, SocialPreflightOutcome,
    SocialPublishOutcome, SocialPublishRequest, SocialStatusInfo, SocialTarget,
};
use crate::x_crypto::{base64_decode, percent_encode};

/// Threads Graph API base URL.
pub const THREADS_GRAPH_BASE: &str = "https://graph.threads.net/v1.0";
/// Meta Graph API v27.0 base URL (Instagram Graph API & Facebook Pages API).
pub const META_GRAPH_BASE: &str = "https://graph.facebook.com/v27.0";
/// Threads rolling 24-hour publishing quota.
pub const THREADS_DAILY_POST_LIMIT: u64 = 250;
/// Threads carousel item count bounds (official API limit).
pub const THREADS_CAROUSEL_MIN_ITEMS: usize = 2;
pub const THREADS_CAROUSEL_MAX_ITEMS: usize = 20;
/// Maximum container status poll attempts for Instagram publishing.
const IG_MAX_POLL_ATTEMPTS: usize = 5;
/// Maximum container status poll attempts for Threads video carousel items.
const THREADS_MAX_POLL_ATTEMPTS: usize = 5;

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

/// Validate a user-supplied public media URL via the shared SSRF guard.
pub fn validate_public_media_url(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Public media URL is empty.");
    }
    let (parsed, _) = crevv_adapters::validate_public_url_443(trimmed, "https")
        .map_err(|_| "Media URL must be a public HTTPS URL on port 443.")?;
    let host = parsed
        .host_str()
        .map(|h| h.to_ascii_lowercase())
        .unwrap_or_default();
    if host.is_empty()
        || host == "localhost"
        || host.ends_with(".local")
        || host.ends_with(".localhost")
        || host.ends_with(".internal")
        || !host.contains('.')
    {
        return Err("Media URL must be a public HTTPS URL on port 443.");
    }
    Ok(trimmed.to_string())
}

/// Redact Meta token prefixes (`EAA...`, `THAA...`, `IGAA...`) from any text.
pub fn redact_meta_tokens(input: &str) -> String {
    const PREFIXES: &[&str] = &["THAA", "IGAA", "EAA"];
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    let bytes = input.as_bytes();
    while i < bytes.len() {
        let matched = PREFIXES.iter().find(|p| input[i..].starts_with(**p));
        if let Some(prefix) = matched {
            let start = i;
            let prev_is_tok = start > 0 && is_token_char(bytes[start - 1]);
            let mut end = i + prefix.len();
            while end < bytes.len() && is_token_char(bytes[end]) {
                end += 1;
            }
            // Only redact token-like strings (at least 10 chars total) not embedded in a word.
            if !prev_is_tok && end - start >= 10 {
                out.push_str("[redacted]");
                i = end;
                continue;
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn is_token_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.')
}

/// Map Meta Graph API / Threads HTTP status and JSON error codes to standard adapter errors.
pub fn map_meta_error(status: u16, body: &str, platform_label: &str) -> SocialAdapterError {
    let safe_label = redact_meta_tokens(platform_label);
    if let Ok(json) = serde_json::from_str::<Value>(body) {
        let code = json.pointer("/error/code").and_then(Value::as_i64);
        let subcode = json.pointer("/error/error_subcode").and_then(Value::as_i64);
        if code == Some(190) {
            return SocialAdapterError::new(
                "auth_expired",
                redact_meta_tokens(&format!(
                    "{safe_label} access token expired or was revoked. Reconnect your account."
                )),
            );
        }
        if matches!(code, Some(4 | 17 | 32 | 613 | 80001))
            || (code == Some(9) && subcode == Some(2207042))
        {
            return SocialAdapterError::new(
                "rate_limited",
                redact_meta_tokens(&format!(
                    "{safe_label} rate limit or publishing quota reached. Wait and try again."
                )),
            );
        }
        if code == Some(368) {
            return SocialAdapterError::new(
                "content_rejected",
                redact_meta_tokens(&format!(
                    "{safe_label} temporarily blocked this action under platform policy."
                )),
            );
        }
    }
    match status {
        401 | 403 => SocialAdapterError::new(
            "auth_expired",
            redact_meta_tokens(&format!(
                "{safe_label} rejected the saved access token. Reconnect your account."
            )),
        ),
        429 => SocialAdapterError::new(
            "rate_limited",
            redact_meta_tokens(&format!(
                "{safe_label} rate limit reached. Wait a moment and try again."
            )),
        ),
        _ => SocialAdapterError::new(
            "publish_failed",
            redact_meta_tokens(&format!("{safe_label} returned an error (HTTP {status}).")),
        ),
    }
}

fn is_video_mime(mime: Option<&str>) -> bool {
    mime.is_some_and(|m| m.trim().to_ascii_lowercase().starts_with("video/"))
}

fn is_video_url(url: &str) -> bool {
    let path = url
        .split('?')
        .next()
        .unwrap_or(url)
        .split('#')
        .next()
        .unwrap_or(url)
        .to_ascii_lowercase();
    path.ends_with(".mp4")
        || path.ends_with(".mov")
        || path.ends_with(".m4v")
        || path.ends_with(".webm")
}

fn threads_carousel_urls(req: &SocialPublishRequest) -> Vec<String> {
    if !req.media_urls.is_empty() {
        return req
            .media_urls
            .iter()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect();
    }
    req.media_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| vec![s.to_string()])
        .unwrap_or_default()
}

/// Decode a base64 media payload (optionally prefixed with `data:...;base64,`) into raw bytes.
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

/// Build a binary `multipart/form-data` payload for Facebook Pages photo/video uploads.
/// Writes raw decoded file bytes directly without base64 transfer encoding.
fn build_facebook_multipart(
    boundary: &str,
    fields: &[(&str, &str)],
    file_field: &str,
    filename: &str,
    content_type: &str,
    raw_bytes: &[u8],
) -> Vec<u8> {
    let mut out = Vec::with_capacity(raw_bytes.len() + 512);
    for (k, v) in fields {
        out.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n"
            )
            .as_bytes(),
        );
    }
    out.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"{file_field}\"; filename=\"{filename}\"\r\nContent-Type: {content_type}\r\n\r\n"
        )
        .as_bytes(),
    );
    out.extend_from_slice(raw_bytes);
    out.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    out
}

pub fn connect_pr2b(
    platform: &str,
    params: &Value,
    root: &Path,
    keyring: &dyn KeyringStore,
    http: &mut dyn SocialHttpTransport,
    _now_secs: u64,
) -> Result<SocialStatusInfo, SocialAdapterError> {
    let checked_at = rfc3339_now();
    match platform {
        "threads" => {
            let token = req_str(params, "access_token")?;
            let resp = http
                .execute(&SocialHttpRequest {
                    method: "GET".to_string(),
                    url: format!("{THREADS_GRAPH_BASE}/me?fields=id,username"),
                    headers: vec![("Authorization".to_string(), format!("Bearer {token}"))],
                    body: None,
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|e| SocialAdapterError::new("network", e.message))?;
            if resp.status != 200 {
                return Err(map_meta_error(resp.status, &resp.body, "Threads"));
            }
            let data = resp.json().unwrap_or(Value::Null);
            let account_id = data
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    SocialAdapterError::new("auth_failed", "Threads did not return a user ID.")
                })?
                .to_string();
            let username = data
                .get("username")
                .and_then(Value::as_str)
                .unwrap_or(&account_id)
                .to_string();
            let handle = format!("@{username}");

            save_secret_bounded(keyring, "threads", "access", &token)?;
            let meta = SocialAccountMeta {
                platform: "threads".to_string(),
                auth_mode: "access_token".to_string(),
                account_id: account_id.clone(),
                handle: handle.clone(),
                char_limit: Some(500),
                token_expires_at: params.get("token_expires_at").and_then(Value::as_u64),
                updated_at: checked_at.clone(),
                ..Default::default()
            };
            save_meta(root, &meta)?;
            Ok(SocialStatusInfo {
                platform: "threads".to_string(),
                status: "connected".to_string(),
                handle: Some(handle),
                account_id: Some(account_id),
                auth_mode: Some("access_token".to_string()),
                instance_host: None,
                targets: vec![],
                char_limit: Some(500),
                checked_at,
            })
        }
        "instagram" => {
            let token = req_str(params, "access_token")?;
            let supplied_id = opt_str(params, "ig_user_id");
            let url = match supplied_id {
                Some(ref ig_id) => format!(
                    "{META_GRAPH_BASE}/{}?fields=id,username",
                    percent_encode(ig_id)
                ),
                None => format!("{META_GRAPH_BASE}/me?fields=id,username"),
            };
            let resp = http
                .execute(&SocialHttpRequest {
                    method: "GET".to_string(),
                    url,
                    headers: vec![("Authorization".to_string(), format!("Bearer {token}"))],
                    body: None,
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|e| SocialAdapterError::new("network", e.message))?;
            if resp.status != 200 {
                return Err(map_meta_error(resp.status, &resp.body, "Instagram"));
            }
            let data = resp.json().unwrap_or(Value::Null);
            let account_id = supplied_id
                .or_else(|| {
                    data.get("id")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                })
                .ok_or_else(|| {
                    SocialAdapterError::new(
                        "auth_failed",
                        "Instagram did not return an account ID. Provide your Instagram User ID if needed.",
                    )
                })?;
            let username = data
                .get("username")
                .and_then(Value::as_str)
                .unwrap_or(&account_id)
                .to_string();
            let handle = format!("@{username}");
            let targets = vec![SocialTarget {
                id: account_id.clone(),
                label: handle.clone(),
            }];

            save_secret_bounded(keyring, "instagram", "access", &token)?;
            let meta = SocialAccountMeta {
                platform: "instagram".to_string(),
                auth_mode: "access_token".to_string(),
                account_id: account_id.clone(),
                handle: handle.clone(),
                default_target_id: Some(account_id.clone()),
                targets: targets.clone(),
                char_limit: Some(2200),
                token_expires_at: params.get("token_expires_at").and_then(Value::as_u64),
                updated_at: checked_at.clone(),
                ..Default::default()
            };
            save_meta(root, &meta)?;
            Ok(SocialStatusInfo {
                platform: "instagram".to_string(),
                status: "connected".to_string(),
                handle: Some(handle),
                account_id: Some(account_id),
                auth_mode: Some("access_token".to_string()),
                instance_host: None,
                targets,
                char_limit: Some(2200),
                checked_at,
            })
        }
        "facebook" => {
            let token = req_str(params, "access_token")?;
            let supplied_page_id = opt_str(params, "page_id");
            let (account_id, handle, targets) = if let Some(page_id) = supplied_page_id {
                let resp = http
                    .execute(&SocialHttpRequest {
                        method: "GET".to_string(),
                        url: format!(
                            "{META_GRAPH_BASE}/{}?fields=id,name",
                            percent_encode(&page_id)
                        ),
                        headers: vec![("Authorization".to_string(), format!("Bearer {token}"))],
                        body: None,
                        form_encoded: false, max_response_bytes: None,
                    })
                    .map_err(|e| SocialAdapterError::new("network", e.message))?;
                if resp.status != 200 {
                    return Err(map_meta_error(resp.status, &resp.body, "Facebook Pages"));
                }
                let data = resp.json().unwrap_or(Value::Null);
                let name = data
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or(&page_id)
                    .to_string();
                save_secret_bounded(keyring, "facebook", "access", &token)?;
                save_secret_bounded(keyring, "facebook", &format!("page_{page_id}"), &token)?;
                let targets = vec![SocialTarget {
                    id: page_id.clone(),
                    label: name.clone(),
                }];
                (page_id, name, targets)
            } else {
                let resp = http
                    .execute(&SocialHttpRequest {
                        method: "GET".to_string(),
                        url: format!("{META_GRAPH_BASE}/me/accounts?fields=id,name,access_token"),
                        headers: vec![("Authorization".to_string(), format!("Bearer {token}"))],
                        body: None,
                        form_encoded: false, max_response_bytes: None,
                    })
                    .map_err(|e| SocialAdapterError::new("network", e.message))?;
                if resp.status != 200 {
                    return Err(map_meta_error(resp.status, &resp.body, "Facebook Pages"));
                }
                let data = resp.json().unwrap_or(Value::Null);
                let pages = data
                    .get("data")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                if pages.is_empty() {
                    return Err(SocialAdapterError::new(
                        "no_pages_found",
                        "No managed Facebook Pages found for this token. Personal profiles are not supported.",
                    ));
                }
                save_secret_bounded(keyring, "facebook", "access", &token)?;
                let mut targets = Vec::new();
                for page in &pages {
                    let Some(pid) = page.get("id").and_then(Value::as_str) else {
                        continue;
                    };
                    let pname = page
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or(pid);
                    if let Some(ptok) = page.get("access_token").and_then(Value::as_str) {
                        if !ptok.is_empty() {
                            save_secret_bounded(keyring, "facebook", &format!("page_{pid}"), ptok)?;
                        }
                    }
                    targets.push(SocialTarget {
                        id: pid.to_string(),
                        label: pname.to_string(),
                    });
                }
                let first = targets.first().ok_or_else(|| {
                    SocialAdapterError::new(
                        "no_pages_found",
                        "No valid Facebook Pages were returned for this token.",
                    )
                })?;
                (first.id.clone(), first.label.clone(), targets)
            };

            let meta = SocialAccountMeta {
                platform: "facebook".to_string(),
                auth_mode: "access_token".to_string(),
                account_id: account_id.clone(),
                handle: handle.clone(),
                default_target_id: Some(account_id.clone()),
                targets: targets.clone(),
                char_limit: Some(63206),
                token_expires_at: params.get("token_expires_at").and_then(Value::as_u64),
                updated_at: checked_at.clone(),
                ..Default::default()
            };
            save_meta(root, &meta)?;
            Ok(SocialStatusInfo {
                platform: "facebook".to_string(),
                status: "connected".to_string(),
                handle: Some(handle),
                account_id: Some(account_id),
                auth_mode: Some("access_token".to_string()),
                instance_host: None,
                targets,
                char_limit: Some(63206),
                checked_at,
            })
        }
        _ => Err(SocialAdapterError::new(
            "unsupported_platform",
            "Platform is not supported by Meta adapter.",
        )),
    }
}

pub fn status_pr2b(
    platform: &str,
    root: &Path,
    keyring: &dyn KeyringStore,
    probe: bool,
    http: &mut dyn SocialHttpTransport,
    _now_secs: u64,
) -> Result<SocialStatusInfo, SocialAdapterError> {
    let checked_at = rfc3339_now();
    let Some(meta) = load_meta(root, platform)? else {
        return Ok(SocialStatusInfo::disconnected(platform, checked_at));
    };
    let Some(access) = load_secret(keyring, platform, "access")? else {
        return Ok(SocialStatusInfo::disconnected(platform, checked_at));
    };
    if probe {
        let url = match platform {
            "threads" => format!("{THREADS_GRAPH_BASE}/me?fields=id,username"),
            "instagram" => format!(
                "{META_GRAPH_BASE}/{}?fields=id,username",
                percent_encode(&meta.account_id)
            ),
            "facebook" => format!(
                "{META_GRAPH_BASE}/{}?fields=id,name",
                percent_encode(&meta.account_id)
            ),
            _ => {
                return Err(SocialAdapterError::new(
                    "unsupported_platform",
                    "Platform is not supported by Meta adapter.",
                ));
            }
        };
        let resp = http
            .execute(&SocialHttpRequest {
                method: "GET".to_string(),
                url,
                headers: vec![(
                    "Authorization".to_string(),
                    format!("Bearer {}", access.expose()),
                )],
                body: None,
                form_encoded: false, max_response_bytes: None,
            })
            .map_err(|e| SocialAdapterError::new("network", e.message))?;
        let token_expired = resp.status == 401
            || resp.status == 403
            || resp
                .json()
                .and_then(|v| v.pointer("/error/code").and_then(Value::as_i64))
                == Some(190);
        if token_expired {
            return Ok(SocialStatusInfo {
                platform: platform.into(),
                status: "expired".to_string(),
                handle: Some(meta.handle),
                account_id: Some(meta.account_id),
                auth_mode: Some(meta.auth_mode),
                instance_host: None,
                targets: meta.targets,
                char_limit: meta.char_limit,
                checked_at,
            });
        }
    }
    Ok(SocialStatusInfo {
        platform: platform.into(),
        status: "connected".to_string(),
        handle: Some(meta.handle),
        account_id: Some(meta.account_id),
        auth_mode: Some(meta.auth_mode),
        instance_host: None,
        targets: meta.targets,
        char_limit: meta.char_limit,
        checked_at,
    })
}

pub fn disconnect_pr2b(platform: &str, root: &Path, keyring: &dyn KeyringStore) {
    if platform == "facebook" {
        if let Ok(Some(meta)) = load_meta(root, platform) {
            for t in &meta.targets {
                delete_secret(keyring, "facebook", &format!("page_{}", t.id));
            }
        }
    }
    delete_secret(keyring, platform, "access");
    delete_meta(root, platform);
}

pub fn preflight_pr2b(
    platform: &str,
    req: &SocialPublishRequest,
    meta: Option<&SocialAccountMeta>,
) -> SocialPreflightOutcome {
    let desc = platform_descriptor(platform);
    let max_len = desc
        .as_ref()
        .map(|d| d.capabilities.max_length)
        .unwrap_or(500);
    let measured = req.text.chars().count();
    let bytes = req.text.len();
    let mut checks = Vec::new();

    match platform {
        "threads" => {
            let len_ok = measured <= 500;
            push_check(
                &mut checks,
                "threads_text_500",
                len_ok,
                if len_ok { "pass" } else { "block" },
                if len_ok {
                    format!("Post length {measured}/500 chars.")
                } else {
                    format!("Threads posts cannot exceed 500 chars ({measured}/500).")
                },
            );
            if req.content_format.as_deref() == Some("carousel") {
                let urls = threads_carousel_urls(req);
                let count = urls.len();
                let count_ok =
                    (THREADS_CAROUSEL_MIN_ITEMS..=THREADS_CAROUSEL_MAX_ITEMS).contains(&count);
                push_check(
                    &mut checks,
                    "threads_carousel_count",
                    count_ok,
                    if count_ok { "pass" } else { "block" },
                    if count_ok {
                        format!("Carousel contains {count} media items (2-20 allowed).")
                    } else {
                        format!(
                            "Threads carousel requires {THREADS_CAROUSEL_MIN_ITEMS} to {THREADS_CAROUSEL_MAX_ITEMS} media items (got {count})."
                        )
                    },
                );
                let mut all_urls_ok = true;
                let mut first_err: Option<&'static str> = None;
                for u in &urls {
                    if let Err(msg) = validate_public_media_url(u) {
                        all_urls_ok = false;
                        if first_err.is_none() {
                            first_err = Some(msg);
                        }
                    }
                }
                if count > 0 {
                    push_check(
                        &mut checks,
                        "threads_public_media_url",
                        all_urls_ok,
                        if all_urls_ok { "pass" } else { "block" },
                        if all_urls_ok {
                            "All carousel media URLs are valid public HTTPS URLs."
                        } else {
                            first_err.unwrap_or("Media URL must be a public HTTPS URL on port 443.")
                        },
                    );
                }
            } else {
                if let Some(ref raw_url) = req.media_url {
                    if !raw_url.trim().is_empty() {
                        match validate_public_media_url(raw_url) {
                            Ok(_) => push_check(
                                &mut checks,
                                "threads_public_media_url",
                                true,
                                "pass",
                                "Public HTTPS media URL verified.",
                            ),
                            Err(msg) => push_check(
                                &mut checks,
                                "threads_public_media_url",
                                false,
                                "block",
                                msg,
                            ),
                        }
                    }
                }
                if req.text.trim().is_empty()
                    && req.media_url.as_deref().unwrap_or("").trim().is_empty()
                {
                    push_check(
                        &mut checks,
                        "threads_content_required",
                        false,
                        "block",
                        "Enter post text or provide a public HTTPS media URL.",
                    );
                }
            }
        }
        "instagram" => {
            let raw_media_url = req.media_url.as_deref().unwrap_or("").trim();
            let has_local_source = req
                .media_base64
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty())
                || req
                    .media_artifact_id
                    .as_deref()
                    .is_some_and(|s| !s.trim().is_empty());
            let has_local_video = has_local_source && is_video_mime(req.media_mime.as_deref());
            let has_url = !raw_media_url.is_empty();
            if !has_url && !has_local_video {
                push_check(
                    &mut checks,
                    "instagram_media_required",
                    false,
                    "block",
                    "Instagram does not support text-only posts. Provide a public HTTPS media URL (or local video for Reels resumable upload).",
                );
            } else if has_url {
                match validate_public_media_url(raw_media_url) {
                    Ok(_) => push_check(
                        &mut checks,
                        "instagram_public_media_url",
                        true,
                        "pass",
                        "Public HTTPS media URL verified.",
                    ),
                    Err(msg) => push_check(
                        &mut checks,
                        "instagram_public_media_url",
                        false,
                        "block",
                        msg,
                    ),
                }
            } else {
                push_check(
                    &mut checks,
                    "instagram_resumable_video",
                    true,
                    "pass",
                    "Local video ready for Reels resumable upload (rupload.facebook.com).",
                );
            }
            let cap_ok = measured <= 2200;
            push_check(
                &mut checks,
                "instagram_caption_2200",
                cap_ok,
                if cap_ok { "pass" } else { "block" },
                if cap_ok {
                    format!("Caption length {measured}/2200 chars.")
                } else {
                    format!("Instagram caption exceeds 2,200 chars ({measured}/2200).")
                },
            );
        }
        "facebook" => {
            let body_ok = measured <= 63206;
            push_check(
                &mut checks,
                "facebook_body_63206",
                body_ok,
                if body_ok { "pass" } else { "block" },
                if body_ok {
                    format!("Post length {measured}/63206 chars.")
                } else {
                    format!("Facebook Page post exceeds 63,206 chars ({measured}/63206).")
                },
            );
            let has_page = req
                .target_id
                .as_deref()
                .or_else(|| meta.and_then(|m| m.default_target_id.as_deref()))
                .is_some_and(|s| !s.trim().is_empty());
            push_check(
                &mut checks,
                "facebook_page_target_required",
                has_page,
                if has_page { "pass" } else { "block" },
                if has_page {
                    "Target Facebook Page selected."
                } else {
                    "Select a Facebook Page target before publishing. Personal profiles are unsupported."
                },
            );
            if let Some(ref raw_url) = req.media_url {
                if !raw_url.trim().is_empty() {
                    match validate_public_media_url(raw_url) {
                        Ok(_) => push_check(
                            &mut checks,
                            "facebook_public_media_url",
                            true,
                            "pass",
                            "Public HTTPS media URL verified.",
                        ),
                        Err(msg) => push_check(
                            &mut checks,
                            "facebook_public_media_url",
                            false,
                            "block",
                            msg,
                        ),
                    }
                }
            }
            if req.text.trim().is_empty()
                && req.media_url.as_deref().unwrap_or("").trim().is_empty()
                && req.media_base64.as_deref().unwrap_or("").trim().is_empty()
                && req.media_artifact_id.as_deref().unwrap_or("").trim().is_empty()
            {
                push_check(
                    &mut checks,
                    "facebook_content_required",
                    false,
                    "block",
                    "Enter post text or attach a photo/video.",
                );
            }
        }
        _ => {}
    }

    let ok = !checks.iter().any(|c| c.level == "block" && !c.ok);
    let ai_disclosure_hint =
        evaluate_ai_disclosure_hint(platform, req.ai_media_kind, req.ai_disclosure_selected);

    SocialPreflightOutcome {
        ok,
        checks,
        measured,
        limit: max_len,
        length_unit: "chars".to_string(),
        bytes,
        byte_limit: max_len.saturating_mul(4),
        ai_disclosure_hint,
    }
}

/// Query Threads publishing limit (250 posts / rolling 24h).
pub fn fetch_threads_publishing_limit(
    user_id: &str,
    token: &str,
    http: &mut dyn SocialHttpTransport,
) -> Result<(u64, u64), SocialAdapterError> {
    let resp = http
        .execute(&SocialHttpRequest {
            method: "GET".to_string(),
            url: format!(
                "{THREADS_GRAPH_BASE}/{}/threads_publishing_limit?fields=quota_usage,config",
                percent_encode(user_id)
            ),
            headers: vec![("Authorization".to_string(), format!("Bearer {token}"))],
            body: None,
            form_encoded: false, max_response_bytes: None,
        })
        .map_err(|e| SocialAdapterError::new("network", e.message))?;
    if resp.status != 200 {
        return Err(map_meta_error(resp.status, &resp.body, "Threads"));
    }
    let data = resp.json().unwrap_or(Value::Null);
    let used = data
        .pointer("/data/0/quota_usage")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let total = data
        .pointer("/data/0/config/quota_total")
        .and_then(Value::as_u64)
        .unwrap_or(THREADS_DAILY_POST_LIMIT);
    Ok((used, total))
}

/// Query Instagram dynamic content publishing quota (`content_publishing_limit`).
pub fn fetch_instagram_publishing_limit(
    ig_user_id: &str,
    token: &str,
    http: &mut dyn SocialHttpTransport,
) -> Result<(u64, u64), SocialAdapterError> {
    let resp = http
        .execute(&SocialHttpRequest {
            method: "GET".to_string(),
            url: format!(
                "{META_GRAPH_BASE}/{}/content_publishing_limit?fields=quota_usage,config",
                percent_encode(ig_user_id)
            ),
            headers: vec![("Authorization".to_string(), format!("Bearer {token}"))],
            body: None,
            form_encoded: false, max_response_bytes: None,
        })
        .map_err(|e| SocialAdapterError::new("network", e.message))?;
    if resp.status != 200 {
        return Err(map_meta_error(resp.status, &resp.body, "Instagram"));
    }
    let data = resp.json().unwrap_or(Value::Null);
    let used = data
        .pointer("/data/0/quota_usage")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let total = data
        .pointer("/data/0/config/quota_total")
        .and_then(Value::as_u64)
        .unwrap_or(100);
    Ok((used, total))
}

pub fn publish_pr2b(
    platform: &str,
    req: &SocialPublishRequest,
    root: &Path,
    keyring: &dyn KeyringStore,
    http: &mut dyn SocialHttpTransport,
) -> Result<SocialPublishOutcome, SocialAdapterError> {
    let meta = load_meta(root, platform)?
        .ok_or_else(|| SocialAdapterError::new("not_connected", "Account is not connected."))?;
    let base_token = load_secret(keyring, platform, "access")?
        .ok_or_else(|| SocialAdapterError::new("auth_expired", "Saved session missing."))?;

    let preflight = preflight_pr2b(platform, req, Some(&meta));
    if !preflight.ok {
        let msg = preflight
            .checks
            .iter()
            .find(|c| !c.ok && c.level == "block")
            .map(|c| c.message.clone())
            .unwrap_or_else(|| "Preflight checks failed.".to_string());
        return Err(SocialAdapterError::new(
            "preflight_blocked",
            redact_meta_tokens(&msg),
        ));
    }

    match platform {
        "threads" => publish_threads(req, &meta, base_token.expose(), http),
        "instagram" => publish_instagram(req, &meta, base_token.expose(), http),
        "facebook" => publish_facebook(req, &meta, keyring, base_token.expose(), http),
        _ => Err(SocialAdapterError::new(
            "unsupported_platform",
            "Platform is not supported by Meta adapter.",
        )),
    }
}

fn check_threads_quota(uid: &str, token: &str, http: &mut dyn SocialHttpTransport) -> Result<(), SocialAdapterError> {
    // Fail-open on network/API/parse error so quota lookup hiccups do not block normal publishing.
    if let Ok((used, total)) = fetch_threads_publishing_limit(uid, token, http) {
        if total > 0 && used >= total {
            return Err(SocialAdapterError::new(
                "rate_limited",
                format!(
                    "Threads daily publishing quota reached ({used}/{total}). Wait until your quota resets before publishing."
                ),
            ));
        }
    }
    Ok(())
}

fn check_instagram_quota(
    ig_id: &str,
    token: &str,
    http: &mut dyn SocialHttpTransport,
) -> Result<(), SocialAdapterError> {
    // Fail-open on network/API/parse error so quota lookup hiccups do not block normal publishing.
    if let Ok((used, total)) = fetch_instagram_publishing_limit(ig_id, token, http) {
        if total > 0 && used >= total {
            return Err(SocialAdapterError::new(
                "rate_limited",
                format!(
                    "Instagram daily publishing quota reached ({used}/{total}). Wait until your quota resets before publishing."
                ),
            ));
        }
    }
    Ok(())
}

fn publish_threads(
    req: &SocialPublishRequest,
    meta: &SocialAccountMeta,
    token: &str,
    http: &mut dyn SocialHttpTransport,
) -> Result<SocialPublishOutcome, SocialAdapterError> {
    let uid = &meta.account_id;
    check_threads_quota(uid, token, http)?;

    let is_carousel = req.content_format.as_deref() == Some("carousel");
    let media_url = req
        .media_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let mut form_parts = Vec::new();
    if is_carousel {
        let urls = threads_carousel_urls(req);
        let mut child_ids = Vec::with_capacity(urls.len());
        for url in &urls {
            let is_video = is_video_url(url);
            let mut child_parts = vec![("is_carousel_item", "true".to_string())];
            if is_video {
                child_parts.push(("media_type", "VIDEO".to_string()));
                child_parts.push(("video_url", url.clone()));
            } else {
                child_parts.push(("media_type", "IMAGE".to_string()));
                child_parts.push(("image_url", url.clone()));
            }
            let child_body = child_parts
                .iter()
                .map(|(k, v)| format!("{}={}", percent_encode(k), percent_encode(v)))
                .collect::<Vec<_>>()
                .join("&");
            let child_resp = http
                .execute(&SocialHttpRequest {
                    method: "POST".to_string(),
                    url: format!("{THREADS_GRAPH_BASE}/{}/threads", percent_encode(uid)),
                    headers: vec![("Authorization".to_string(), format!("Bearer {token}"))],
                    body: Some(child_body),
                    form_encoded: true, max_response_bytes: None,
                })
                .map_err(|_| {
                    SocialAdapterError::unknown(
                        "Threads carousel item creation outcome is unknown. Check Threads before retrying.",
                    )
                })?;
            if !(200..300).contains(&child_resp.status) {
                return Err(map_meta_error(
                    child_resp.status,
                    &child_resp.body,
                    "Threads",
                ));
            }
            let child_id = child_resp
                .json()
                .and_then(|v| v.get("id").and_then(Value::as_str).map(str::to_string))
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    SocialAdapterError::new(
                        "publish_failed",
                        "Threads did not return a carousel item container ID.",
                    )
                })?;
            if is_video {
                let mut ready = false;
                for _ in 0..THREADS_MAX_POLL_ATTEMPTS {
                    let st_resp = http
                        .execute(&SocialHttpRequest {
                            method: "GET".to_string(),
                            url: format!(
                                "{THREADS_GRAPH_BASE}/{}?fields=status",
                                percent_encode(&child_id)
                            ),
                            headers: vec![("Authorization".to_string(), format!("Bearer {token}"))],
                            body: None,
                            form_encoded: false, max_response_bytes: None,
                        })
                        .map_err(|_| {
                            SocialAdapterError::unknown(
                                "Threads carousel video status check failed. Check Threads before retrying.",
                            )
                        })?;
                    if !(200..300).contains(&st_resp.status) {
                        return Err(map_meta_error(st_resp.status, &st_resp.body, "Threads"));
                    }
                    let status = st_resp
                        .json()
                        .and_then(|v| {
                            v.get("status")
                                .and_then(Value::as_str)
                                .map(str::to_string)
                        })
                        .unwrap_or_default();
                    match status.as_str() {
                        "FINISHED" | "PUBLISHED" => {
                            ready = true;
                            break;
                        }
                        "ERROR" | "EXPIRED" => {
                            return Err(SocialAdapterError::new(
                                "publish_failed",
                                "Threads carousel video processing failed or expired.",
                            ));
                        }
                        _ => continue,
                    }
                }
                if !ready {
                    return Err(SocialAdapterError::unknown(
                        "Threads carousel video item is still processing. Check Threads before retrying.",
                    ));
                }
            }
            child_ids.push(child_id);
        }
        form_parts.push(("media_type", "CAROUSEL".to_string()));
        form_parts.push(("children", child_ids.join(",")));
    } else if let Some(url) = media_url {
        if is_video_mime(req.media_mime.as_deref()) || is_video_url(url) {
            form_parts.push(("media_type", "VIDEO".to_string()));
            form_parts.push(("video_url", url.to_string()));
        } else {
            form_parts.push(("media_type", "IMAGE".to_string()));
            form_parts.push(("image_url", url.to_string()));
        }
    } else {
        form_parts.push(("media_type", "TEXT".to_string()));
    }
    if !req.text.trim().is_empty() {
        form_parts.push(("text", req.text.clone()));
    }
    if req.ai_disclosure_selected {
        form_parts.push(("is_made_with_ai", "true".to_string()));
    }

    let container_body = form_parts
        .iter()
        .map(|(k, v)| format!("{}={}", percent_encode(k), percent_encode(v)))
        .collect::<Vec<_>>()
        .join("&");

    let create_resp = http
        .execute(&SocialHttpRequest {
            method: "POST".to_string(),
            url: format!("{THREADS_GRAPH_BASE}/{}/threads", percent_encode(uid)),
            headers: vec![("Authorization".to_string(), format!("Bearer {token}"))],
            body: Some(container_body),
            form_encoded: true, max_response_bytes: None,
        })
        .map_err(|_| {
            SocialAdapterError::unknown(
                "Threads container creation outcome is unknown. Check Threads before retrying.",
            )
        })?;
    if !(200..300).contains(&create_resp.status) {
        return Err(map_meta_error(
            create_resp.status,
            &create_resp.body,
            "Threads",
        ));
    }
    let container_id = create_resp
        .json()
        .and_then(|v| v.get("id").and_then(Value::as_str).map(str::to_string))
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            SocialAdapterError::new("publish_failed", "Threads did not return a container ID.")
        })?;

    let publish_resp = http
        .execute(&SocialHttpRequest {
            method: "POST".to_string(),
            url: format!(
                "{THREADS_GRAPH_BASE}/{}/threads_publish",
                percent_encode(uid)
            ),
            headers: vec![("Authorization".to_string(), format!("Bearer {token}"))],
            body: Some(format!("creation_id={}", percent_encode(&container_id))),
            form_encoded: true, max_response_bytes: None,
        })
        .map_err(|_| {
            SocialAdapterError::unknown(
                "Threads publish outcome is unknown. Check your Threads profile before retrying.",
            )
        })?;
    if !(200..300).contains(&publish_resp.status) {
        return Err(map_meta_error(
            publish_resp.status,
            &publish_resp.body,
            "Threads",
        ));
    }
    let post_id = publish_resp
        .json()
        .and_then(|v| v.get("id").and_then(Value::as_str).map(str::to_string))
        .unwrap_or(container_id);
    Ok(SocialPublishOutcome {
        external_id: post_id,
        url: Some(format!("https://www.threads.net/{}", meta.handle)),
        handle: Some(meta.handle.clone()),
        publish_mode: "publish".to_string(),
    })
}

fn publish_instagram(
    req: &SocialPublishRequest,
    meta: &SocialAccountMeta,
    token: &str,
    http: &mut dyn SocialHttpTransport,
) -> Result<SocialPublishOutcome, SocialAdapterError> {
    let ig_id = req
        .target_id
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(&meta.account_id);
    check_instagram_quota(ig_id, token, http)?;

    let media_url = req
        .media_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let local_video_bytes = req
        .media_base64
        .as_deref()
        .filter(|s| !s.trim().is_empty() && is_video_mime(req.media_mime.as_deref()))
        .map(decode_media_base64)
        .transpose()?;

    let mut form_parts = Vec::new();
    if let Some(url) = media_url {
        if is_video_mime(req.media_mime.as_deref()) {
            form_parts.push(("media_type", "REELS".to_string()));
            form_parts.push(("video_url", url.to_string()));
        } else {
            form_parts.push(("image_url", url.to_string()));
        }
    } else if local_video_bytes.is_some() {
        form_parts.push(("media_type", "REELS".to_string()));
        form_parts.push(("upload_type", "resumable".to_string()));
    }
    if !req.text.trim().is_empty() {
        form_parts.push(("caption", req.text.clone()));
    }
    if req.ai_disclosure_selected {
        form_parts.push(("is_ai_generated", "true".to_string()));
    }

    let container_body = form_parts
        .iter()
        .map(|(k, v)| format!("{}={}", percent_encode(k), percent_encode(v)))
        .collect::<Vec<_>>()
        .join("&");

    let create_resp = http
        .execute(&SocialHttpRequest {
            method: "POST".to_string(),
            url: format!("{META_GRAPH_BASE}/{}/media", percent_encode(ig_id)),
            headers: vec![("Authorization".to_string(), format!("Bearer {token}"))],
            body: Some(container_body),
            form_encoded: true, max_response_bytes: None,
        })
        .map_err(|_| {
            SocialAdapterError::unknown(
                "Instagram container creation outcome is unknown. Check Instagram before retrying.",
            )
        })?;
    if !(200..300).contains(&create_resp.status) {
        return Err(map_meta_error(
            create_resp.status,
            &create_resp.body,
            "Instagram",
        ));
    }
    let create_json = create_resp.json().unwrap_or(Value::Null);
    let container_id = create_json
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            SocialAdapterError::new("publish_failed", "Instagram did not return a container ID.")
        })?
        .to_string();

    // Optional resumable upload for Reels/video to rupload.facebook.com using decoded raw bytes.
    if let Some(video_bytes) = local_video_bytes {
        let upload_uri = create_json
            .get("uri")
            .and_then(Value::as_str)
            .filter(|u| u.starts_with("https://rupload.facebook.com/"))
            .ok_or_else(|| {
                SocialAdapterError::new(
                    "publish_failed",
                    "Instagram did not return a valid rupload.facebook.com upload URI.",
                )
            })?;
        let upload_resp = http
            .execute_bytes(&SocialHttpBytesRequest {
                method: "POST".to_string(),
                url: upload_uri.to_string(),
                headers: vec![
                    ("Authorization".to_string(), format!("OAuth {token}")),
                    ("offset".to_string(), "0".to_string()),
                    ("file_size".to_string(), video_bytes.len().to_string()),
                ],
                body: video_bytes,
            })
            .map_err(|_| {
                SocialAdapterError::unknown(
                    "Instagram video upload outcome is unknown. Check Instagram before retrying.",
                )
            })?;
        if !(200..300).contains(&upload_resp.status) {
            return Err(map_meta_error(
                upload_resp.status,
                &upload_resp.body,
                "Instagram",
            ));
        }
    }

    // Step 2: Poll container status_code until FINISHED.
    let mut ready = false;
    for _ in 0..IG_MAX_POLL_ATTEMPTS {
        let status_resp = http
            .execute(&SocialHttpRequest {
                method: "GET".to_string(),
                url: format!(
                    "{META_GRAPH_BASE}/{}?fields=status_code",
                    percent_encode(&container_id)
                ),
                headers: vec![("Authorization".to_string(), format!("Bearer {token}"))],
                body: None,
                form_encoded: false, max_response_bytes: None,
            })
            .map_err(|_| {
                SocialAdapterError::unknown(
                    "Instagram container status check failed. Check Instagram before retrying.",
                )
            })?;
        if !(200..300).contains(&status_resp.status) {
            return Err(map_meta_error(
                status_resp.status,
                &status_resp.body,
                "Instagram",
            ));
        }
        let status_code = status_resp
            .json()
            .and_then(|v| v.get("status_code").and_then(Value::as_str).map(str::to_string))
            .unwrap_or_default();
        match status_code.as_str() {
            "FINISHED" | "PUBLISHED" => {
                ready = true;
                break;
            }
            "ERROR" | "EXPIRED" => {
                return Err(SocialAdapterError::new(
                    "publish_failed",
                    "Instagram media processing failed or container expired.",
                ));
            }
            _ => continue,
        }
    }
    if !ready {
        return Err(SocialAdapterError::unknown(
            "Instagram media container is still processing. Check Instagram before retrying.",
        ));
    }

    // Step 3: Publish container.
    let publish_resp = http
        .execute(&SocialHttpRequest {
            method: "POST".to_string(),
            url: format!("{META_GRAPH_BASE}/{}/media_publish", percent_encode(ig_id)),
            headers: vec![("Authorization".to_string(), format!("Bearer {token}"))],
            body: Some(format!("creation_id={}", percent_encode(&container_id))),
            form_encoded: true, max_response_bytes: None,
        })
        .map_err(|_| {
            SocialAdapterError::unknown(
                "Instagram publish outcome is unknown. Check your Instagram profile before retrying.",
            )
        })?;
    if !(200..300).contains(&publish_resp.status) {
        return Err(map_meta_error(
            publish_resp.status,
            &publish_resp.body,
            "Instagram",
        ));
    }
    let post_id = publish_resp
        .json()
        .and_then(|v| v.get("id").and_then(Value::as_str).map(str::to_string))
        .unwrap_or(container_id);
    Ok(SocialPublishOutcome {
        external_id: post_id,
        url: Some(format!(
            "https://www.instagram.com/{}/",
            meta.handle.trim_start_matches('@')
        )),
        handle: Some(meta.handle.clone()),
        publish_mode: "publish".to_string(),
    })
}

fn publish_facebook(
    req: &SocialPublishRequest,
    meta: &SocialAccountMeta,
    keyring: &dyn KeyringStore,
    fallback_token: &str,
    http: &mut dyn SocialHttpTransport,
) -> Result<SocialPublishOutcome, SocialAdapterError> {
    let page_id = req
        .target_id
        .clone()
        .or_else(|| meta.default_target_id.clone())
        .ok_or_else(|| {
            SocialAdapterError::new("invalid_params", "Target Facebook Page is required.")
        })?;
    let page_token = load_secret(keyring, "facebook", &format!("page_{page_id}"))?
        .map(|s| s.expose().to_string())
        .unwrap_or_else(|| fallback_token.to_string());

    let media_url = req
        .media_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let local_b64 = req
        .media_base64
        .as_deref()
        .filter(|s| !s.trim().is_empty());
    let is_video = is_video_mime(req.media_mime.as_deref());

    let resp = if let Some(data_b64) = local_b64 {
        let raw_bytes = decode_media_base64(data_b64)?;
        let endpoint = if is_video { "videos" } else { "photos" };
        let field_name = if is_video { "description" } else { "caption" };
        let mime = req
            .media_mime
            .as_deref()
            .unwrap_or(if is_video { "video/mp4" } else { "image/png" });
        let filename = if is_video { "upload.mp4" } else { "upload.png" };
        let boundary = "----CrevvMetaBoundary7MA4YWxk";
        let fields: Vec<(&str, &str)> = if req.text.trim().is_empty() {
            vec![]
        } else {
            vec![(field_name, req.text.as_str())]
        };
        let body = build_facebook_multipart(boundary, &fields, "source", filename, mime, &raw_bytes);
        http.execute_bytes(&SocialHttpBytesRequest {
            method: "POST".to_string(),
            url: format!("{META_GRAPH_BASE}/{}/{endpoint}", percent_encode(&page_id)),
            headers: vec![
                ("Authorization".to_string(), format!("Bearer {page_token}")),
                (
                    "Content-Type".to_string(),
                    format!("multipart/form-data; boundary={boundary}"),
                ),
            ],
            body,
        })
    } else if let Some(url) = media_url {
        let endpoint = if is_video { "videos" } else { "photos" };
        let mut parts = Vec::new();
        if is_video {
            parts.push(("file_url", url));
            if !req.text.trim().is_empty() {
                parts.push(("description", req.text.as_str()));
            }
        } else {
            parts.push(("url", url));
            if !req.text.trim().is_empty() {
                parts.push(("caption", req.text.as_str()));
            }
        }
        let body = parts
            .iter()
            .map(|(k, v)| format!("{}={}", percent_encode(k), percent_encode(v)))
            .collect::<Vec<_>>()
            .join("&");
        http.execute(&SocialHttpRequest {
            method: "POST".to_string(),
            url: format!("{META_GRAPH_BASE}/{}/{endpoint}", percent_encode(&page_id)),
            headers: vec![("Authorization".to_string(), format!("Bearer {page_token}"))],
            body: Some(body),
            form_encoded: true, max_response_bytes: None,
        })
    } else {
        let mut parts = vec![("message", req.text.as_str())];
        if let Some(ref link) = req.destination_url {
            if !link.trim().is_empty() {
                parts.push(("link", link.trim()));
            }
        }
        let body = parts
            .iter()
            .map(|(k, v)| format!("{}={}", percent_encode(k), percent_encode(v)))
            .collect::<Vec<_>>()
            .join("&");
        http.execute(&SocialHttpRequest {
            method: "POST".to_string(),
            url: format!("{META_GRAPH_BASE}/{}/feed", percent_encode(&page_id)),
            headers: vec![("Authorization".to_string(), format!("Bearer {page_token}"))],
            body: Some(body),
            form_encoded: true, max_response_bytes: None,
        })
    }
    .map_err(|_| {
        SocialAdapterError::unknown(
            "Facebook Page publish outcome is unknown. Check your Page before retrying.",
        )
    })?;

    if !(200..300).contains(&resp.status) {
        return Err(map_meta_error(
            resp.status,
            &resp.body,
            "Facebook Pages",
        ));
    }
    let data = resp.json().unwrap_or(Value::Null);
    let post_id = data
        .get("post_id")
        .or_else(|| data.get("id"))
        .and_then(Value::as_str)
        .unwrap_or("fb_post")
        .to_string();

    // Graph API v27.0: apply optional is_ai_generated via post-publish update ONLY if opted in.
    if req.ai_disclosure_selected && post_id != "fb_post" {
        let update_resp = http
            .execute(&SocialHttpRequest {
                method: "POST".to_string(),
                url: format!("{META_GRAPH_BASE}/{}", percent_encode(&post_id)),
                headers: vec![("Authorization".to_string(), format!("Bearer {page_token}"))],
                body: Some("is_ai_generated=true".to_string()),
                form_encoded: true, max_response_bytes: None,
            })
            .map_err(|_| {
                SocialAdapterError::unknown(
                    "Facebook post was created, but applying the AI label had an unknown outcome. Check your Page.",
                )
            })?;
        if !(200..300).contains(&update_resp.status) {
            return Err(map_meta_error(
                update_resp.status,
                &update_resp.body,
                "Facebook Pages",
            ));
        }
    }

    Ok(SocialPublishOutcome {
        external_id: post_id.clone(),
        url: Some(format!("https://www.facebook.com/{post_id}")),
        handle: Some(meta.handle.clone()),
        publish_mode: "publish".to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keyring::{KeyringError, SecretString};
    use crate::platform_registry::AiMediaKind;
    use crate::social::http::{SocialHttpError, SocialHttpErrorKind, SocialHttpResponse};
    use crate::x_crypto::base64_encode;
    use serde_json::json;
    use std::collections::{HashMap, VecDeque};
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

    struct QueueHttp {
        responses: VecDeque<Result<SocialHttpResponse, SocialHttpError>>,
        recorded: Vec<SocialHttpRequest>,
        recorded_bytes: Vec<SocialHttpBytesRequest>,
    }

    impl QueueHttp {
        fn new(responses: Vec<Result<SocialHttpResponse, SocialHttpError>>) -> Self {
            Self {
                responses: responses.into(),
                recorded: Vec::new(),
                recorded_bytes: Vec::new(),
            }
        }
    }

    impl SocialHttpTransport for QueueHttp {
        fn execute(
            &mut self,
            req: &SocialHttpRequest,
        ) -> Result<SocialHttpResponse, SocialHttpError> {
            self.recorded.push(req.clone());
            self.responses.pop_front().unwrap_or_else(|| {
                Err(SocialHttpError {
                    kind: SocialHttpErrorKind::Network,
                    message: "No mock response queued.",
                })
            })
        }

        fn execute_bytes(
            &mut self,
            req: &SocialHttpBytesRequest,
        ) -> Result<SocialHttpResponse, SocialHttpError> {
            self.recorded_bytes.push(req.clone());
            self.responses.pop_front().unwrap_or_else(|| {
                Err(SocialHttpError {
                    kind: SocialHttpErrorKind::Network,
                    message: "No mock response queued.",
                })
            })
        }
    }

    fn temp_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("crevv_pr2b_{name}_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn ok_quota(used: u64, total: u64) -> Result<SocialHttpResponse, SocialHttpError> {
        Ok(SocialHttpResponse {
            status: 200,
            body: format!(r#"{{"data":[{{"quota_usage":{used},"config":{{"quota_total":{total}}}}}]}}"#),
        })
    }

    fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
        if needle.is_empty() {
            return Some(0);
        }
        haystack.windows(needle.len()).position(|w| w == needle)
    }

    #[test]
    fn public_media_url_validation_positive_and_negative() {
        assert!(validate_public_media_url("https://cdn.example.com/photo.jpg").is_ok());
        assert!(validate_public_media_url("https://cdn.example.com:443/v.mp4").is_ok());

        for bad in [
            "",
            "http://cdn.example.com/photo.jpg",
            "https://cdn.example.com:8443/photo.jpg",
            "https://127.0.0.1/photo.jpg",
            "https://10.0.0.1/photo.jpg",
            "https://192.168.1.5/photo.jpg",
            "https://169.254.169.254/latest/meta-data",
            "https://localhost/photo.jpg",
        ] {
            assert!(validate_public_media_url(bad).is_err(), "should reject {bad}");
        }
    }

    #[test]
    fn redacts_meta_token_prefixes_and_error_paths() {
        let msg = "Failed with EAA1234567890ABCDEF and THAA9876543210XYZ and IGAAqwerty123456";
        let redacted = redact_meta_tokens(msg);
        assert!(!redacted.contains("EAA1234567890"));
        assert!(!redacted.contains("THAA9876543210"));
        assert!(!redacted.contains("IGAAqwerty123456"));
        assert_eq!(redacted.matches("[redacted]").count(), 3);

        // Even if a caller passes a token-bearing label or response body, errors never leak it.
        let err = map_meta_error(
            500,
            r#"{"error":{"message":"bad EAAleakTokenValue9999"}}"#,
            "Threads THAAleakLabel9999",
        );
        assert!(!err.message.contains("EAAleakTokenValue9999"));
        assert!(!err.message.contains("THAAleakLabel9999"));
        assert!(err.message.contains("[redacted]"));
    }

    #[test]
    fn threads_connect_status_publish_carousel_quota_and_disconnect() {
        let root = temp_dir("threads");
        let kr = InMemoryKeyring::new();
        let mut http = QueueHttp::new(vec![
            Ok(SocialHttpResponse {
                status: 200,
                body: r#"{"id":"th_101","username":"creator"}"#.into(),
            }),
            // publish #1 (AI label OFF): quota -> container -> publish
            ok_quota(12, 250),
            Ok(SocialHttpResponse {
                status: 200,
                body: r#"{"id":"c1"}"#.into(),
            }),
            Ok(SocialHttpResponse {
                status: 200,
                body: r#"{"id":"p1"}"#.into(),
            }),
            // publish #2 (carousel, AI label ON): quota -> child1 -> child2 -> parent -> publish
            ok_quota(13, 250),
            Ok(SocialHttpResponse {
                status: 200,
                body: r#"{"id":"child_1"}"#.into(),
            }),
            Ok(SocialHttpResponse {
                status: 200,
                body: r#"{"id":"child_2"}"#.into(),
            }),
            Ok(SocialHttpResponse {
                status: 200,
                body: r#"{"id":"parent_1"}"#.into(),
            }),
            Ok(SocialHttpResponse {
                status: 200,
                body: r#"{"id":"p2"}"#.into(),
            }),
            // publish #3: quota exhausted (250/250) -> blocked without POST
            ok_quota(250, 250),
            // publish #4: quota check network error -> fail-open, still publishes
            Err(SocialHttpError {
                kind: SocialHttpErrorKind::Network,
                message: "Network request failed.",
            }),
            Ok(SocialHttpResponse {
                status: 200,
                body: r#"{"id":"c4"}"#.into(),
            }),
            Ok(SocialHttpResponse {
                status: 200,
                body: r#"{"id":"p4"}"#.into(),
            }),
            // rate limit error on publish POST (quota ok)
            ok_quota(14, 250),
            Ok(SocialHttpResponse {
                status: 429,
                body: r#"{"error":{"code":4}}"#.into(),
            }),
        ]);

        let st = connect_pr2b(
            "threads",
            &json!({ "access_token": "THAAsecretTokenValue999" }),
            &root,
            &kr,
            &mut http,
            1000,
        )
        .unwrap();
        assert_eq!(st.status, "connected");
        assert_eq!(st.handle.as_deref(), Some("@creator"));

        // Carousel validation: insufficient count & invalid child URL blocked
        let too_few = preflight_pr2b(
            "threads",
            &SocialPublishRequest {
                text: "Only one item".into(),
                content_format: Some("carousel".into()),
                media_urls: vec!["https://cdn.example.com/1.jpg".into()],
                ..Default::default()
            },
            None,
        );
        assert!(!too_few.ok);
        assert!(too_few.checks.iter().any(|c| c.id == "threads_carousel_count" && !c.ok));

        let bad_child = preflight_pr2b(
            "threads",
            &SocialPublishRequest {
                text: "Bad child URL".into(),
                content_format: Some("carousel".into()),
                media_urls: vec![
                    "https://cdn.example.com/1.jpg".into(),
                    "http://127.0.0.1/bad.jpg".into(),
                ],
                ..Default::default()
            },
            None,
        );
        assert!(!bad_child.ok);
        assert!(bad_child.checks.iter().any(|c| c.id == "threads_public_media_url" && !c.ok));

        // Cached status (zero network)
        let cached = status_pr2b("threads", &root, &kr, false, &mut http, 1001).unwrap();
        assert_eq!(cached.status, "connected");

        // Publish #1 without AI label
        let req_off = SocialPublishRequest {
            text: "Short punchy take. What do you think?".into(),
            media_url: Some("https://cdn.example.com/a.jpg".into()),
            ai_media_kind: AiMediaKind::RealisticImage,
            ai_disclosure_selected: false,
            ..Default::default()
        };
        let out1 = publish_pr2b("threads", &req_off, &root, &kr, &mut http).unwrap();
        assert_eq!(out1.external_id, "p1");
        assert!(http.recorded[1].url.contains("threads_publishing_limit"));
        assert!(!http.recorded[2].body.as_deref().unwrap().contains("is_made_with_ai"));
        assert!(http.recorded[2].body.as_deref().unwrap().contains("media_type=IMAGE"));

        // Publish #2 carousel with AI label ON: child items first (NO AI flag), parent has children= + AI flag, then publish
        let req_on = SocialPublishRequest {
            text: "Carousel take".into(),
            content_format: Some("carousel".into()),
            media_urls: vec![
                "https://cdn.example.com/1.jpg".into(),
                "https://cdn.example.com/2.jpg".into(),
            ],
            ai_media_kind: AiMediaKind::RealisticImage,
            ai_disclosure_selected: true,
            ..Default::default()
        };
        let out2 = publish_pr2b("threads", &req_on, &root, &kr, &mut http).unwrap();
        assert_eq!(out2.external_id, "p2");
        let child1_body = http.recorded[5].body.as_deref().unwrap();
        let child2_body = http.recorded[6].body.as_deref().unwrap();
        let parent_body = http.recorded[7].body.as_deref().unwrap();
        let publish_req = &http.recorded[8];
        assert!(child1_body.contains("is_carousel_item=true"));
        assert!(!child1_body.contains("is_made_with_ai"));
        assert!(child2_body.contains("is_carousel_item=true"));
        assert!(!child2_body.contains("is_made_with_ai"));
        assert!(parent_body.contains("media_type=CAROUSEL"));
        assert!(parent_body.contains("children=child_1%2Cchild_2"));
        assert!(parent_body.contains("is_made_with_ai=true"));
        assert!(publish_req.url.ends_with("/threads_publish"));
        assert_eq!(publish_req.body.as_deref(), Some("creation_id=parent_1"));

        // Publish #3: quota exhausted blocks before container POST
        let before_count = http.recorded.len();
        let quota_err = publish_pr2b("threads", &req_off, &root, &kr, &mut http).unwrap_err();
        assert_eq!(quota_err.kind, "rate_limited");
        assert!(quota_err.message.contains("250/250"));
        assert_eq!(http.recorded.len(), before_count + 1); // only quota GET

        // Publish #4: quota query failure fails open and publishes normally
        let out4 = publish_pr2b("threads", &req_off, &root, &kr, &mut http).unwrap();
        assert_eq!(out4.external_id, "p4");

        // Rate limit mapping on publish POST
        let err = publish_pr2b("threads", &req_off, &root, &kr, &mut http).unwrap_err();
        assert_eq!(err.kind, "rate_limited");
        assert!(!err.message.contains("THAAsecretTokenValue999"));

        disconnect_pr2b("threads", &root, &kr);
        let after = status_pr2b("threads", &root, &kr, false, &mut http, 1002).unwrap();
        assert_eq!(after.status, "disconnected");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn instagram_blocks_text_only_and_runs_3step_with_raw_resumable_bytes_and_quota() {
        let root = temp_dir("instagram");
        let kr = InMemoryKeyring::new();
        let raw_video: Vec<u8> = vec![0x00, 0x00, 0x00, 0x18, b'f', b't', b'y', b'p', 0xff, 0x00, 0xfe, 0x80];
        let video_b64 = base64_encode(&raw_video);

        let mut http = QueueHttp::new(vec![
            Ok(SocialHttpResponse {
                status: 200,
                body: r#"{"id":"ig_42","username":"visualstudio"}"#.into(),
            }),
            // 3-step image publish with AI label ON (quota ok)
            ok_quota(5, 100),
            Ok(SocialHttpResponse {
                status: 200,
                body: r#"{"id":"ig_c1"}"#.into(),
            }),
            Ok(SocialHttpResponse {
                status: 200,
                body: r#"{"status_code":"FINISHED"}"#.into(),
            }),
            Ok(SocialHttpResponse {
                status: 200,
                body: r#"{"id":"ig_p1"}"#.into(),
            }),
            // resumable Reels upload (quota ok) -> execute_bytes
            ok_quota(6, 100),
            Ok(SocialHttpResponse {
                status: 200,
                body: r#"{"id":"ig_c2","uri":"https://rupload.facebook.com/ig-api-upload/v27.0/ig_c2"}"#.into(),
            }),
            Ok(SocialHttpResponse {
                status: 200,
                body: r#"{"success":true}"#.into(),
            }),
            Ok(SocialHttpResponse {
                status: 200,
                body: r#"{"status_code":"FINISHED"}"#.into(),
            }),
            Ok(SocialHttpResponse {
                status: 200,
                body: r#"{"id":"ig_p2"}"#.into(),
            }),
            // quota exhausted (100/100)
            ok_quota(100, 100),
            // quota lookup fails -> fail open, publish returns 2207042
            Err(SocialHttpError {
                kind: SocialHttpErrorKind::Timeout,
                message: "Request timed out.",
            }),
            Ok(SocialHttpResponse {
                status: 400,
                body: r#"{"error":{"code":9,"error_subcode":2207042}}"#.into(),
            }),
        ]);

        connect_pr2b(
            "instagram",
            &json!({ "access_token": "IGAAsecretTokenValue888" }),
            &root,
            &kr,
            &mut http,
            1000,
        )
        .unwrap();

        // Text-only must be blocked by preflight.
        let text_only = preflight_pr2b(
            "instagram",
            &SocialPublishRequest {
                text: "Caption without media".into(),
                ..Default::default()
            },
            None,
        );
        assert!(!text_only.ok);

        // Local video artifact id satisfies preflight media check.
        let art_preflight = preflight_pr2b(
            "instagram",
            &SocialPublishRequest {
                text: "Reel from local artifact".into(),
                media_artifact_id: Some("art-123".into()),
                media_mime: Some("video/mp4".into()),
                ..Default::default()
            },
            None,
        );
        assert!(art_preflight.ok);

        // 3-step image publish with AI label ON
        let img_req = SocialPublishRequest {
            text: "High contrast photo caption".into(),
            media_url: Some("https://cdn.example.com/photo.jpg".into()),
            ai_media_kind: AiMediaKind::RealisticImage,
            ai_disclosure_selected: true,
            ..Default::default()
        };
        let out = publish_pr2b("instagram", &img_req, &root, &kr, &mut http).unwrap();
        assert_eq!(out.external_id, "ig_p1");
        assert!(http.recorded[1].url.contains("content_publishing_limit"));
        assert!(http.recorded[2].body.as_deref().unwrap().contains("is_ai_generated=true"));
        assert!(http.recorded[3].url.contains("fields=status_code"));
        assert!(http.recorded[4].url.ends_with("/media_publish"));

        // Resumable Reels upload sends decoded raw bytes (NOT base64 text)
        let reel_req = SocialPublishRequest {
            text: "New reel".into(),
            media_base64: Some(video_b64.clone()),
            media_mime: Some("video/mp4".into()),
            media_bytes: Some(raw_video.len()),
            ai_disclosure_selected: false,
            ..Default::default()
        };
        let out2 = publish_pr2b("instagram", &reel_req, &root, &kr, &mut http).unwrap();
        assert_eq!(out2.external_id, "ig_p2");
        assert_eq!(http.recorded_bytes.len(), 1);
        let upload_req = &http.recorded_bytes[0];
        assert!(upload_req.url.starts_with("https://rupload.facebook.com/"));
        assert_eq!(upload_req.body, raw_video);
        assert_ne!(upload_req.body, video_b64.as_bytes());
        assert!(upload_req
            .headers
            .iter()
            .any(|(k, v)| k == "file_size" && v == &raw_video.len().to_string()));

        // Quota exhausted blocks before container POST
        let before = http.recorded.len();
        let quota_err = publish_pr2b("instagram", &img_req, &root, &kr, &mut http).unwrap_err();
        assert_eq!(quota_err.kind, "rate_limited");
        assert!(quota_err.message.contains("100/100"));
        assert_eq!(http.recorded.len(), before + 1);

        // Quota query failure fails open; API subcode 2207042 still maps to rate_limited
        let err = publish_pr2b("instagram", &img_req, &root, &kr, &mut http).unwrap_err();
        assert_eq!(err.kind, "rate_limited");
        assert!(!err.message.contains("IGAAsecretTokenValue888"));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn facebook_pages_multipart_raw_bytes_v27_ai_label_and_error_codes() {
        let root = temp_dir("facebook");
        let kr = InMemoryKeyring::new();
        let raw_png: Vec<u8> = vec![0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00, 0xfe];
        let png_b64 = base64_encode(&raw_png);

        let mut http = QueueHttp::new(vec![
            Ok(SocialHttpResponse {
                status: 200,
                body: r#"{"data":[{"id":"pg_1","name":"Crevv Studio","access_token":"EAApageTokenSecret111"}]}"#.into(),
            }),
            // Photo multipart raw-bytes upload + v27.0 AI label update
            Ok(SocialHttpResponse {
                status: 200,
                body: r#"{"id":"photo_9","post_id":"pg_1_99"}"#.into(),
            }),
            Ok(SocialHttpResponse {
                status: 200,
                body: r#"{"success":true}"#.into(),
            }),
            // Error 190 (auth_expired)
            Ok(SocialHttpResponse {
                status: 400,
                body: r#"{"error":{"code":190}}"#.into(),
            }),
            // Error 368 (policy block)
            Ok(SocialHttpResponse {
                status: 400,
                body: r#"{"error":{"code":368}}"#.into(),
            }),
            // Network timeout -> unknown_outcome
            Err(SocialHttpError {
                kind: SocialHttpErrorKind::Timeout,
                message: "Request timed out.",
            }),
        ]);

        let st = connect_pr2b(
            "facebook",
            &json!({ "access_token": "EAAuserTokenSecret000" }),
            &root,
            &kr,
            &mut http,
            1000,
        )
        .unwrap();
        assert_eq!(st.targets.len(), 1);
        assert_eq!(st.targets[0].id, "pg_1");

        // Ensure metadata JSON contains zero tokens.
        let meta_raw = std::fs::read_to_string(root.join("social").join("facebook.json")).unwrap();
        assert!(!meta_raw.contains("EAAuserTokenSecret000"));
        assert!(!meta_raw.contains("EAApageTokenSecret111"));

        let req = SocialPublishRequest {
            text: "Community update with photo".into(),
            target_id: Some("pg_1".into()),
            media_base64: Some(png_b64.clone()),
            media_mime: Some("image/png".into()),
            ai_media_kind: AiMediaKind::RealisticImage,
            ai_disclosure_selected: true,
            ..Default::default()
        };
        let out = publish_pr2b("facebook", &req, &root, &kr, &mut http).unwrap();
        assert_eq!(out.external_id, "pg_1_99");
        assert_eq!(http.recorded_bytes.len(), 1);
        let mp = &http.recorded_bytes[0];
        assert!(mp.url.ends_with("/pg_1/photos"));
        assert!(mp
            .headers
            .iter()
            .any(|(k, v)| k == "Content-Type" && v.starts_with("multipart/form-data;")));
        assert!(
            find_subslice(&mp.body, &raw_png).is_some(),
            "multipart body must contain raw decoded bytes"
        );
        assert!(
            find_subslice(&mp.body, png_b64.as_bytes()).is_none(),
            "multipart body must not contain base64 text"
        );
        assert!(
            find_subslice(&mp.body, b"Content-Transfer-Encoding").is_none(),
            "multipart body must not set Content-Transfer-Encoding: base64"
        );
        assert!(http.recorded[1].url.ends_with("/pg_1_99"));
        assert_eq!(http.recorded[1].body.as_deref(), Some("is_ai_generated=true"));

        // Error mappings
        let e190 = publish_pr2b("facebook", &req, &root, &kr, &mut http).unwrap_err();
        assert_eq!(e190.kind, "auth_expired");
        let e368 = publish_pr2b("facebook", &req, &root, &kr, &mut http).unwrap_err();
        assert_eq!(e368.kind, "content_rejected");
        let unk = publish_pr2b("facebook", &req, &root, &kr, &mut http).unwrap_err();
        assert_eq!(unk.kind, "unknown_outcome");
        assert!(unk.uncertain_outcome);

        // Disconnect removes page token too
        disconnect_pr2b("facebook", &root, &kr);
        assert!(load_secret(&kr, "facebook", "page_pg_1").unwrap().is_none());
        let _ = std::fs::remove_dir_all(&root);
    }
}
