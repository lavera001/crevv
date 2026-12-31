//! Batch-4 PR-4a platform adapters (3 platforms):
//! - VK (`vk`): VK API v5.199 with `user_token` (`vk1.a.*`) and `community_token`
//!   modes, strict HTTP 200 JSON error parsing, `vk2.a.*` rejection, positive
//!   `group_id` validation, raw-byte media upload, `wall.post`, and `wall.getById`
//!   metrics.
//! - WhatsApp Business (`whatsapp_business`): Official Meta Cloud API v22.0 with
//!   System User / 24h temporary token modes, approved template caching into
//!   `meta.targets`, strict E.164 validation, <=50 recipient cap, raw-byte media
//!   upload, template send, and 24h session text/media send.
//! - Substack (`substack`): Zero-cookie Assisted Export workflow reusing
//!   `markdown_to_safe_html`, strict single-label publication subdomain
//!   validation, companion Note teaser generation, local export artifact writer,
//!   and optional read-only RSS feed probe.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::adapter_config::rfc3339_now;
use crate::external_url::{is_valid_substack_subdomain, SUBSTACK_NOTES_URL};
use crate::html_sanitize::markdown_to_safe_html;
use crate::keyring::KeyringStore;
use crate::platform_registry::evaluate_ai_disclosure_hint;
use crate::social::http::{SocialHttpBytesRequest, SocialHttpRequest, SocialHttpTransport};
use crate::social::{
    delete_meta, delete_secret, load_meta, load_secret, save_meta, save_secret_bounded,
    PermissionProbeResult, PreflightCheckItem, SocialAccountMeta, SocialAdapterError,
    SocialPreflightOutcome, SocialPublishOutcome, SocialPublishRequest, SocialStatusInfo,
    SocialTarget,
};
use crate::x_crypto::base64_decode;

pub const VK_API_BASE: &str = "https://api.vk.ru/method";
pub const VK_API_VERSION: &str = "5.199";
pub const VK_MAX_CHARS: usize = 15_895;
pub const VK_MAX_MEDIA_ITEMS: usize = 10;

pub const WHATSAPP_GRAPH_BASE: &str = "https://graph.facebook.com/v22.0";
pub const WHATSAPP_MAX_TEMPLATE_BODY_CHARS: usize = 1_024;
pub const WHATSAPP_MAX_SESSION_TEXT_CHARS: usize = 4_096;
pub const WHATSAPP_MAX_RECIPIENTS: usize = 50;
pub const WHATSAPP_MAX_IMAGE_BYTES: usize = 5 * 1024 * 1024;
pub const WHATSAPP_MAX_VIDEO_AUDIO_BYTES: usize = 16 * 1024 * 1024;
pub const WHATSAPP_MAX_DOCUMENT_BYTES: usize = 100 * 1024 * 1024;

pub const SUBSTACK_MAX_BODY_CHARS: usize = 100_000;
pub const SUBSTACK_SUBJECT_RECOMMENDED_CHARS: usize = 60;
pub const SUBSTACK_SUBTITLE_RECOMMENDED_CHARS: usize = 110;
pub const SUBSTACK_NOTE_SOFT_LIMIT_CHARS: usize = 1_000;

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

fn form_encode(pairs: &[(&str, &str)]) -> String {
    let mut out = String::new();
    for (idx, (k, v)) in pairs.iter().enumerate() {
        if idx > 0 {
            out.push('&');
        }
        out.push_str(&url_encode(k));
        out.push('=');
        out.push_str(&url_encode(v));
    }
    out
}

fn url_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            b' ' => out.push('+'),
            _ => {
                out.push('%');
                out.push_str(&format!("{b:02X}"));
            }
        }
    }
    out
}

fn resolve_raw_media_bytes(req: &SocialPublishRequest) -> Result<Option<Vec<u8>>, SocialAdapterError> {
    if let Some(ref raw) = req.media_raw_bytes {
        if raw.is_empty() {
            return Err(SocialAdapterError::new("invalid_params", "Media payload is empty."));
        }
        return Ok(Some(raw.clone()));
    }
    if let Some(ref b64) = req.media_base64 {
        let trimmed = b64.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }
        let payload = if let Some(rest) = trimmed.strip_prefix("data:") {
            rest.split_once(";base64,")
                .map(|(_, data)| data)
                .unwrap_or(trimmed)
        } else {
            trimmed
        };
        let compact: String = payload.chars().filter(|c| !c.is_whitespace()).collect();
        let decoded = base64_decode(&compact).ok_or_else(|| {
            SocialAdapterError::new("invalid_params", "Media payload is not valid base64.")
        })?;
        if decoded.is_empty() {
            return Err(SocialAdapterError::new("invalid_params", "Media payload is empty."));
        }
        return Ok(Some(decoded));
    }
    Ok(None)
}

fn has_media_attachment(req: &SocialPublishRequest) -> bool {
    req.media_raw_bytes.as_ref().is_some_and(|b| !b.is_empty())
        || req.media_base64.as_deref().is_some_and(|s| !s.trim().is_empty())
        || req.media_artifact_id.as_deref().is_some_and(|s| !s.trim().is_empty())
        || req.media_url.as_deref().is_some_and(|s| !s.trim().is_empty())
        || !req.media_urls.is_empty()
}

fn build_multipart_body(
    boundary: &str,
    text_fields: &[(&str, &str)],
    file_field: &str,
    filename: &str,
    content_type: &str,
    file_bytes: &[u8],
) -> Vec<u8> {
    let mut body = Vec::with_capacity(file_bytes.len() + 512);
    for (k, v) in text_fields {
        body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
        body.extend_from_slice(
            format!("Content-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n").as_bytes(),
        );
    }
    let safe_filename = filename.replace(['"', '\r', '\n'], "_");
    body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
    body.extend_from_slice(
        format!(
            "Content-Disposition: form-data; name=\"{file_field}\"; filename=\"{safe_filename}\"\r\nContent-Type: {content_type}\r\n\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(file_bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    body
}

// ---------------------------------------------------------------------------
// VK Helpers
// ---------------------------------------------------------------------------

/// Validate a VK token prefix. Rejects VK ID OAuth 2.1 tokens (`vk2.a.*`).
pub fn validate_vk_token(token: &str) -> Result<(), SocialAdapterError> {
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return Err(SocialAdapterError::new("invalid_params", "VK access token is required."));
    }
    if trimmed.starts_with("vk2.a.") {
        return Err(SocialAdapterError::new(
            "invalid_token",
            "VK rejected this token on wall.post (error 1051). VK ID vk2.a.* tokens cannot call wall.post; use a VK API User Token (vk1.a.*) or Community Token.",
        ));
    }
    Ok(())
}

/// Strictly validate a VK community `group_id` as positive ASCII digits only.
/// Rejects negative signs, whitespace, non-digits, and zero to prevent
/// double-negation bugs (`--123456`) when constructing `owner_id = -<group_id>`.
pub fn validate_vk_group_id(raw: &str) -> Result<String, SocialAdapterError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(SocialAdapterError::new(
            "invalid_params",
            "VK Community Group ID must be positive ASCII digits.",
        ));
    }
    if !trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return Err(SocialAdapterError::new(
            "invalid_params",
            "VK Community Group ID must contain positive ASCII digits only (do not include a leading minus sign).",
        ));
    }
    if trimmed.bytes().all(|b| b == b'0') {
        return Err(SocialAdapterError::new(
            "invalid_params",
            "VK Community Group ID must be greater than zero.",
        ));
    }
    Ok(trimmed.trim_start_matches('0').to_string())
}

/// Parse a VK API JSON response, strictly checking for HTTP 200 `{"error": {...}}` payloads.
pub fn parse_vk_response(status: u16, body: &str) -> Result<Value, SocialAdapterError> {
    if !(200..300).contains(&status) {
        return Err(SocialAdapterError::new(
            "http_error",
            format!("VK API returned HTTP {status}."),
        ));
    }
    let val: Value = serde_json::from_str(body).map_err(|_| {
        SocialAdapterError::new("invalid_response", "VK API returned invalid JSON.")
    })?;
    if let Some(err) = val.get("error") {
        let code = err.get("error_code").and_then(Value::as_i64).unwrap_or(-1);
        let msg = err
            .get("error_msg")
            .and_then(Value::as_str)
            .unwrap_or("Unknown VK API error.");
        let friendly = match code {
            1051 => "VK rejected this token on wall.post (error 1051). VK ID vk2.a.* tokens cannot call wall.post; use a VK API User Token (vk1.a.*) or Community Token.".to_string(),
            27 => "VK Community Tokens cannot upload wall photos/videos (error 27). Switch to User Token mode or publish text/link only.".to_string(),
            5 => "VK token is invalid or expired (error 5).".to_string(),
            _ => format!("VK API error {code}: {msg}"),
        };
        let kind = match code {
            5 | 1051 => "auth_error",
            27 => "permission_denied",
            _ => "api_error",
        };
        return Err(SocialAdapterError::new(kind, friendly));
    }
    val.get("response").cloned().ok_or_else(|| {
        SocialAdapterError::new("invalid_response", "VK API response was missing the 'response' field.")
    })
}

fn vk_post(
    http: &mut dyn SocialHttpTransport,
    method: &str,
    token: &str,
    mut params: Vec<(&str, String)>,
) -> Result<Value, SocialAdapterError> {
    params.push(("access_token", token.to_string()));
    params.push(("v", VK_API_VERSION.to_string()));
    let borrowed: Vec<(&str, &str)> = params.iter().map(|(k, v)| (*k, v.as_str())).collect();
    let body = form_encode(&borrowed);
    let url = format!("{VK_API_BASE}/{method}");
    let resp = http
        .execute(&SocialHttpRequest {
            method: "POST".into(),
            url,
            headers: vec![],
            body: Some(body),
            form_encoded: true, max_response_bytes: None,
        })
        .map_err(|e| SocialAdapterError::new("network_error", e.message))?;
    parse_vk_response(resp.status, &resp.body)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VkPostMetrics {
    pub likes: u64,
    pub reposts: u64,
    pub comments: u64,
    pub views: u64,
}

/// Fetch engagement metrics for a published VK wall post via `wall.getById`.
pub fn fetch_vk_post_metrics(
    http: &mut dyn SocialHttpTransport,
    token: &str,
    owner_id: &str,
    post_id: &str,
) -> Result<VkPostMetrics, SocialAdapterError> {
    validate_vk_token(token)?;
    let post_ref = format!("{owner_id}_{post_id}");
    let resp = vk_post(http, "wall.getById", token, vec![("posts", post_ref)])?;
    let item = resp
        .as_array()
        .and_then(|arr| arr.first())
        .or_else(|| resp.get("items").and_then(Value::as_array).and_then(|arr| arr.first()))
        .ok_or_else(|| {
            SocialAdapterError::new("invalid_response", "VK wall.getById returned no post data.")
        })?;
    Ok(VkPostMetrics {
        likes: item.pointer("/likes/count").and_then(Value::as_u64).unwrap_or(0),
        reposts: item.pointer("/reposts/count").and_then(Value::as_u64).unwrap_or(0),
        comments: item.pointer("/comments/count").and_then(Value::as_u64).unwrap_or(0),
        views: item.pointer("/views/count").and_then(Value::as_u64).unwrap_or(0),
    })
}

fn validate_vk_upload_url(raw: &str) -> Result<String, SocialAdapterError> {
    let trimmed = raw.trim();
    let (parsed, _) = crevv_adapters::validate_public_url_443(trimmed, "https")
        .map_err(|_| SocialAdapterError::new("invalid_url", "VK upload URL must be a valid HTTPS URL on port 443."))?;
    let host = parsed.host_str().map(|h| h.to_ascii_lowercase()).unwrap_or_default();
    if host.ends_with(".vk.com") || host.ends_with(".vk.ru") || host.ends_with(".userapi.com") {
        Ok(trimmed.to_string())
    } else {
        Err(SocialAdapterError::new("invalid_url", "VK upload URL host is not allowed."))
    }
}

// ---------------------------------------------------------------------------
// WhatsApp Business Helpers
// ---------------------------------------------------------------------------

/// Strictly validate an E.164 phone number (7–15 ASCII digits, no `+` or spaces).
pub fn validate_e164_digits(raw: &str) -> Result<String, SocialAdapterError> {
    let trimmed = raw.trim();
    if trimmed.len() < 7 || trimmed.len() > 15 || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return Err(SocialAdapterError::new(
            "invalid_params",
            "Recipient phone number must be E.164 format (7 to 15 ASCII digits, without '+' or spaces).",
        ));
    }
    Ok(trimmed.to_string())
}

/// Validate a WhatsApp Phone Number ID or WABA ID (ASCII digits only).
pub fn validate_numeric_id(raw: &str, label: &str) -> Result<String, SocialAdapterError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return Err(SocialAdapterError::new(
            "invalid_params",
            format!("{label} must contain numeric ASCII digits only."),
        ));
    }
    Ok(trimmed.to_string())
}

/// Parse and validate a comma/newline-separated list of E.164 recipients,
/// enforcing the hard cap of `<= 50` recipients per manual send.
pub fn parse_whatsapp_recipients(raw: &str) -> Result<Vec<String>, SocialAdapterError> {
    let items: Vec<&str> = raw
        .split([',', '\n', ';'])
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if items.is_empty() {
        return Err(SocialAdapterError::new(
            "invalid_params",
            "At least one recipient phone number in E.164 format is required.",
        ));
    }
    if items.len() > WHATSAPP_MAX_RECIPIENTS {
        return Err(SocialAdapterError::new(
            "recipient_limit_exceeded",
            format!(
                "WhatsApp Business manual sends are capped at {WHATSAPP_MAX_RECIPIENTS} recipients per action (got {}).",
                items.len()
            ),
        ));
    }
    items.into_iter().map(validate_e164_digits).collect()
}

fn whatsapp_media_kind_and_limit(mime: &str) -> (&'static str, usize) {
    let lower = mime.to_ascii_lowercase();
    if lower.starts_with("image/") {
        ("image", WHATSAPP_MAX_IMAGE_BYTES)
    } else if lower.starts_with("video/") {
        ("video", WHATSAPP_MAX_VIDEO_AUDIO_BYTES)
    } else if lower.starts_with("audio/") {
        ("audio", WHATSAPP_MAX_VIDEO_AUDIO_BYTES)
    } else {
        ("document", WHATSAPP_MAX_DOCUMENT_BYTES)
    }
}

fn whatsapp_bearer_get(
    http: &mut dyn SocialHttpTransport,
    url: &str,
    token: &str,
) -> Result<Value, SocialAdapterError> {
    let resp = http
        .execute(&SocialHttpRequest {
            method: "GET".into(),
            url: url.to_string(),
            headers: vec![("Authorization".into(), format!("Bearer {token}"))],
            body: None,
            form_encoded: false, max_response_bytes: None,
        })
        .map_err(|e| SocialAdapterError::new("network_error", e.message))?;
    let val: Value = serde_json::from_str(&resp.body).unwrap_or(Value::Null);
    if !(200..300).contains(&resp.status) {
        let msg = val
            .pointer("/error/message")
            .and_then(Value::as_str)
            .unwrap_or("WhatsApp Cloud API request failed.");
        return Err(SocialAdapterError::new(
            if resp.status == 401 { "auth_error" } else { "api_error" },
            format!("WhatsApp API error (HTTP {}): {msg}", resp.status),
        ));
    }
    Ok(val)
}

fn whatsapp_bearer_post_json(
    http: &mut dyn SocialHttpTransport,
    url: &str,
    token: &str,
    payload: &Value,
) -> Result<Value, SocialAdapterError> {
    let body = serde_json::to_string(payload)
        .map_err(|_| SocialAdapterError::new("invalid_params", "Could not serialize WhatsApp payload."))?;
    let resp = http
        .execute(&SocialHttpRequest {
            method: "POST".into(),
            url: url.to_string(),
            headers: vec![
                ("Authorization".into(), format!("Bearer {token}")),
                ("Content-Type".into(), "application/json".into()),
            ],
            body: Some(body),
            form_encoded: false, max_response_bytes: None,
        })
        .map_err(|e| SocialAdapterError::new("network_error", e.message))?;
    let val: Value = serde_json::from_str(&resp.body).unwrap_or(Value::Null);
    if !(200..300).contains(&resp.status) {
        let msg = val
            .pointer("/error/message")
            .and_then(Value::as_str)
            .unwrap_or("WhatsApp Cloud API publish failed.");
        return Err(SocialAdapterError::new(
            if resp.status == 401 { "auth_error" } else { "api_error" },
            format!("WhatsApp API error (HTTP {}): {msg}", resp.status),
        ));
    }
    Ok(val)
}

fn fetch_whatsapp_approved_templates(
    http: &mut dyn SocialHttpTransport,
    waba_id: &str,
    token: &str,
) -> Vec<SocialTarget> {
    let url = format!("{WHATSAPP_GRAPH_BASE}/{waba_id}/message_templates?status=APPROVED&limit=25");
    let Ok(val) = whatsapp_bearer_get(http, &url, token) else {
        return Vec::new();
    };
    val.get("data")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|t| {
                    let name = t.get("name").and_then(Value::as_str)?.trim();
                    let lang = t.get("language").and_then(Value::as_str).unwrap_or("en_US").trim();
                    if name.is_empty() {
                        return None;
                    }
                    Some(SocialTarget {
                        id: format!("{name}|{lang}"),
                        label: format!("{name} ({lang})"),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

// ---------------------------------------------------------------------------
// Substack Helpers
// ---------------------------------------------------------------------------

pub fn substack_editor_url(subdomain: &str) -> Result<String, SocialAdapterError> {
    let norm = subdomain.trim().to_ascii_lowercase();
    if !is_valid_substack_subdomain(&norm) {
        return Err(SocialAdapterError::new(
            "invalid_params",
            "Substack publication subdomain must be a single lowercase label (letters, digits, hyphens).",
        ));
    }
    Ok(format!("https://{norm}.substack.com/publish/post"))
}

pub fn substack_default_feed_url(subdomain: &str) -> Result<String, SocialAdapterError> {
    let norm = subdomain.trim().to_ascii_lowercase();
    if !is_valid_substack_subdomain(&norm) {
        return Err(SocialAdapterError::new(
            "invalid_params",
            "Substack publication subdomain must be a single lowercase label (letters, digits, hyphens).",
        ));
    }
    Ok(format!("https://{norm}.substack.com/feed"))
}

/// Extract the text between the first `<tag>...</tag>` pair in an XML slice.
fn extract_xml_tag_text(xml: &str, tag: &str) -> Option<String> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start_idx = xml.find(&open)? + open.len();
    let end_idx = xml[start_idx..].find(&close)? + start_idx;
    let raw = xml[start_idx..end_idx].trim();
    let unwrapped = raw
        .strip_prefix("<![CDATA[")
        .and_then(|s| s.strip_suffix("]]>"))
        .unwrap_or(raw)
        .trim();
    if unwrapped.is_empty() {
        None
    } else {
        Some(unwrapped.to_string())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SubstackRssSummary {
    pub publication_title: Option<String>,
    pub recent_posts: Vec<(String, String)>,
}

/// Lightweight parser for public Substack RSS feeds (title + up to 5 recent items).
pub fn parse_substack_rss(xml: &str) -> SubstackRssSummary {
    let channel_head = xml.split("<item>").next().unwrap_or(xml);
    let publication_title = extract_xml_tag_text(channel_head, "title");
    let mut recent_posts = Vec::new();
    for chunk in xml.split("<item>").skip(1).take(5) {
        let title = extract_xml_tag_text(chunk, "title").unwrap_or_default();
        let link = extract_xml_tag_text(chunk, "link").unwrap_or_default();
        if !title.is_empty() || !link.is_empty() {
            recent_posts.push((title, link));
        }
    }
    SubstackRssSummary {
        publication_title,
        recent_posts,
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SubstackExportPackage {
    pub title: String,
    pub markdown: String,
    pub html: String,
    pub note_teaser: String,
    pub editor_url: String,
    pub notes_url: String,
    pub export_html_path: PathBuf,
    pub export_md_path: PathBuf,
}

fn slugify_filename(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= 48 {
            break;
        }
    }
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        "newsletter-issue".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Build a safe Substack export artifact (Markdown + sanitized HTML + Note teaser)
/// and persist it locally under `<data_root>/exports/substack/`.
pub fn generate_substack_export(
    root: &Path,
    subdomain: &str,
    title: &str,
    markdown_body: &str,
) -> Result<SubstackExportPackage, SocialAdapterError> {
    let editor_url = substack_editor_url(subdomain)?;
    let safe_html = markdown_to_safe_html(markdown_body);
    let teaser_src = markdown_body.trim();
    let note_teaser = if teaser_src.chars().count() <= 360 {
        teaser_src.to_string()
    } else {
        let mut s: String = teaser_src.chars().take(357).collect();
        s.push_str("...");
        s
    };
    let dir = root.join("exports").join("substack");
    std::fs::create_dir_all(&dir).map_err(|_| {
        SocialAdapterError::new("storage_error", "Could not create Substack export directory.")
    })?;
    let slug = slugify_filename(title);
    let export_html_path = dir.join(format!("{slug}.html"));
    let export_md_path = dir.join(format!("{slug}.md"));
    std::fs::write(&export_html_path, &safe_html).map_err(|_| {
        SocialAdapterError::new("storage_error", "Could not write Substack HTML export.")
    })?;
    std::fs::write(&export_md_path, markdown_body).map_err(|_| {
        SocialAdapterError::new("storage_error", "Could not write Substack Markdown export.")
    })?;
    Ok(SubstackExportPackage {
        title: title.trim().to_string(),
        markdown: markdown_body.to_string(),
        html: safe_html,
        note_teaser,
        editor_url,
        notes_url: SUBSTACK_NOTES_URL.to_string(),
        export_html_path,
        export_md_path,
    })
}

// ---------------------------------------------------------------------------
// Public Dispatch Entrypoints
// ---------------------------------------------------------------------------

pub fn connect_pr4a(
    platform: &str,
    params: &Value,
    root: &Path,
    keyring: &dyn KeyringStore,
    http: &mut dyn SocialHttpTransport,
    _now_secs: u64,
) -> Result<SocialStatusInfo, SocialAdapterError> {
    let checked_at = rfc3339_now();
    match platform {
        "vk" => {
            let auth_mode = opt_str(params, "auth_mode").unwrap_or_else(|| "user_token".into());
            let token = req_str(params, "access_token")?;
            validate_vk_token(&token)?;

            let group_id = match opt_str(params, "group_id") {
                Some(g) => Some(validate_vk_group_id(&g)?),
                None if auth_mode == "community_token" => {
                    return Err(SocialAdapterError::new(
                        "invalid_params",
                        "Community Group ID is required when using a VK Community Token.",
                    ));
                }
                None => None,
            };

            let (account_id, handle) = if auth_mode == "community_token" {
                let gid = group_id.as_deref().unwrap();
                let resp = vk_post(http, "groups.getById", &token, vec![("group_id", gid.to_string())])?;
                let group = resp
                    .as_array()
                    .and_then(|a| a.first())
                    .or_else(|| resp.get("groups").and_then(Value::as_array).and_then(|a| a.first()));
                let name = group
                    .and_then(|g| g.get("name"))
                    .and_then(Value::as_str)
                    .unwrap_or("VK Community");
                (format!("-{gid}"), name.to_string())
            } else {
                let resp = vk_post(http, "users.get", &token, vec![])?;
                let user = resp.as_array().and_then(|a| a.first()).ok_or_else(|| {
                    SocialAdapterError::new("invalid_response", "VK users.get returned no account.")
                })?;
                let uid = user.get("id").and_then(Value::as_i64).unwrap_or(0).to_string();
                let first = user.get("first_name").and_then(Value::as_str).unwrap_or("");
                let last = user.get("last_name").and_then(Value::as_str).unwrap_or("");
                let full_name = format!("{first} {last}").trim().to_string();
                if let Some(ref gid) = group_id {
                    let gresp = vk_post(http, "groups.getById", &token, vec![("group_id", gid.clone())])?;
                    let gname = gresp
                        .as_array()
                        .and_then(|a| a.first())
                        .or_else(|| gresp.get("groups").and_then(Value::as_array).and_then(|a| a.first()))
                        .and_then(|g| g.get("name"))
                        .and_then(Value::as_str)
                        .unwrap_or("VK Community");
                    (format!("-{gid}"), gname.to_string())
                } else {
                    (uid, if full_name.is_empty() { "VK User".into() } else { full_name })
                }
            };

            save_secret_bounded(keyring, "vk", "access_token", &token)?;
            let mut extra = BTreeMap::new();
            if let Some(ref gid) = group_id {
                extra.insert("group_id".into(), gid.clone());
            }
            let meta = SocialAccountMeta {
                platform: "vk".into(),
                auth_mode: auth_mode.clone(),
                account_id: account_id.clone(),
                handle: handle.clone(),
                char_limit: Some(VK_MAX_CHARS),
                extra,
                updated_at: checked_at.clone(),
                ..Default::default()
            };
            save_meta(root, &meta)?;
            Ok(SocialStatusInfo {
                platform: "vk".into(),
                status: "connected".into(),
                handle: Some(handle),
                account_id: Some(account_id),
                auth_mode: Some(auth_mode),
                instance_host: None,
                targets: vec![],
                char_limit: Some(VK_MAX_CHARS),
                checked_at,
            })
        }
        "whatsapp_business" => {
            let auth_mode =
                opt_str(params, "auth_mode").unwrap_or_else(|| "system_user_token".into());
            let token = req_str(params, "access_token")?;
            let phone_number_id = validate_numeric_id(&req_str(params, "phone_number_id")?, "Phone Number ID")?;
            let waba_id = match opt_str(params, "waba_id") {
                Some(w) => Some(validate_numeric_id(&w, "WABA ID")?),
                None => None,
            };
            let default_recipient = match opt_str(params, "default_recipient") {
                Some(r) => Some(validate_e164_digits(&r)?),
                None => None,
            };

            let info_url = format!(
                "{WHATSAPP_GRAPH_BASE}/{phone_number_id}?fields=verified_name,display_phone_number,quality_rating"
            );
            let info = whatsapp_bearer_get(http, &info_url, &token)?;
            let display_phone = info
                .get("display_phone_number")
                .and_then(Value::as_str)
                .unwrap_or(&phone_number_id);
            let verified_name = info
                .get("verified_name")
                .and_then(Value::as_str)
                .unwrap_or(display_phone);

            let targets = if let Some(ref wid) = waba_id {
                fetch_whatsapp_approved_templates(http, wid, &token)
            } else {
                Vec::new()
            };

            save_secret_bounded(keyring, "whatsapp_business", "access_token", &token)?;
            let mut extra = BTreeMap::new();
            extra.insert("phone_number_id".into(), phone_number_id.clone());
            if let Some(ref wid) = waba_id {
                extra.insert("waba_id".into(), wid.clone());
            }
            if let Some(ref rec) = default_recipient {
                extra.insert("default_recipient".into(), rec.clone());
            }
            let meta = SocialAccountMeta {
                platform: "whatsapp_business".into(),
                auth_mode: auth_mode.clone(),
                account_id: phone_number_id.clone(),
                handle: verified_name.to_string(),
                targets: targets.clone(),
                default_target_id: targets.first().map(|t| t.id.clone()),
                char_limit: Some(WHATSAPP_MAX_TEMPLATE_BODY_CHARS),
                extra,
                updated_at: checked_at.clone(),
                ..Default::default()
            };
            save_meta(root, &meta)?;
            Ok(SocialStatusInfo {
                platform: "whatsapp_business".into(),
                status: "connected".into(),
                handle: Some(verified_name.to_string()),
                account_id: Some(phone_number_id),
                auth_mode: Some(auth_mode),
                instance_host: None,
                targets,
                char_limit: Some(WHATSAPP_MAX_TEMPLATE_BODY_CHARS),
                checked_at,
            })
        }
        "substack" => {
            let raw_sub = req_str(params, "publication_subdomain")?.to_ascii_lowercase();
            let editor_url = substack_editor_url(&raw_sub)?;
            let rss_url = match opt_str(params, "rss_feed_url") {
                Some(u) => {
                    crevv_adapters::validate_public_url_443(&u, "https").map_err(|_| {
                        SocialAdapterError::new(
                            "invalid_params",
                            "RSS feed URL must be a valid public HTTPS URL on port 443.",
                        )
                    })?;
                    u
                }
                None => substack_default_feed_url(&raw_sub)?,
            };

            let mut handle = format!("{raw_sub}.substack.com");
            let mut extra = BTreeMap::new();
            extra.insert("publication_subdomain".into(), raw_sub.clone());
            extra.insert("rss_feed_url".into(), rss_url.clone());
            extra.insert("editor_url".into(), editor_url);

            if opt_str(params, "rss_feed_url").is_some() {
                if let Ok(resp) = http.execute(&SocialHttpRequest {
                    method: "GET".into(),
                    url: rss_url,
                    headers: vec![],
                    body: None,
                    form_encoded: false, max_response_bytes: None,
                }) {
                    if (200..300).contains(&resp.status) {
                        let parsed = parse_substack_rss(&resp.body);
                        if let Some(title) = parsed.publication_title {
                            handle = title;
                        }
                        extra.insert("recent_post_count".into(), parsed.recent_posts.len().to_string());
                    }
                }
            }

            let meta = SocialAccountMeta {
                platform: "substack".into(),
                auth_mode: "assisted_export".into(),
                account_id: raw_sub,
                handle: handle.clone(),
                char_limit: Some(SUBSTACK_MAX_BODY_CHARS),
                extra,
                updated_at: checked_at.clone(),
                ..Default::default()
            };
            save_meta(root, &meta)?;
            Ok(SocialStatusInfo {
                platform: "substack".into(),
                status: "connected".into(),
                handle: Some(handle),
                account_id: Some(meta.account_id),
                auth_mode: Some("assisted_export".into()),
                instance_host: None,
                targets: vec![],
                char_limit: Some(SUBSTACK_MAX_BODY_CHARS),
                checked_at,
            })
        }
        _ => Err(SocialAdapterError::new("unsupported_platform", "Unsupported platform.")),
    }
}

pub fn status_pr4a(
    platform: &str,
    root: &Path,
    keyring: &dyn KeyringStore,
    _now_secs: u64,
) -> Result<SocialStatusInfo, SocialAdapterError> {
    let checked_at = rfc3339_now();
    let Some(meta) = load_meta(root, platform)? else {
        return Ok(SocialStatusInfo::disconnected(platform, checked_at));
    };
    if platform != "substack" {
        let has_token = load_secret(keyring, platform, "access_token")?.is_some();
        if !has_token {
            return Ok(SocialStatusInfo::disconnected(platform, checked_at));
        }
    }
    Ok(SocialStatusInfo {
        platform: platform.to_string(),
        status: "connected".into(),
        handle: Some(meta.handle),
        account_id: Some(meta.account_id),
        auth_mode: Some(meta.auth_mode),
        instance_host: None,
        targets: meta.targets,
        char_limit: meta.char_limit,
        checked_at,
    })
}

pub fn disconnect_pr4a(platform: &str, root: &Path, keyring: &dyn KeyringStore) {
    delete_secret(keyring, platform, "access_token");
    delete_meta(root, platform);
}

pub fn probe_permissions_pr4a(
    platform: &str,
    root: &Path,
    keyring: &dyn KeyringStore,
    http: &mut dyn SocialHttpTransport,
) -> Result<PermissionProbeResult, SocialAdapterError> {
    let mut meta = load_meta(root, platform)?
        .ok_or_else(|| SocialAdapterError::new("not_connected", "Connect this platform first."))?;
    match platform {
        "vk" => {
            let token = load_secret(keyring, "vk", "access_token")?
                .ok_or_else(|| SocialAdapterError::new("not_connected", "VK token not found."))?;
            validate_vk_token(token.expose())?;
            if meta.auth_mode == "community_token" {
                let gid = meta
                    .extra
                    .get("group_id")
                    .ok_or_else(|| SocialAdapterError::new("invalid_params", "Group ID is missing."))?;
                let _ = vk_post(http, "groups.getById", token.expose(), vec![("group_id", gid.clone())])?;
                Ok(PermissionProbeResult {
                    ok: true,
                    can_post: Some(true),
                    summary: "Community token verified for text/link wall posts (media uploads blocked by VK error 27).".into(),
                    creator_info: None,
                })
            } else {
                let _ = vk_post(http, "users.get", token.expose(), vec![])?;
                Ok(PermissionProbeResult {
                    ok: true,
                    can_post: Some(true),
                    summary: "VK API User Token verified for wall text, photo, and video publishing.".into(),
                    creator_info: None,
                })
            }
        }
        "whatsapp_business" => {
            let token = load_secret(keyring, "whatsapp_business", "access_token")?
                .ok_or_else(|| SocialAdapterError::new("not_connected", "WhatsApp access token not found."))?;
            let phone_id = meta
                .extra
                .get("phone_number_id")
                .cloned()
                .unwrap_or_else(|| meta.account_id.clone());
            let info_url = format!(
                "{WHATSAPP_GRAPH_BASE}/{phone_id}?fields=verified_name,display_phone_number,quality_rating"
            );
            let info = whatsapp_bearer_get(http, &info_url, token.expose())?;
            if let Some(wid) = meta.extra.get("waba_id").cloned() {
                let targets = fetch_whatsapp_approved_templates(http, &wid, token.expose());
                if !targets.is_empty() {
                    meta.targets = targets;
                    meta.updated_at = rfc3339_now();
                    let _ = save_meta(root, &meta);
                }
            }
            let quality = info.get("quality_rating").and_then(Value::as_str).unwrap_or("unknown");
            Ok(PermissionProbeResult {
                ok: true,
                can_post: Some(true),
                summary: format!(
                    "WhatsApp Cloud API verified (quality rating: {quality}, {} approved template(s) cached).",
                    meta.targets.len()
                ),
                creator_info: Some(info),
            })
        }
        "substack" => {
            let sub = meta
                .extra
                .get("publication_subdomain")
                .cloned()
                .unwrap_or_else(|| meta.account_id.clone());
            let feed_url = meta
                .extra
                .get("rss_feed_url")
                .cloned()
                .unwrap_or(substack_default_feed_url(&sub)?);
            let resp = http
                .execute(&SocialHttpRequest {
                    method: "GET".into(),
                    url: feed_url,
                    headers: vec![],
                    body: None,
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|e| SocialAdapterError::new("network_error", e.message))?;
            if !(200..300).contains(&resp.status) {
                return Err(SocialAdapterError::new(
                    "http_error",
                    format!("Substack RSS feed probe returned HTTP {}.", resp.status),
                ));
            }
            let parsed = parse_substack_rss(&resp.body);
            let title = parsed
                .publication_title
                .clone()
                .unwrap_or_else(|| format!("{sub}.substack.com"));
            Ok(PermissionProbeResult {
                ok: true,
                can_post: Some(false),
                summary: format!(
                    "Substack RSS verified: {title} ({} recent post(s) found). Use Assisted Export to publish.",
                    parsed.recent_posts.len()
                ),
                creator_info: Some(json!({
                    "publication_title": title,
                    "recent_posts_count": parsed.recent_posts.len(),
                })),
            })
        }
        _ => Err(SocialAdapterError::new("unsupported_platform", "Unsupported platform.")),
    }
}

pub fn preflight_pr4a(
    platform: &str,
    req: &SocialPublishRequest,
    meta: Option<&SocialAccountMeta>,
) -> SocialPreflightOutcome {
    let mut checks = Vec::new();
    let text = req.text.trim();
    let chars = text.chars().count();
    let bytes = text.len();
    let mut ok = true;

    let limit = match platform {
        "vk" => VK_MAX_CHARS,
        "whatsapp_business" => WHATSAPP_MAX_TEMPLATE_BODY_CHARS,
        "substack" => SUBSTACK_MAX_BODY_CHARS,
        _ => 10_000,
    };

    if text.is_empty() && !has_media_attachment(req) {
        ok = false;
        checks.push(PreflightCheckItem {
            id: format!("{platform}_non_empty"),
            ok: false,
            level: "block".into(),
            message: "Post body cannot be empty.".into(),
            detail: None,
        });
    }

    if chars > limit {
        ok = false;
        checks.push(PreflightCheckItem {
            id: format!("{platform}_length_limit"),
            ok: false,
            level: "block".into(),
            message: format!("Content exceeds {limit} characters ({chars})."),
            detail: None,
        });
    } else {
        checks.push(PreflightCheckItem {
            id: format!("{platform}_length_limit"),
            ok: true,
            level: "pass".into(),
            message: format!("Length {chars}/{limit} chars."),
            detail: None,
        });
    }

    match platform {
        "vk" => {
            let is_community = meta.is_some_and(|m| m.auth_mode == "community_token");
            if is_community && has_media_attachment(req) {
                ok = false;
                checks.push(PreflightCheckItem {
                    id: "vk_community_token_no_media".into(),
                    ok: false,
                    level: "block".into(),
                    message: "VK Community Tokens cannot upload wall photos/videos (error 27). Switch to User Token mode or remove media.".into(),
                    detail: None,
                });
            }
            if req.media_urls.len() > VK_MAX_MEDIA_ITEMS {
                ok = false;
                checks.push(PreflightCheckItem {
                    id: "vk_media_max_10".into(),
                    ok: false,
                    level: "block".into(),
                    message: format!("VK allows at most {VK_MAX_MEDIA_ITEMS} attachments per wall post."),
                    detail: None,
                });
            }
        }
        "whatsapp_business" => {
            let raw_recipients = req
                .destination_url
                .as_deref()
                .or_else(|| meta.and_then(|m| m.extra.get("default_recipient").map(String::as_str)))
                .unwrap_or("");
            if !raw_recipients.trim().is_empty() {
                match parse_whatsapp_recipients(raw_recipients) {
                    Ok(list) => checks.push(PreflightCheckItem {
                        id: "whatsapp_e164_recipients".into(),
                        ok: true,
                        level: "pass".into(),
                        message: format!("{} valid E.164 recipient(s) (cap: {WHATSAPP_MAX_RECIPIENTS}).", list.len()),
                        detail: None,
                    }),
                    Err(err) => {
                        ok = false;
                        checks.push(PreflightCheckItem {
                            id: "whatsapp_e164_recipients".into(),
                            ok: false,
                            level: "block".into(),
                            message: err.message,
                            detail: None,
                        });
                    }
                }
            } else {
                checks.push(PreflightCheckItem {
                    id: "whatsapp_e164_recipients".into(),
                    ok: true,
                    level: "warn".into(),
                    message: "Enter recipient phone number(s) in E.164 format before sending.".into(),
                    detail: None,
                });
            }
            if let Some(size) = req.media_bytes {
                let mime = req.media_mime.as_deref().unwrap_or("application/octet-stream");
                let (kind, cap) = whatsapp_media_kind_and_limit(mime);
                if size > cap {
                    ok = false;
                    checks.push(PreflightCheckItem {
                        id: "whatsapp_media_size_limit".into(),
                        ok: false,
                        level: "block".into(),
                        message: format!(
                            "WhatsApp {kind} attachment exceeds {} MB limit.",
                            cap / (1024 * 1024)
                        ),
                        detail: None,
                    });
                }
            }
        }
        "substack" => {
            if let Some(ref title) = req.title {
                let tlen = title.trim().chars().count();
                if tlen > SUBSTACK_SUBJECT_RECOMMENDED_CHARS {
                    checks.push(PreflightCheckItem {
                        id: "substack_subject_60".into(),
                        ok: true,
                        level: "warn".into(),
                        message: format!("Subject title is {tlen} chars (<= {SUBSTACK_SUBJECT_RECOMMENDED_CHARS} recommended for inbox open rates)."),
                        detail: None,
                    });
                }
            }
            if let Some(m) = meta {
                let sub = m
                    .extra
                    .get("publication_subdomain")
                    .map(String::as_str)
                    .unwrap_or(&m.account_id);
                if !is_valid_substack_subdomain(sub) {
                    ok = false;
                    checks.push(PreflightCheckItem {
                        id: "substack_publication_subdomain_valid".into(),
                        ok: false,
                        level: "block".into(),
                        message: "Saved Substack publication subdomain is invalid.".into(),
                        detail: None,
                    });
                }
            }
        }
        _ => {}
    }

    let ai_disclosure_hint =
        evaluate_ai_disclosure_hint(platform, req.ai_media_kind, req.ai_disclosure_selected);

    SocialPreflightOutcome {
        ok,
        checks,
        measured: chars,
        limit,
        length_unit: "chars".into(),
        bytes,
        byte_limit: limit * 4,
        ai_disclosure_hint,
    }
}

pub fn publish_pr4a(
    platform: &str,
    req: &SocialPublishRequest,
    root: &Path,
    keyring: &dyn KeyringStore,
    http: &mut dyn SocialHttpTransport,
    _now_secs: u64,
) -> Result<SocialPublishOutcome, SocialAdapterError> {
    let meta = load_meta(root, platform)?
        .ok_or_else(|| SocialAdapterError::new("not_connected", "Connect this platform first."))?;

    match platform {
        "vk" => publish_vk(req, &meta, keyring, http),
        "whatsapp_business" => publish_whatsapp(req, &meta, keyring, http),
        "substack" => {
            let sub = meta
                .extra
                .get("publication_subdomain")
                .cloned()
                .unwrap_or_else(|| meta.account_id.clone());
            let title = req.title.as_deref().unwrap_or("Newsletter Issue");
            let pkg = generate_substack_export(root, &sub, title, &req.text)?;
            Ok(SocialPublishOutcome {
                external_id: pkg.export_html_path.display().to_string(),
                url: Some(pkg.editor_url),
                handle: Some(meta.handle),
                publish_mode: "assisted_export".into(),
            })
        }
        _ => Err(SocialAdapterError::new("unsupported_platform", "Unsupported platform.")),
    }
}

fn publish_vk(
    req: &SocialPublishRequest,
    meta: &SocialAccountMeta,
    keyring: &dyn KeyringStore,
    http: &mut dyn SocialHttpTransport,
) -> Result<SocialPublishOutcome, SocialAdapterError> {
    let token = load_secret(keyring, "vk", "access_token")?
        .ok_or_else(|| SocialAdapterError::new("not_connected", "VK token not found."))?;
    let tok = token.expose();
    validate_vk_token(tok)?;

    let group_id = meta.extra.get("group_id").cloned();
    let owner_id = group_id.as_ref().map(|g| format!("-{g}"));
    let media_bytes = resolve_raw_media_bytes(req)?;

    if meta.auth_mode == "community_token" && media_bytes.is_some() {
        return Err(SocialAdapterError::new(
            "permission_denied",
            "VK Community Tokens cannot upload wall photos/videos (error 27). Switch to User Token mode or publish text/link only.",
        ));
    }

    let mut attachments: Vec<String> = Vec::new();
    if let Some(raw) = media_bytes {
        let mime = req.media_mime.as_deref().unwrap_or("image/jpeg");
        let filename = req.media_filename.as_deref().unwrap_or("upload.bin");
        let is_video = mime.to_ascii_lowercase().starts_with("video/");
        if is_video {
            let mut save_params = vec![("name", req.title.clone().unwrap_or_else(|| "Video".into()))];
            if let Some(ref gid) = group_id {
                save_params.push(("group_id", gid.clone()));
            }
            let saved = vk_post(http, "video.save", tok, save_params)?;
            let upload_url = saved
                .get("upload_url")
                .and_then(Value::as_str)
                .ok_or_else(|| SocialAdapterError::new("invalid_response", "VK video.save missing upload_url."))?;
            let safe_url = validate_vk_upload_url(upload_url)?;
            let boundary = "crevv-vk-video-boundary";
            let body = build_multipart_body(boundary, &[], "video_file", filename, mime, &raw);
            let up_resp = http
                .execute_bytes(&SocialHttpBytesRequest {
                    method: "POST".into(),
                    url: safe_url,
                    headers: vec![("Content-Type".into(), format!("multipart/form-data; boundary={boundary}"))],
                    body,
                })
                .map_err(|e| SocialAdapterError::new("network_error", e.message))?;
            if !(200..300).contains(&up_resp.status) {
                return Err(SocialAdapterError::new(
                    "upload_failed",
                    format!("VK video upload failed with HTTP {}.", up_resp.status),
                ));
            }
            let v_owner = saved.get("owner_id").and_then(Value::as_i64).unwrap_or(0);
            let v_id = saved.get("video_id").and_then(Value::as_i64).unwrap_or(0);
            attachments.push(format!("video{v_owner}_{v_id}"));
        } else {
            let mut srv_params = vec![];
            if let Some(ref gid) = group_id {
                srv_params.push(("group_id", gid.clone()));
            }
            let srv = vk_post(http, "photos.getWallUploadServer", tok, srv_params)?;
            let upload_url = srv
                .get("upload_url")
                .and_then(Value::as_str)
                .ok_or_else(|| SocialAdapterError::new("invalid_response", "VK upload server URL missing."))?;
            let safe_url = validate_vk_upload_url(upload_url)?;
            let boundary = "crevv-vk-photo-boundary";
            let body = build_multipart_body(boundary, &[], "photo", filename, mime, &raw);
            let up_resp = http
                .execute_bytes(&SocialHttpBytesRequest {
                    method: "POST".into(),
                    url: safe_url,
                    headers: vec![("Content-Type".into(), format!("multipart/form-data; boundary={boundary}"))],
                    body,
                })
                .map_err(|e| SocialAdapterError::new("network_error", e.message))?;
            let up_json: Value = serde_json::from_str(&up_resp.body).map_err(|_| {
                SocialAdapterError::new("invalid_response", "VK photo upload returned invalid JSON.")
            })?;
            let photo = up_json
                .get("photo")
                .and_then(Value::as_str)
                .ok_or_else(|| SocialAdapterError::new("invalid_response", "VK photo upload missing photo field."))?;
            let server = up_json
                .get("server")
                .map(|v| v.to_string())
                .ok_or_else(|| SocialAdapterError::new("invalid_response", "VK photo upload missing server field."))?;
            let hash = up_json
                .get("hash")
                .and_then(Value::as_str)
                .ok_or_else(|| SocialAdapterError::new("invalid_response", "VK photo upload missing hash field."))?;
            let mut save_params = vec![
                ("photo", photo.to_string()),
                ("server", server),
                ("hash", hash.to_string()),
            ];
            if let Some(ref gid) = group_id {
                save_params.push(("group_id", gid.clone()));
            }
            let saved = vk_post(http, "photos.saveWallPhoto", tok, save_params)?;
            let item = saved.as_array().and_then(|a| a.first()).ok_or_else(|| {
                SocialAdapterError::new("invalid_response", "VK saveWallPhoto returned empty list.")
            })?;
            let p_owner = item.get("owner_id").and_then(Value::as_i64).unwrap_or(0);
            let p_id = item.get("id").and_then(Value::as_i64).unwrap_or(0);
            attachments.push(format!("photo{p_owner}_{p_id}"));
        }
    }

    let mut post_params = vec![("message", req.text.clone())];
    if let Some(ref oid) = owner_id {
        post_params.push(("owner_id", oid.clone()));
        post_params.push(("from_group", "1".into()));
    }
    if !attachments.is_empty() {
        post_params.push(("attachments", attachments.join(",")));
    }
    let resp = vk_post(http, "wall.post", tok, post_params)?;
    let post_id = resp
        .get("post_id")
        .and_then(Value::as_i64)
        .ok_or_else(|| SocialAdapterError::new("invalid_response", "VK wall.post response missing post_id."))?;
    let effective_owner = owner_id.clone().unwrap_or_else(|| meta.account_id.clone());
    let url = format!("https://vk.com/wall{effective_owner}_{post_id}");
    Ok(SocialPublishOutcome {
        external_id: post_id.to_string(),
        url: Some(url),
        handle: Some(meta.handle.clone()),
        publish_mode: "publish".into(),
    })
}

fn publish_whatsapp(
    req: &SocialPublishRequest,
    meta: &SocialAccountMeta,
    keyring: &dyn KeyringStore,
    http: &mut dyn SocialHttpTransport,
) -> Result<SocialPublishOutcome, SocialAdapterError> {
    let token = load_secret(keyring, "whatsapp_business", "access_token")?
        .ok_or_else(|| SocialAdapterError::new("not_connected", "WhatsApp access token not found."))?;
    let tok = token.expose();
    let phone_id = meta
        .extra
        .get("phone_number_id")
        .cloned()
        .unwrap_or_else(|| meta.account_id.clone());

    let raw_recipients = req
        .destination_url
        .as_deref()
        .or_else(|| meta.extra.get("default_recipient").map(String::as_str))
        .unwrap_or("");
    let recipients = parse_whatsapp_recipients(raw_recipients)?;

    let mut uploaded_media: Option<(String, &'static str)> = None;
    if let Some(raw) = resolve_raw_media_bytes(req)? {
        let mime = req.media_mime.as_deref().unwrap_or("application/octet-stream");
        let filename = req.media_filename.as_deref().unwrap_or("media.bin");
        let (kind, cap) = whatsapp_media_kind_and_limit(mime);
        if raw.len() > cap {
            return Err(SocialAdapterError::new(
                "content_rejected",
                format!("WhatsApp {kind} attachment exceeds {} MB limit.", cap / (1024 * 1024)),
            ));
        }
        let boundary = "crevv-wa-media-boundary";
        let body = build_multipart_body(
            boundary,
            &[("messaging_product", "whatsapp"), ("type", mime)],
            "file",
            filename,
            mime,
            &raw,
        );
        let url = format!("{WHATSAPP_GRAPH_BASE}/{phone_id}/media");
        let up_resp = http
            .execute_bytes(&SocialHttpBytesRequest {
                method: "POST".into(),
                url,
                headers: vec![
                    ("Authorization".into(), format!("Bearer {tok}")),
                    ("Content-Type".into(), format!("multipart/form-data; boundary={boundary}")),
                ],
                body,
            })
            .map_err(|e| SocialAdapterError::new("network_error", e.message))?;
        let up_json: Value = serde_json::from_str(&up_resp.body).unwrap_or(Value::Null);
        if !(200..300).contains(&up_resp.status) {
            return Err(SocialAdapterError::new(
                "upload_failed",
                format!("WhatsApp media upload failed with HTTP {}.", up_resp.status),
            ));
        }
        let media_id = up_json
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| SocialAdapterError::new("invalid_response", "WhatsApp media upload missing id."))?;
        uploaded_media = Some((media_id.to_string(), kind));
    }

    let messages_url = format!("{WHATSAPP_GRAPH_BASE}/{phone_id}/messages");
    let use_template = req.target_id.as_deref().is_some_and(|t| !t.trim().is_empty());
    let mut message_ids = Vec::new();

    for recipient in &recipients {
        let payload = if let Some(ref target) = req.target_id.as_deref().filter(|t| !t.trim().is_empty()) {
            let (name, lang) = target.split_once('|').unwrap_or((target, "en_US"));
            json!({
                "messaging_product": "whatsapp",
                "to": recipient,
                "type": "template",
                "template": {
                    "name": name.trim(),
                    "language": { "code": lang.trim() }
                }
            })
        } else if let Some((ref media_id, kind)) = uploaded_media {
            let mut media_obj = json!({ "id": media_id });
            if !req.text.trim().is_empty() && matches!(kind, "image" | "video" | "document") {
                media_obj["caption"] = Value::String(req.text.trim().to_string());
            }
            json!({
                "messaging_product": "whatsapp",
                "to": recipient,
                "type": kind,
                kind: media_obj
            })
        } else {
            if req.text.trim().chars().count() > WHATSAPP_MAX_SESSION_TEXT_CHARS {
                return Err(SocialAdapterError::new(
                    "content_rejected",
                    format!("WhatsApp session text exceeds {WHATSAPP_MAX_SESSION_TEXT_CHARS} characters."),
                ));
            }
            json!({
                "messaging_product": "whatsapp",
                "to": recipient,
                "type": "text",
                "text": { "preview_url": true, "body": req.text.trim() }
            })
        };

        let resp = whatsapp_bearer_post_json(http, &messages_url, tok, &payload)?;
        if let Some(id) = resp.pointer("/messages/0/id").and_then(Value::as_str) {
            message_ids.push(id.to_string());
        }
    }

    Ok(SocialPublishOutcome {
        external_id: message_ids.join(","),
        url: None,
        handle: Some(meta.handle.clone()),
        publish_mode: if use_template { "template".into() } else { "session".into() },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::publish::MemoryKeyring;
    use crate::social::http::{SocialHttpError, SocialHttpResponse};
    use std::collections::VecDeque;

    struct MockHttp {
        responses: VecDeque<SocialHttpResponse>,
        calls: Vec<(String, String)>,
        byte_calls: Vec<(String, usize)>,
    }

    impl MockHttp {
        fn new(responses: Vec<SocialHttpResponse>) -> Self {
            Self {
                responses: responses.into(),
                calls: Vec::new(),
                byte_calls: Vec::new(),
            }
        }
    }

    impl SocialHttpTransport for MockHttp {
        fn execute(&mut self, req: &SocialHttpRequest) -> Result<SocialHttpResponse, SocialHttpError> {
            self.calls.push((req.method.clone(), req.url.clone()));
            Ok(self.responses.pop_front().unwrap_or(SocialHttpResponse {
                status: 500,
                body: "{}".into(),
            }))
        }

        fn execute_bytes(
            &mut self,
            req: &SocialHttpBytesRequest,
        ) -> Result<SocialHttpResponse, SocialHttpError> {
            self.byte_calls.push((req.url.clone(), req.body.len()));
            Ok(self.responses.pop_front().unwrap_or(SocialHttpResponse {
                status: 500,
                body: "{}".into(),
            }))
        }
    }

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("crevv-pr4a-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn vk_rejects_vk2_token_and_surfaces_http_200_errors() {
        let err = validate_vk_token("vk2.a.secret_token").unwrap_err();
        assert!(err.message.contains("1051"));
        assert!(err.message.contains("vk1.a.*"));

        let e1051 = parse_vk_response(200, r#"{"error":{"error_code":1051,"error_msg":"Method unavailable"}}"#).unwrap_err();
        assert!(e1051.message.contains("1051"));

        let e27 = parse_vk_response(200, r#"{"error":{"error_code":27,"error_msg":"Group authorization failed"}}"#).unwrap_err();
        assert!(e27.message.contains("27"));

        let e5 = parse_vk_response(200, r#"{"error":{"error_code":5,"error_msg":"User authorization failed"}}"#).unwrap_err();
        assert!(e5.message.contains("5"));
    }

    #[test]
    fn vk_group_id_requires_positive_digits_only() {
        assert_eq!(validate_vk_group_id("123456").unwrap(), "123456");
        assert_eq!(validate_vk_group_id("00123").unwrap(), "123");
        assert!(validate_vk_group_id("-123456").is_err());
        assert!(validate_vk_group_id("0").is_err());
        assert!(validate_vk_group_id("abc").is_err());
        assert!(validate_vk_group_id("").is_err());
    }

    #[test]
    fn vk_community_token_blocks_media_in_preflight() {
        let meta = SocialAccountMeta {
            platform: "vk".into(),
            auth_mode: "community_token".into(),
            account_id: "-42".into(),
            handle: "My Group".into(),
            ..Default::default()
        };
        let req = SocialPublishRequest {
            text: "Hello".into(),
            media_raw_bytes: Some(vec![1, 2, 3]),
            ..Default::default()
        };
        let pf = preflight_pr4a("vk", &req, Some(&meta));
        assert!(!pf.ok);
        assert!(pf.checks.iter().any(|c| c.id == "vk_community_token_no_media" && !c.ok));
    }

    #[test]
    fn vk_user_token_photo_upload_wall_post_and_metrics() {
        let dir = temp_dir("vk-flow");
        let keyring = MemoryKeyring::default();
        let mut http = MockHttp::new(vec![
            // users.get (connect)
            SocialHttpResponse {
                status: 200,
                body: r#"{"response":[{"id":999,"first_name":"Ada","last_name":"Lovelace"}]}"#.into(),
            },
            // photos.getWallUploadServer
            SocialHttpResponse {
                status: 200,
                body: r#"{"response":{"upload_url":"https://pu.vk.com/c123/gupload.php"}}"#.into(),
            },
            // multipart photo upload
            SocialHttpResponse {
                status: 200,
                body: r#"{"photo":"[]","server":1,"hash":"abc"}"#.into(),
            },
            // photos.saveWallPhoto
            SocialHttpResponse {
                status: 200,
                body: r#"{"response":[{"owner_id":999,"id":456}]}"#.into(),
            },
            // wall.post
            SocialHttpResponse {
                status: 200,
                body: r#"{"response":{"post_id":789}}"#.into(),
            },
            // wall.getById (metrics)
            SocialHttpResponse {
                status: 200,
                body: r#"{"response":{"items":[{"likes":{"count":12},"reposts":{"count":3},"comments":{"count":4},"views":{"count":250}}]}}"#.into(),
            },
        ]);

        let status = connect_pr4a(
            "vk",
            &json!({"auth_mode": "user_token", "access_token": "vk1.a.valid_token"}),
            &dir,
            &keyring,
            &mut http,
            1000,
        )
        .unwrap();
        assert_eq!(status.status, "connected");
        assert_eq!(status.account_id.as_deref(), Some("999"));

        let req = SocialPublishRequest {
            text: "Hello VK!".into(),
            media_raw_bytes: Some(vec![0xFF, 0xD8, 0xFF]),
            media_mime: Some("image/jpeg".into()),
            media_filename: Some("test.jpg".into()),
            ..Default::default()
        };
        let out = publish_pr4a("vk", &req, &dir, &keyring, &mut http, 1001).unwrap();
        assert_eq!(out.external_id, "789");
        assert_eq!(out.url.as_deref(), Some("https://vk.com/wall999_789"));
        assert_eq!(http.byte_calls.len(), 1);

        let metrics = fetch_vk_post_metrics(&mut http, "vk1.a.valid_token", "999", "789").unwrap();
        assert_eq!(metrics.likes, 12);
        assert_eq!(metrics.reposts, 3);
        assert_eq!(metrics.comments, 4);
        assert_eq!(metrics.views, 250);
    }

    #[test]
    fn whatsapp_validates_e164_and_enforces_50_recipient_cap() {
        assert_eq!(validate_e164_digits("14155552671").unwrap(), "14155552671");
        assert!(validate_e164_digits("+14155552671").is_err());
        assert!(validate_e164_digits("12345").is_err());
        assert!(validate_e164_digits("1415 555 2671").is_err());

        let too_many = (0..51).map(|i| format!("1415555{:04}", i)).collect::<Vec<_>>().join(",");
        assert!(parse_whatsapp_recipients(&too_many).is_err());

        let exactly_50 = (0..50).map(|i| format!("1415555{:04}", i)).collect::<Vec<_>>().join(",");
        assert_eq!(parse_whatsapp_recipients(&exactly_50).unwrap().len(), 50);
    }

    #[test]
    fn whatsapp_probe_caches_templates_and_publishes_template_and_session() {
        let dir = temp_dir("wa-flow");
        let keyring = MemoryKeyring::default();
        let mut http = MockHttp::new(vec![
            // connect phone info
            SocialHttpResponse {
                status: 200,
                body: r#"{"verified_name":"Crevv Test","display_phone_number":"+1 415 555 0100","quality_rating":"GREEN"}"#.into(),
            },
            // connect templates
            SocialHttpResponse {
                status: 200,
                body: r#"{"data":[{"name":"launch_update","language":"en_US"}]}"#.into(),
            },
            // template send
            SocialHttpResponse {
                status: 200,
                body: r#"{"messages":[{"id":"wamid.1"}]}"#.into(),
            },
            // session media upload
            SocialHttpResponse {
                status: 200,
                body: r#"{"id":"media_123"}"#.into(),
            },
            // session image send
            SocialHttpResponse {
                status: 200,
                body: r#"{"messages":[{"id":"wamid.2"}]}"#.into(),
            },
        ]);

        let status = connect_pr4a(
            "whatsapp_business",
            &json!({
                "auth_mode": "system_user_token",
                "access_token": "EAAtest",
                "phone_number_id": "111222333",
                "waba_id": "444555666",
                "default_recipient": "14155552671"
            }),
            &dir,
            &keyring,
            &mut http,
            1000,
        )
        .unwrap();
        assert_eq!(status.targets.len(), 1);
        assert_eq!(status.targets[0].id, "launch_update|en_US");

        // Template send
        let tpl_req = SocialPublishRequest {
            text: "Hello template".into(),
            target_id: Some("launch_update|en_US".into()),
            ..Default::default()
        };
        let tpl_out = publish_pr4a("whatsapp_business", &tpl_req, &dir, &keyring, &mut http, 1001).unwrap();
        assert_eq!(tpl_out.external_id, "wamid.1");
        assert_eq!(tpl_out.publish_mode, "template");

        // Session media send
        let media_req = SocialPublishRequest {
            text: "Session photo".into(),
            media_raw_bytes: Some(vec![0x89, 0x50, 0x4E, 0x47]),
            media_mime: Some("image/png".into()),
            media_filename: Some("card.png".into()),
            ..Default::default()
        };
        let media_out = publish_pr4a("whatsapp_business", &media_req, &dir, &keyring, &mut http, 1002).unwrap();
        assert_eq!(media_out.external_id, "wamid.2");
        assert_eq!(media_out.publish_mode, "session");
        assert_eq!(http.byte_calls.len(), 1);
    }

    #[test]
    fn substack_validates_subdomain_probes_rss_and_exports_safe_html() {
        let dir = temp_dir("substack-flow");
        let keyring = MemoryKeyring::default();
        let rss_xml = r#"<rss><channel><title>My Weekly</title><item><title>Issue 1</title><link>https://myweekly.substack.com/p/issue-1</link></item></channel></rss>"#;
        let mut http = MockHttp::new(vec![SocialHttpResponse {
            status: 200,
            body: rss_xml.into(),
        }]);

        assert!(substack_editor_url("bad.sub").is_err());
        assert!(substack_editor_url("-bad").is_err());
        assert_eq!(
            substack_editor_url("myweekly").unwrap(),
            "https://myweekly.substack.com/publish/post"
        );

        let status = connect_pr4a(
            "substack",
            &json!({
                "publication_subdomain": "myweekly",
                "rss_feed_url": "https://myweekly.substack.com/feed"
            }),
            &dir,
            &keyring,
            &mut http,
            1000,
        )
        .unwrap();
        assert_eq!(status.status, "connected");
        assert_eq!(status.handle.as_deref(), Some("My Weekly"));

        let pkg = generate_substack_export(
            &dir,
            "myweekly",
            "Hello Issue",
            "## Section\n\nSafe text <script>alert(1)</script>",
        )
        .unwrap();
        assert!(pkg.html.contains("<h2>Section</h2>"));
        assert!(!pkg.html.to_ascii_lowercase().contains("<script"));
        assert!(pkg.export_html_path.exists());
        assert!(pkg.export_md_path.exists());
        assert_eq!(pkg.editor_url, "https://myweekly.substack.com/publish/post");
        assert_eq!(pkg.notes_url, SUBSTACK_NOTES_URL);
    }
}
