//! Batch-2 PR-2a social platform adapters (5 platforms):
//! LinkedIn, Pinterest, Dribbble, Twitch, and Reddit (legacy approved apps).
//!
//! All secrets are stored strictly in OS Keychain under
//! `social:<platform_id>:<slot>` (`access`, `refresh`, `client_secret`) and
//! kept under `MAX_KEYRING_SECRET_BYTES`. Errors never echo tokens, client
//! secrets, or raw response bodies.

use std::path::Path;

use serde_json::{json, Value};

use crate::adapter_config::rfc3339_now;
use crate::keyring::KeyringStore;
use crate::platform_registry::{evaluate_ai_disclosure_hint, platform_descriptor};
use crate::social::http::{SocialHttpRequest, SocialHttpTransport};
use crate::social::{
    delete_meta, delete_secret, load_meta, load_secret, save_meta, save_secret_bounded,
    PreflightCheckItem, SocialAccountMeta, SocialAdapterError, SocialPreflightOutcome,
    SocialPublishOutcome, SocialPublishRequest, SocialStatusInfo, SocialTarget,
};
use crate::x_crypto::percent_encode;

/// Pinned LinkedIn REST API version header (YYYYMM).
pub const LINKEDIN_API_VERSION: &str = "202601";
/// Dribbble v2 API strict maximum shot size (8 MB).
pub const DRIBBBLE_MAX_IMAGE_BYTES: usize = 8 * 1024 * 1024;
/// Allowed Twitch announcement colors.
const TWITCH_COLORS: &[&str] = &["blue", "green", "orange", "purple", "primary"];
/// Allowed Dribbble MIME types.
const DRIBBBLE_ALLOWED_MIMES: &[&str] = &["image/gif", "image/jpeg", "image/jpg", "image/png"];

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

fn is_valid_https_url(raw: &str) -> bool {
    crevv_adapters::validate_public_url_443(raw.trim(), "https").is_ok()
}

fn save_optional_oauth_tokens(
    keyring: &dyn KeyringStore,
    platform: &str,
    params: &Value,
    access_token: &str,
) -> Result<Option<u64>, SocialAdapterError> {
    save_secret_bounded(keyring, platform, "access", access_token)?;
    if let Some(refresh) = opt_str(params, "refresh_token") {
        save_secret_bounded(keyring, platform, "refresh", &refresh)?;
    }
    if let Some(secret) = opt_str(params, "client_secret") {
        save_secret_bounded(keyring, platform, "client_secret", &secret)?;
    }
    Ok(params.get("token_expires_at").and_then(Value::as_u64))
}

fn map_http_status(status: u16, platform_label: &str) -> SocialAdapterError {
    match status {
        401 | 403 => SocialAdapterError::new(
            "auth_expired",
            format!("{platform_label} rejected the saved credentials. Reconnect your account."),
        ),
        429 => SocialAdapterError::new(
            "rate_limited",
            format!("{platform_label} rate limit reached. Wait a moment and try again."),
        ),
        _ => SocialAdapterError::new(
            "publish_failed",
            format!("{platform_label} returned an error (HTTP {status})."),
        ),
    }
}

pub fn connect_pr2a(
    platform: &str,
    params: &Value,
    root: &Path,
    keyring: &dyn KeyringStore,
    http: &mut dyn SocialHttpTransport,
    _now_secs: u64,
) -> Result<SocialStatusInfo, SocialAdapterError> {
    let checked_at = rfc3339_now();
    match platform {
        "linkedin" => {
            let token = req_str(params, "access_token")?;
            let resp = http
                .execute(&SocialHttpRequest {
                    method: "GET".to_string(),
                    url: "https://api.linkedin.com/v2/userinfo".to_string(),
                    headers: vec![("Authorization".to_string(), format!("Bearer {token}"))],
                    body: None,
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|e| SocialAdapterError::new("network", e.message))?;
            if resp.status != 200 {
                return Err(SocialAdapterError::new(
                    "auth_failed",
                    "LinkedIn rejected the access token.",
                ));
            }
            let data = resp.json().unwrap_or(Value::Null);
            let sub = data
                .get("sub")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    SocialAdapterError::new(
                        "auth_failed",
                        "LinkedIn did not return a member ID. Ensure openid and profile scopes are granted.",
                    )
                })?
                .to_string();
            let handle = data
                .get("name")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| sub.clone());
            let author_urn = format!("urn:li:person:{sub}");
            let targets = vec![SocialTarget {
                id: author_urn.clone(),
                label: format!("{handle} (Personal)"),
            }];
            let expires_at = save_optional_oauth_tokens(keyring, "linkedin", params, &token)?;
            let auth_mode = opt_str(params, "auth_mode").unwrap_or_else(|| "oauth2".to_string());
            let meta = SocialAccountMeta {
                platform: "linkedin".to_string(),
                auth_mode: auth_mode.clone(),
                account_id: author_urn.clone(),
                handle: handle.clone(),
                client_id: opt_str(params, "client_id"),
                default_target_id: Some(author_urn),
                targets: targets.clone(),
                token_expires_at: expires_at,
                updated_at: checked_at.clone(),
                ..Default::default()
            };
            save_meta(root, &meta)?;
            Ok(SocialStatusInfo {
                platform: "linkedin".to_string(),
                status: "connected".to_string(),
                handle: Some(handle),
                account_id: Some(meta.account_id),
                auth_mode: Some(auth_mode),
                instance_host: None,
                targets,
                char_limit: Some(3000),
                checked_at,
            })
        }
        "pinterest" => {
            let token = req_str(params, "access_token")?;
            let use_sandbox = params
                .get("use_sandbox")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let base = if use_sandbox {
                "https://api-sandbox.pinterest.com/v5"
            } else {
                "https://api.pinterest.com/v5"
            };
            let acct_resp = http
                .execute(&SocialHttpRequest {
                    method: "GET".to_string(),
                    url: format!("{base}/user_account"),
                    headers: vec![("Authorization".to_string(), format!("Bearer {token}"))],
                    body: None,
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|e| SocialAdapterError::new("network", e.message))?;
            if acct_resp.status != 200 {
                return Err(SocialAdapterError::new(
                    "auth_failed",
                    "Pinterest rejected the access token.",
                ));
            }
            let acct = acct_resp.json().unwrap_or(Value::Null);
            let handle = acct
                .get("username")
                .and_then(Value::as_str)
                .unwrap_or("pinterest_user")
                .to_string();
            let account_id = acct
                .get("id")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| handle.clone());

            let targets = http
                .execute(&SocialHttpRequest {
                    method: "GET".to_string(),
                    url: format!("{base}/boards?page_size=25"),
                    headers: vec![("Authorization".to_string(), format!("Bearer {token}"))],
                    body: None,
                    form_encoded: false, max_response_bytes: None,
                })
                .ok()
                .and_then(|r| if r.status == 200 { r.json() } else { None })
                .and_then(|v| v.get("items").and_then(Value::as_array).cloned())
                .map(|arr| {
                    arr.into_iter()
                        .filter_map(|b| {
                            let id = b.get("id")?.as_str()?.to_string();
                            let name = b.get("name")?.as_str()?.to_string();
                            Some(SocialTarget { id, label: name })
                        })
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();

            let expires_at = save_optional_oauth_tokens(keyring, "pinterest", params, &token)?;
            let auth_mode = opt_str(params, "auth_mode").unwrap_or_else(|| "oauth2".to_string());
            let audit_tier = if use_sandbox { "sandbox" } else { "standard" };
            let meta = SocialAccountMeta {
                platform: "pinterest".to_string(),
                auth_mode: auth_mode.clone(),
                account_id: account_id.clone(),
                handle: handle.clone(),
                client_id: opt_str(params, "client_id"),
                default_target_id: targets.first().map(|t| t.id.clone()),
                targets: targets.clone(),
                token_expires_at: expires_at,
                audit_tier: Some(audit_tier.into()),
                updated_at: checked_at.clone(),
                ..Default::default()
            };
            save_meta(root, &meta)?;
            Ok(SocialStatusInfo {
                platform: "pinterest".to_string(),
                status: "connected".to_string(),
                handle: Some(handle),
                account_id: Some(account_id),
                auth_mode: Some(auth_mode),
                instance_host: None,
                targets,
                char_limit: Some(800),
                checked_at,
            })
        }
        "dribbble" => {
            let token = req_str(params, "access_token")?;
            let resp = http
                .execute(&SocialHttpRequest {
                    method: "GET".to_string(),
                    url: "https://api.dribbble.com/v2/user".to_string(),
                    headers: vec![("Authorization".to_string(), format!("Bearer {token}"))],
                    body: None,
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|e| SocialAdapterError::new("network", e.message))?;
            if resp.status != 200 {
                return Err(SocialAdapterError::new(
                    "auth_failed",
                    "Dribbble rejected the access token.",
                ));
            }
            let data = resp.json().unwrap_or(Value::Null);
            let account_id = data
                .get("id")
                .map(|v| v.to_string())
                .unwrap_or_default();
            let handle = data
                .get("login")
                .and_then(Value::as_str)
                .or_else(|| data.get("name").and_then(Value::as_str))
                .unwrap_or("dribbble_user")
                .to_string();
            let expires_at = save_optional_oauth_tokens(keyring, "dribbble", params, &token)?;
            let auth_mode = opt_str(params, "auth_mode").unwrap_or_else(|| "oauth2".to_string());
            let meta = SocialAccountMeta {
                platform: "dribbble".to_string(),
                auth_mode: auth_mode.clone(),
                account_id: account_id.clone(),
                handle: handle.clone(),
                client_id: opt_str(params, "client_id"),
                token_expires_at: expires_at,
                updated_at: checked_at.clone(),
                ..Default::default()
            };
            save_meta(root, &meta)?;
            Ok(SocialStatusInfo {
                platform: "dribbble".to_string(),
                status: "connected".to_string(),
                handle: Some(handle),
                account_id: Some(account_id),
                auth_mode: Some(auth_mode),
                instance_host: None,
                targets: vec![],
                char_limit: Some(40000),
                checked_at,
            })
        }
        "twitch" => {
            let token = req_str(params, "access_token")?;
            let client_id = req_str(params, "client_id")?;
            let resp = http
                .execute(&SocialHttpRequest {
                    method: "GET".to_string(),
                    url: "https://api.twitch.tv/helix/users".to_string(),
                    headers: vec![
                        ("Authorization".to_string(), format!("Bearer {token}")),
                        ("Client-Id".to_string(), client_id.clone()),
                    ],
                    body: None,
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|e| SocialAdapterError::new("network", e.message))?;
            if resp.status != 200 {
                return Err(SocialAdapterError::new(
                    "auth_failed",
                    "Twitch rejected the access token or Client ID.",
                ));
            }
            let data = resp.json().unwrap_or(Value::Null);
            let user = data
                .get("data")
                .and_then(Value::as_array)
                .and_then(|arr| arr.first())
                .ok_or_else(|| {
                    SocialAdapterError::new("auth_failed", "Twitch did not return user info.")
                })?;
            let broadcaster_id = user
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let login = user
                .get("login")
                .and_then(Value::as_str)
                .unwrap_or(&broadcaster_id)
                .to_string();
            let targets = vec![SocialTarget {
                id: broadcaster_id.clone(),
                label: format!("#{login}"),
            }];
            let expires_at = save_optional_oauth_tokens(keyring, "twitch", params, &token)?;
            let auth_mode = opt_str(params, "auth_mode").unwrap_or_else(|| "oauth2".to_string());
            let meta = SocialAccountMeta {
                platform: "twitch".to_string(),
                auth_mode: auth_mode.clone(),
                account_id: broadcaster_id.clone(),
                handle: login.clone(),
                client_id: Some(client_id),
                channel_id: Some(broadcaster_id.clone()),
                default_target_id: Some(broadcaster_id),
                targets: targets.clone(),
                token_expires_at: expires_at,
                updated_at: checked_at.clone(),
                ..Default::default()
            };
            save_meta(root, &meta)?;
            Ok(SocialStatusInfo {
                platform: "twitch".to_string(),
                status: "connected".to_string(),
                handle: Some(login),
                account_id: Some(meta.account_id),
                auth_mode: Some(auth_mode),
                instance_host: None,
                targets,
                char_limit: Some(500),
                checked_at,
            })
        }
        "reddit" => {
            let token = req_str(params, "access_token")?;
            let resp = http
                .execute(&SocialHttpRequest {
                    method: "GET".to_string(),
                    url: "https://oauth.reddit.com/api/v1/me".to_string(),
                    headers: vec![("Authorization".to_string(), format!("Bearer {token}"))],
                    body: None,
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|e| SocialAdapterError::new("network", e.message))?;
            if resp.status != 200 {
                return Err(SocialAdapterError::new(
                    "auth_failed",
                    "Reddit rejected the legacy OAuth token.",
                ));
            }
            let data = resp.json().unwrap_or(Value::Null);
            let name = data
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("redditor")
                .to_string();
            let account_id = data
                .get("id")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| name.clone());
            let expires_at = save_optional_oauth_tokens(keyring, "reddit", params, &token)?;
            let auth_mode = opt_str(params, "auth_mode").unwrap_or_else(|| "oauth2".to_string());
            let meta = SocialAccountMeta {
                platform: "reddit".to_string(),
                auth_mode: auth_mode.clone(),
                account_id: account_id.clone(),
                handle: format!("u/{name}"),
                client_id: opt_str(params, "client_id"),
                token_expires_at: expires_at,
                audit_tier: Some("legacy".to_string()),
                updated_at: checked_at.clone(),
                ..Default::default()
            };
            save_meta(root, &meta)?;
            Ok(SocialStatusInfo {
                platform: "reddit".to_string(),
                status: "connected".to_string(),
                handle: Some(meta.handle),
                account_id: Some(account_id),
                auth_mode: Some(auth_mode),
                instance_host: None,
                targets: vec![],
                char_limit: Some(40000),
                checked_at,
            })
        }
        _ => Err(SocialAdapterError::new(
            "unsupported_platform",
            "Platform is not supported by PR-2a adapter.",
        )),
    }
}

pub fn status_pr2a(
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
        let (url, extra_header) = match platform {
            "linkedin" => ("https://api.linkedin.com/v2/userinfo", None),
            "pinterest" => {
                let is_sandbox = meta.audit_tier.as_deref() == Some("sandbox");
                if is_sandbox {
                    ("https://api-sandbox.pinterest.com/v5/user_account", None)
                } else {
                    ("https://api.pinterest.com/v5/user_account", None)
                }
            }
            "dribbble" => ("https://api.dribbble.com/v2/user", None),
            "twitch" => (
                "https://api.twitch.tv/helix/users",
                meta.client_id
                    .as_ref()
                    .map(|cid| ("Client-Id".to_string(), cid.clone())),
            ),
            "reddit" => ("https://oauth.reddit.com/api/v1/me", None),
            _ => {
                return Err(SocialAdapterError::new(
                    "unsupported_platform",
                    "Platform is not supported by PR-2a adapter.",
                ));
            }
        };
        let mut headers = vec![(
            "Authorization".to_string(),
            format!("Bearer {}", access.expose()),
        )];
        if let Some(h) = extra_header {
            headers.push(h);
        }
        let resp = http
            .execute(&SocialHttpRequest {
                method: "GET".to_string(),
                url: url.into(),
                headers,
                body: None,
                form_encoded: false, max_response_bytes: None,
            })
            .map_err(|e| SocialAdapterError::new("network", e.message))?;
        if resp.status == 401 || resp.status == 403 {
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

pub fn disconnect_pr2a(platform: &str, root: &Path, keyring: &dyn KeyringStore) {
    delete_secret(keyring, platform, "access");
    delete_secret(keyring, platform, "refresh");
    delete_secret(keyring, platform, "client_secret");
    delete_meta(root, platform);
}

fn push_check(checks: &mut Vec<PreflightCheckItem>, id: &str, ok: bool, level: &str, message: impl AsRef<str>) {
    checks.push(PreflightCheckItem {
        id: id.into(),
        ok,
        level: level.into(),
        message: message.as_ref().to_string(),
        detail: None,
    });
}

pub fn preflight_pr2a(
    platform: &str,
    req: &SocialPublishRequest,
    meta: Option<&SocialAccountMeta>,
) -> SocialPreflightOutcome {
    let desc = platform_descriptor(platform);
    let max_len = desc.as_ref().map(|d| d.capabilities.max_length).unwrap_or(1000);
    let measured = req.text.chars().count();
    let bytes = req.text.len();
    let mut checks = Vec::new();

    match platform {
        "linkedin" => {
            let len_ok = measured <= 3000;
            push_check(
                &mut checks,
                "linkedin_commentary_3000",
                len_ok,
                if len_ok { "pass" } else { "block" },
                if len_ok {
                    format!("Commentary length {measured}/3000 chars.")
                } else {
                    format!("LinkedIn commentary exceeds 3,000 chars ({measured}/3000).")
                },
            );
            let fold_ok = measured <= 210 || !req.text.trim().is_empty();
            if measured > 210 {
                push_check(
                    &mut checks,
                    "linkedin_fold_210",
                    true,
                    "warn",
                    "Only the first ~210 chars appear before \"...see more\" — front-load your hook.",
                );
            } else {
                push_check(&mut checks, "linkedin_fold_210", fold_ok, "pass", "Fits before the fold.");
            }
            if let Some(target) = req.target_id.as_deref() {
                if target.starts_with("urn:li:organization:") {
                    push_check(
                        &mut checks,
                        "linkedin_org_scope",
                        true,
                        "warn",
                        "Company Page posting requires approved w_organization_social scope.",
                    );
                }
            }
        }
        "pinterest" => {
            let has_image = req
                .media_base64
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty())
                || req
                    .media_url
                    .as_deref()
                    .is_some_and(|s| is_valid_https_url(s));
            push_check(
                &mut checks,
                "pinterest_image_required",
                has_image,
                if has_image { "pass" } else { "block" },
                if has_image {
                    "Pin image attached."
                } else {
                    "Pinterest requires an image (local image or public HTTPS image URL)."
                        .into()
                },
            );
            let has_board = req
                .target_id
                .as_deref()
                .or_else(|| meta.and_then(|m| m.default_target_id.as_deref()))
                .is_some_and(|s| !s.trim().is_empty());
            push_check(
                &mut checks,
                "pinterest_board_required",
                has_board,
                if has_board { "pass" } else { "block" },
                if has_board {
                    "Target board selected."
                } else {
                    "Select a Pinterest board before publishing."
                },
            );
            let title_len = req.title.as_deref().unwrap_or("").chars().count();
            push_check(
                &mut checks,
                "pinterest_title_100",
                title_len <= 100,
                if title_len <= 100 { "pass" } else { "block" },
                format!("Pin title length {title_len}/100 chars."),
            );
            push_check(
                &mut checks,
                "pinterest_desc_800",
                measured <= 800,
                if measured <= 800 { "pass" } else { "block" },
                format!("Pin description length {measured}/800 chars."),
            );
            let alt_len = req.alt_text.as_deref().unwrap_or("").chars().count();
            push_check(
                &mut checks,
                "pinterest_alt_500",
                alt_len <= 500,
                if alt_len <= 500 { "pass" } else { "block" },
                format!("Alt text length {alt_len}/500 chars."),
            );
            if meta.and_then(|m| m.audit_tier.as_deref()) == Some("sandbox") || req.use_sandbox {
                push_check(
                    &mut checks,
                    "pinterest_sandbox_warn",
                    true,
                    "warn",
                    "Trial sandbox token active: Pins are visible only in the developer sandbox.",
                );
            }
        }
        "dribbble" => {
            let has_image = req
                .media_base64
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty())
                || req
                    .media_url
                    .as_deref()
                    .is_some_and(|s| !s.trim().is_empty());
            push_check(
                &mut checks,
                "dribbble_image_required",
                has_image,
                if has_image { "pass" } else { "block" },
                if has_image {
                    "Shot image attached."
                } else {
                    "Dribbble requires an image file (GIF/JPG/PNG, 400x300 or 800x600, <= 8 MB)."
                        .into()
                },
            );
            let dims_ok = matches!(
                (req.media_width, req.media_height),
                (Some(400), Some(300)) | (Some(800), Some(600))
            );
            push_check(
                &mut checks,
                "dribbble_dimensions_4_3",
                dims_ok,
                if dims_ok { "pass" } else { "block" },
                if dims_ok {
                    "Image dimensions match Dribbble 4:3 spec."
                } else {
                    "Dribbble strictly requires exactly 400x300 or 800x600 px (no auto-resize)."
                        .into()
                },
            );
            let size_ok = req
                .media_bytes
                .is_some_and(|b| b > 0 && b <= DRIBBBLE_MAX_IMAGE_BYTES);
            push_check(
                &mut checks,
                "dribbble_max_8mb",
                size_ok,
                if size_ok { "pass" } else { "block" },
                if size_ok {
                    "Image size within 8 MB limit."
                } else {
                    "Dribbble shot image must be <= 8 MB."
                },
            );
            if let Some(ref mime) = req.media_mime {
                let mime_ok = DRIBBBLE_ALLOWED_MIMES.contains(&mime.to_ascii_lowercase().as_str());
                push_check(
                    &mut checks,
                    "dribbble_mime",
                    mime_ok,
                    if mime_ok { "pass" } else { "block" },
                    if mime_ok {
                        "Image format supported (GIF/JPG/PNG)."
                    } else {
                        "Dribbble only accepts GIF, JPG, or PNG images."
                    },
                );
            }
            let title = req.title.as_deref().unwrap_or("").trim();
            let title_ok = !title.is_empty() && title.chars().count() <= 64;
            push_check(
                &mut checks,
                "dribbble_title_64",
                title_ok,
                if title_ok { "pass" } else { "block" },
                if title_ok {
                    format!("Shot title length {}/64 chars.", title.chars().count())
                } else {
                    "Dribbble requires a title (1-64 chars).".to_string()
                },
            );
            let tags_ok = req.tags.len() <= 12;
            push_check(
                &mut checks,
                "dribbble_tags_12",
                tags_ok,
                if tags_ok { "pass" } else { "block" },
                format!("Tags count {}/12.", req.tags.len()),
            );
        }
        "twitch" => {
            let is_video_upload = req
                .media_mime
                .as_deref()
                .is_some_and(|m| m.to_ascii_lowercase().starts_with("video/"));
            if is_video_upload {
                push_check(
                    &mut checks,
                    "twitch_no_vod_upload",
                    false,
                    "block",
                    "Twitch Helix has no VOD/video upload API. Upload videos via Twitch Creator Dashboard.",
                );
            } else {
                push_check(
                    &mut checks,
                    "twitch_no_vod_upload",
                    true,
                    "pass",
                    "Chat Announcement / Clip mode (no video upload).",
                );
            }
            let is_clip = req.publish_mode == "clip";
            if !is_clip {
                let len_ok = measured > 0 && measured <= 500;
                push_check(
                    &mut checks,
                    "twitch_announcement_500",
                    len_ok,
                    if len_ok { "pass" } else { "block" },
                    if len_ok {
                        format!("Announcement length {measured}/500 chars.")
                    } else {
                        format!("Twitch chat announcements must be 1-500 chars (got {measured}).")
                    },
                );
            }
            let has_channel = meta
                .and_then(|m| m.channel_id.as_deref().or(m.default_target_id.as_deref()))
                .is_some();
            push_check(
                &mut checks,
                "twitch_broadcaster_verified",
                has_channel,
                if has_channel { "pass" } else { "block" },
                if has_channel {
                    "Broadcaster channel ID verified."
                } else {
                    "Reconnect Twitch to verify your broadcaster channel ID."
                },
            );
        }
        "reddit" => {
            let title = req.title.as_deref().unwrap_or("").trim();
            let title_ok = !title.is_empty();
            push_check(
                &mut checks,
                "reddit_title_required",
                title_ok,
                if title_ok { "pass" } else { "block" },
                if title_ok {
                    "Post title provided."
                } else {
                    "Reddit requires a post title."
                },
            );
            let sub_ok = req
                .target_id
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty());
            push_check(
                &mut checks,
                "reddit_subreddit_required",
                sub_ok,
                if sub_ok { "pass" } else { "block" },
                if sub_ok {
                    "Target subreddit set."
                } else {
                    "Specify a target subreddit name (without r/)."
                },
            );
            push_check(
                &mut checks,
                "reddit_legacy_api_notice",
                true,
                "warn",
                "New public Reddit Data API access closed 2026-10-31. Only legacy approved Client IDs can submit via API.",
            );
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

pub fn publish_pr2a(
    platform: &str,
    req: &SocialPublishRequest,
    root: &Path,
    keyring: &dyn KeyringStore,
    http: &mut dyn SocialHttpTransport,
) -> Result<SocialPublishOutcome, SocialAdapterError> {
    let meta = load_meta(root, platform)?.ok_or_else(|| {
        SocialAdapterError::new("not_connected", "Account is not connected.")
    })?;
    let token = load_secret(keyring, platform, "access")?
        .ok_or_else(|| SocialAdapterError::new("auth_expired", "Saved session missing."))?;

    let preflight = preflight_pr2a(platform, req, Some(&meta));
    if !preflight.ok {
        let msg = preflight
            .checks
            .iter()
            .find(|c| !c.ok && c.level == "block")
            .map(|c| c.message.clone())
            .unwrap_or_else(|| "Preflight checks failed.".to_string());
        return Err(SocialAdapterError::new("preflight_blocked", msg));
    }

    match platform {
        "linkedin" => {
            let author = req
                .target_id
                .clone()
                .or_else(|| meta.default_target_id.clone())
                .unwrap_or_else(|| meta.account_id.clone());
            let body = json!({
                "author": author,
                "commentary": req.text,
                "visibility": "PUBLIC",
                "distribution": {
                    "feedDistribution": "MAIN_FEED",
                    "targetEntities": [],
                    "thirdPartyDistributionChannels": []
                },
                "lifecycleState": "PUBLISHED",
                "isReshareDisabledByAuthor": false
            });
            let resp = http
                .execute(&SocialHttpRequest {
                    method: "POST".to_string(),
                    url: "https://api.linkedin.com/rest/posts".to_string(),
                    headers: vec![
                        ("Authorization".to_string(), format!("Bearer {}", token.expose())),
                        ("Linkedin-Version".to_string(), LINKEDIN_API_VERSION.into()),
                        ("X-Restli-Protocol-Version".to_string(), "2.0.0".to_string()),
                    ],
                    body: Some(body.to_string()),
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|_| {
                    SocialAdapterError::unknown(
                        "LinkedIn publish outcome is unknown. Check your profile before retrying.",
                    )
                })?;
            if !(200..300).contains(&resp.status) {
                return Err(map_http_status(resp.status, "LinkedIn"));
            }
            let data = resp.json().unwrap_or(Value::Null);
            let id = data
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("linkedin_post")
                .to_string();
            Ok(SocialPublishOutcome {
                external_id: id,
                url: Some("https://www.linkedin.com/feed/".to_string()),
                handle: Some(meta.handle),
                publish_mode: "publish".to_string(),
            })
        }
        "pinterest" => {
            let board_id = req
                .target_id
                .clone()
                .or_else(|| meta.default_target_id.clone())
                .ok_or_else(|| SocialAdapterError::new("invalid_params", "board_id is required."))?;
            let is_sandbox = meta.audit_tier.as_deref() == Some("sandbox") || req.use_sandbox;
            let url = if is_sandbox {
                "https://api-sandbox.pinterest.com/v5/pins"
            } else {
                "https://api.pinterest.com/v5/pins"
            };
            let media_source = if let Some(ref b64) = req.media_base64 {
                json!({
                    "source_type": "image_base64",
                    "content_type": req.media_mime.as_deref().unwrap_or("image/png"),
                    "data": b64,
                })
            } else {
                json!({
                    "source_type": "image_url",
                    "url": req.media_url.as_deref().unwrap_or(""),
                })
            };
            let mut body = json!({
                "board_id": board_id,
                "description": req.text,
                "media_source": media_source,
            });
            if let Some(ref title) = req.title {
                if !title.trim().is_empty() {
                    body["title"] = Value::String(title.trim().to_string());
                }
            }
            if let Some(ref alt) = req.alt_text {
                if !alt.trim().is_empty() {
                    body["alt_text"] = Value::String(alt.trim().to_string());
                }
            }
            if let Some(ref link) = req.destination_url {
                if !link.trim().is_empty() {
                    body["link"] = Value::String(link.trim().to_string());
                }
            }
            if req.ai_disclosure_selected {
                body["ai_disclosures"] = json!({ "values": ["AI_MODIFIED"] });
            }
            let resp = http
                .execute(&SocialHttpRequest {
                    method: "POST".to_string(),
                    url: url.into(),
                    headers: vec![("Authorization".to_string(), format!("Bearer {}", token.expose()))],
                    body: Some(body.to_string()),
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|_| {
                    SocialAdapterError::unknown(
                        "Pinterest publish outcome is unknown. Check your board before retrying.",
                    )
                })?;
            if !(200..300).contains(&resp.status) {
                return Err(map_http_status(resp.status, "Pinterest"));
            }
            let data = resp.json().unwrap_or(Value::Null);
            let id = data
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("pin")
                .to_string();
            let pin_url = if is_sandbox {
                None
            } else {
                Some(format!("https://www.pinterest.com/pin/{id}/"))
            };
            Ok(SocialPublishOutcome {
                external_id: id,
                url: pin_url,
                handle: Some(meta.handle),
                publish_mode: if is_sandbox { "sandbox".to_string() } else { "publish".to_string() },
            })
        }
        "dribbble" => {
            let mut body = json!({
                "title": req.title.as_deref().unwrap_or("").trim(),
                "description": req.text,
            });
            if !req.tags.is_empty() {
                body["tags"] = json!(req.tags);
            }
            if let Some(ref b64) = req.media_base64 {
                body["image_base64"] = Value::String(b64.clone());
            } else if let Some(ref url) = req.media_url {
                body["image_url"] = Value::String(url.clone());
            }
            let resp = http
                .execute(&SocialHttpRequest {
                    method: "POST".to_string(),
                    url: "https://api.dribbble.com/v2/shots".to_string(),
                    headers: vec![("Authorization".to_string(), format!("Bearer {}", token.expose()))],
                    body: Some(body.to_string()),
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|_| {
                    SocialAdapterError::unknown(
                        "Dribbble shot upload outcome is unknown. Check your profile before retrying.",
                    )
                })?;
            if !(200..300).contains(&resp.status) {
                return Err(map_http_status(resp.status, "Dribbble"));
            }
            let data = resp.json().unwrap_or(Value::Null);
            let id = data
                .get("id")
                .map(|v| v.to_string())
                .unwrap_or_else(|| "shot_pending".to_string());
            let shot_url = data
                .get("html_url")
                .and_then(Value::as_str)
                .map(str::to_string);
            Ok(SocialPublishOutcome {
                external_id: id,
                url: shot_url,
                handle: Some(meta.handle),
                publish_mode: "publish".to_string(),
            })
        }
        "twitch" => {
            let client_id = meta.client_id.clone().ok_or_else(|| {
                SocialAdapterError::new("auth_expired", "Twitch Client ID missing. Reconnect.")
            })?;
            let broadcaster_id = req
                .target_id
                .clone()
                .or_else(|| meta.channel_id.clone())
                .unwrap_or_else(|| meta.account_id.clone());
            if req.publish_mode == "clip" {
                let resp = http
                    .execute(&SocialHttpRequest {
                        method: "POST".to_string(),
                        url: format!(
                            "https://api.twitch.tv/helix/clips?broadcaster_id={}",
                            percent_encode(&broadcaster_id)
                        ),
                        headers: vec![
                            ("Authorization".to_string(), format!("Bearer {}", token.expose())),
                            ("Client-Id".to_string(), client_id),
                        ],
                        body: None,
                        form_encoded: false, max_response_bytes: None,
                    })
                    .map_err(|_| {
                        SocialAdapterError::unknown(
                            "Twitch clip request outcome is unknown. Check your Clips dashboard.",
                        )
                    })?;
                if !(200..300).contains(&resp.status) {
                    return Err(map_http_status(resp.status, "Twitch"));
                }
                let data = resp.json().unwrap_or(Value::Null);
                let clip = data
                    .get("data")
                    .and_then(Value::as_array)
                    .and_then(|a| a.first());
                let id = clip
                    .and_then(|c| c.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or("clip")
                    .to_string();
                let url = clip
                    .and_then(|c| c.get("edit_url"))
                    .and_then(Value::as_str)
                    .map(str::to_string);
                return Ok(SocialPublishOutcome {
                    external_id: id,
                    url,
                    handle: Some(meta.handle),
                    publish_mode: "clip".to_string(),
                });
            }

            let color = req
                .announcement_color
                .as_deref()
                .filter(|c| TWITCH_COLORS.contains(c))
                .unwrap_or("primary");
            let body = json!({
                "message": req.text,
                "color": color,
            });
            let url = format!(
                "https://api.twitch.tv/helix/chat/announcements?broadcaster_id={}&moderator_id={}",
                percent_encode(&broadcaster_id),
                percent_encode(&meta.account_id)
            );
            let resp = http
                .execute(&SocialHttpRequest {
                    method: "POST".to_string(),
                    url,
                    headers: vec![
                        ("Authorization".to_string(), format!("Bearer {}", token.expose())),
                        ("Client-Id".to_string(), client_id),
                    ],
                    body: Some(body.to_string()),
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|_| {
                    SocialAdapterError::unknown(
                        "Twitch announcement outcome is unknown. Check your chat before retrying.",
                    )
                })?;
            if !(200..300).contains(&resp.status) {
                return Err(map_http_status(resp.status, "Twitch"));
            }
            Ok(SocialPublishOutcome {
                external_id: format!("twitch_announce_{broadcaster_id}"),
                url: Some(format!("https://www.twitch.tv/{}", meta.handle)),
                handle: Some(meta.handle),
                publish_mode: "publish".to_string(),
            })
        }
        "reddit" => {
            let sr = req
                .target_id
                .as_deref()
                .unwrap_or("")
                .trim()
                .trim_start_matches("r/");
            let title = req.title.as_deref().unwrap_or("").trim();
            let (kind, extra) = if let Some(ref link) = req.destination_url {
                if !link.trim().is_empty() {
                    ("link", format!("&url={}", percent_encode(link.trim())))
                } else {
                    ("self", format!("&text={}", percent_encode(&req.text)))
                }
            } else {
                ("self", format!("&text={}", percent_encode(&req.text)))
            };
            let form = format!(
                "api_type=json&sr={}&title={}&kind={}{extra}",
                percent_encode(sr),
                percent_encode(title),
                kind,
            );
            let resp = http
                .execute(&SocialHttpRequest {
                    method: "POST".to_string(),
                    url: "https://oauth.reddit.com/api/submit".to_string(),
                    headers: vec![("Authorization".to_string(), format!("Bearer {}", token.expose()))],
                    body: Some(form),
                    form_encoded: true, max_response_bytes: None,
                })
                .map_err(|_| {
                    SocialAdapterError::unknown(
                        "Reddit submit outcome is unknown. Check the subreddit before retrying.",
                    )
                })?;
            if !(200..300).contains(&resp.status) {
                return Err(map_http_status(resp.status, "Reddit"));
            }
            let data = resp.json().unwrap_or(Value::Null);
            let errors = data.pointer("/json/errors").and_then(Value::as_array);
            if errors.is_some_and(|e| !e.is_empty()) {
                return Err(SocialAdapterError::new(
                    "publish_failed",
                    "Reddit rejected the submission. Check subreddit rules and flair requirements.",
                ));
            }
            let id = data
                .pointer("/json/data/id")
                .and_then(Value::as_str)
                .unwrap_or("reddit_post")
                .to_string();
            let url = data
                .pointer("/json/data/url")
                .and_then(Value::as_str)
                .map(str::to_string);
            Ok(SocialPublishOutcome {
                external_id: id,
                url,
                handle: Some(meta.handle),
                publish_mode: "publish".to_string(),
            })
        }
        _ => Err(SocialAdapterError::new(
            "unsupported_platform",
            "Platform is not supported by PR-2a adapter.",
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keyring::{KeyringError, SecretString};
    use crate::platform_registry::AiMediaKind;
    use crate::social::http::{SocialHttpError, SocialHttpErrorKind, SocialHttpResponse};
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

    struct QueueHttp {
        responses: VecDeque<Result<SocialHttpResponse, SocialHttpError>>,
        recorded: Vec<SocialHttpRequest>,
    }

    impl QueueHttp {
        fn new(responses: Vec<Result<SocialHttpResponse, SocialHttpError>>) -> Self {
            Self {
                responses: responses.into(),
                recorded: Vec::new(),
            }
        }
    }

    impl SocialHttpTransport for QueueHttp {
        fn execute(&mut self, req: &SocialHttpRequest) -> Result<SocialHttpResponse, SocialHttpError> {
            self.recorded.push(req.clone());
            self.responses.pop_front().unwrap_or_else(|| {
                Err(SocialHttpError {
                    kind: SocialHttpErrorKind::Network,
                    message: "No mock response queued.",
                })
            })
        }
    }

    fn temp_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("crevv_pr2a_{name}_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn linkedin_connect_preflight_publish_and_rate_limit() {
        let root = temp_dir("linkedin");
        let kr = InMemoryKeyring::new();
        let mut http = QueueHttp::new(vec![
            Ok(SocialHttpResponse {
                status: 200,
                body: r#"{"sub":"abc123","name":"Alex Rivera"}"#.into(),
            }),
            Ok(SocialHttpResponse {
                status: 201,
                body: r#"{"id":"urn:li:share:999"}"#.into(),
            }),
            Ok(SocialHttpResponse {
                status: 429,
                body: r#"{"message":"too many requests"}"#.into(),
            }),
        ]);

        let status = connect_pr2a(
            "linkedin",
            &json!({ "access_token": "tok_li_secret" }),
            &root,
            &kr,
            &mut http,
            1000,
        )
        .unwrap();
        assert_eq!(status.status, "connected");
        assert_eq!(status.handle.as_deref(), Some("Alex Rivera"));

        let req = SocialPublishRequest {
            text: "A sharp engineering lesson learned this week.".to_string(),
            ..Default::default()
        };
        let out = publish_pr2a("linkedin", &req, &root, &kr, &mut http).unwrap();
        assert_eq!(out.external_id, "urn:li:share:999");

        let post_req = &http.recorded[1];
        assert!(post_req
            .headers
            .iter()
            .any(|(k, v)| k == "Linkedin-Version" && v == LINKEDIN_API_VERSION));
        assert!(post_req
            .headers
            .iter()
            .any(|(k, v)| k == "X-Restli-Protocol-Version" && v == "2.0.0"));

        let err = publish_pr2a("linkedin", &req, &root, &kr, &mut http).unwrap_err();
        assert_eq!(err.kind, "rate_limited");
        assert!(!err.message.contains("tok_li_secret"));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn pinterest_supports_sandbox_ai_label_and_image_required() {
        let root = temp_dir("pinterest");
        let kr = InMemoryKeyring::new();
        let mut http = QueueHttp::new(vec![
            Ok(SocialHttpResponse {
                status: 200,
                body: r#"{"id":"u1","username":"studio"}"#.into(),
            }),
            Ok(SocialHttpResponse {
                status: 200,
                body: r#"{"items":[{"id":"b1","name":"UI Ideas"}]}"#.into(),
            }),
            Ok(SocialHttpResponse {
                status: 201,
                body: r#"{"id":"pin_42"}"#.into(),
            }),
        ]);
        connect_pr2a(
            "pinterest",
            &json!({ "access_token": "pina_secret", "use_sandbox": true }),
            &root,
            &kr,
            &mut http,
            1000,
        )
        .unwrap();

        // Missing image blocks preflight.
        let blocked = preflight_pr2a("pinterest", &SocialPublishRequest::default(), None);
        assert!(!blocked.ok);

        let req = SocialPublishRequest {
            text: "Clean vertical infographic".to_string(),
            title: Some("Minimalist Setup".to_string()),
            media_base64: Some("iVBORw0KGgo=".to_string()),
            media_mime: Some("image/png".to_string()),
            ai_media_kind: AiMediaKind::RealisticImage,
            ai_disclosure_selected: true,
            ..Default::default()
        };
        let out = publish_pr2a("pinterest", &req, &root, &kr, &mut http).unwrap();
        assert_eq!(out.external_id, "pin_42");
        assert_eq!(out.publish_mode, "sandbox");
        let body: Value = serde_json::from_str(http.recorded[2].body.as_deref().unwrap()).unwrap();
        assert_eq!(body.pointer("/ai_disclosures/values/0").and_then(Value::as_str), Some("AI_MODIFIED"));
        assert!(http.recorded[2].url.contains("api-sandbox.pinterest.com"));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn dribbble_enforces_exact_dimensions_and_size() {
        let bad_dims = preflight_pr2a(
            "dribbble",
            &SocialPublishRequest {
                title: Some("Card UI".to_string()),
                media_base64: Some("abc".to_string()),
                media_width: Some(1280),
                media_height: Some(720),
                media_bytes: Some(1024),
                media_mime: Some("image/png".to_string()),
                ..Default::default()
            },
            None,
        );
        assert!(!bad_dims.ok);

        let ok = preflight_pr2a(
            "dribbble",
            &SocialPublishRequest {
                title: Some("Card UI".to_string()),
                media_base64: Some("abc".to_string()),
                media_width: Some(800),
                media_height: Some(600),
                media_bytes: Some(500_000),
                media_mime: Some("image/png".to_string()),
                tags: vec!["ui".to_string(), "darkmode".to_string()],
                ..Default::default()
            },
            None,
        );
        assert!(ok.ok);

        let too_big = preflight_pr2a(
            "dribbble",
            &SocialPublishRequest {
                title: Some("Huge GIF".to_string()),
                media_base64: Some("abc".to_string()),
                media_width: Some(800),
                media_height: Some(600),
                media_bytes: Some(DRIBBBLE_MAX_IMAGE_BYTES + 1),
                media_mime: Some("image/gif".to_string()),
                ..Default::default()
            },
            None,
        );
        assert!(!too_big.ok);
    }

    #[test]
    fn twitch_blocks_video_upload_and_posts_announcement() {
        let root = temp_dir("twitch");
        let kr = InMemoryKeyring::new();
        let mut http = QueueHttp::new(vec![
            Ok(SocialHttpResponse {
                status: 200,
                body: r#"{"data":[{"id":"12345","login":"streamer"}]}"#.into(),
            }),
            Ok(SocialHttpResponse {
                status: 204,
                body: String::new(),
            }),
        ]);
        connect_pr2a(
            "twitch",
            &json!({ "access_token": "tw_tok", "client_id": "tw_cid" }),
            &root,
            &kr,
            &mut http,
            1000,
        )
        .unwrap();

        let video_req = SocialPublishRequest {
            text: "VOD".to_string(),
            media_mime: Some("video/mp4".to_string()),
            ..Default::default()
        };
        let err = publish_pr2a("twitch", &video_req, &root, &kr, &mut http).unwrap_err();
        assert_eq!(err.kind, "preflight_blocked");
        assert!(err.message.contains("no VOD/video upload API"));

        let announce_req = SocialPublishRequest {
            text: "Live now with Q&A!".to_string(),
            announcement_color: Some("purple".to_string()),
            ..Default::default()
        };
        let out = publish_pr2a("twitch", &announce_req, &root, &kr, &mut http).unwrap();
        assert_eq!(out.external_id, "twitch_announce_12345");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn reddit_legacy_publish_and_unknown_outcome_recovery() {
        let root = temp_dir("reddit");
        let kr = InMemoryKeyring::new();
        let mut http = QueueHttp::new(vec![
            Ok(SocialHttpResponse {
                status: 200,
                body: r#"{"id":"r1","name":"maker"}"#.into(),
            }),
            Ok(SocialHttpResponse {
                status: 200,
                body: r#"{"json":{"errors":[],"data":{"id":"abc","url":"https://www.reddit.com/r/rust/comments/abc"}}}"#.into(),
            }),
            Err(SocialHttpError {
                kind: SocialHttpErrorKind::Timeout,
                message: "Request timed out.",
            }),
        ]);
        connect_pr2a(
            "reddit",
            &json!({ "access_token": "rd_secret" }),
            &root,
            &kr,
            &mut http,
            1000,
        )
        .unwrap();

        let req = SocialPublishRequest {
            title: Some("Show r/rust: local-first tool".to_string()),
            text: "Detailed breakdown...".to_string(),
            target_id: Some("r/rust".to_string()),
            ..Default::default()
        };
        let out = publish_pr2a("reddit", &req, &root, &kr, &mut http).unwrap();
        assert_eq!(out.external_id, "abc");

        let err = publish_pr2a("reddit", &req, &root, &kr, &mut http).unwrap_err();
        assert_eq!(err.kind, "unknown_outcome");
        assert!(err.uncertain_outcome);
        assert!(!err.message.contains("rd_secret"));

        let _ = std::fs::remove_dir_all(&root);
    }
}
