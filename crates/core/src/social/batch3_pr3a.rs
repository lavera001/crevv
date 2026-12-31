//! Batch-3 PR-3a platform adapters (3 platforms):
//! WeChat Official Account (`wechatmp`), Weibo (`weibo`), and Kuaishou (`kuaishou`).
//!
//! Security & correctness rules:
//! - WeChat MP uses `cgi-bin/stable_token` with `force_refresh: false`, caching
//!   the access token in OS Keychain (`social:wechatmp:access`) and refreshing
//!   only within 5 minutes of expiry or on `errcode` `40001` / `42001`.
//! - WeChat MP `40164` egress IP extraction parses IPv4/IPv6 strictly with
//!   `std::net::IpAddr` and never forwards raw provider `errmsg` to the UI.
//! - WeChat MP Markdown-to-inline-HTML uses `pulldown-cmark` in a dedicated pass
//!   without weakening `html_sanitize.rs`'s allowlist for WordPress/Ghost.
//! - Weibo and Kuaishou default to `import_only` (Creator Studio Export) and
//!   support optional manual HTTPS OAuth 2.0 authorization-code exchange.
//! - Kuaishou validates dynamically returned upload endpoints via
//!   `crevv_adapters::validate_public_url_443` before sending bytes.
//! - All media uploads transmit raw decoded bytes via `execute_bytes`.
//! - Errors never echo secrets, access tokens, app secrets, or raw provider bodies.

use std::net::IpAddr;
use std::path::Path;

use pulldown_cmark::{Event, HeadingLevel, Options, Parser, Tag, TagEnd};
use serde_json::{json, Value};

use crate::adapter_config::rfc3339_now;
use crate::html_sanitize::sanitize_html;
use crate::keyring::KeyringStore;
use crate::platform_registry::evaluate_ai_disclosure_hint;
use crate::social::http::{SocialHttpBytesRequest, SocialHttpRequest, SocialHttpTransport};
use crate::social::oauth2::{exchange_manual_oauth2_code, static_oauth2_provider_config};
use crate::social::{
    delete_meta, delete_secret, load_meta, load_secret, save_meta, save_secret_bounded,
    PreflightCheckItem, SocialAccountMeta, SocialAdapterError, SocialPreflightOutcome,
    SocialPublishOutcome, SocialPublishRequest, SocialStatusInfo,
};
use crate::x_crypto::{base64_decode, percent_encode};

pub const WECHATMP_STABLE_TOKEN_URL: &str = "https://api.weixin.qq.com/cgi-bin/stable_token";
pub const WECHATMP_UPLOADIMG_URL: &str = "https://api.weixin.qq.com/cgi-bin/media/uploadimg";
pub const WECHATMP_ADD_MATERIAL_URL: &str =
    "https://api.weixin.qq.com/cgi-bin/material/add_material?type=image";
pub const WECHATMP_DRAFT_ADD_URL: &str = "https://api.weixin.qq.com/cgi-bin/draft/add";
pub const WECHATMP_FREEPUBLISH_URL: &str = "https://api.weixin.qq.com/cgi-bin/freepublish/submit";

pub const WEIBO_SHARE_URL: &str = "https://api.weibo.com/2/statuses/share.json";
pub const WEIBO_USER_INFO_URL: &str = "https://api.weibo.com/2/account/get_uid.json";

pub const KUAISHOU_USER_INFO_URL: &str = "https://open.kuaishou.com/openapi/user_info";
pub const KUAISHOU_START_UPLOAD_URL: &str = "https://open.kuaishou.com/openapi/photo/start_upload";
pub const KUAISHOU_PUBLISH_URL: &str = "https://open.kuaishou.com/openapi/photo/publish";

/// Refresh WeChat `stable_token` when fewer than 300 seconds remain.
pub const WECHATMP_TOKEN_REFRESH_MARGIN_SECS: u64 = 300;
const WECHATMP_TITLE_MAX_CHARS: usize = 64;
const WECHATMP_DIGEST_MAX_CHARS: usize = 120;
const WEIBO_API_FOLD_CHARS: usize = 140;
const KUAISHOU_CAPTION_MAX_CHARS: usize = 500;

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

/// Strictly parse an IPv4 or IPv6 address from a WeChat `40164` error message.
/// Never returns raw provider text.
pub fn extract_wechat_40164_ip(errmsg: &str) -> Option<IpAddr> {
    for raw in errmsg.split(|c: char| {
        c.is_whitespace() || matches!(c, ',' | ';' | '"' | '\'' | '(' | ')' | '[' | ']')
    }) {
        let candidate = raw.trim_end_matches('.');
        if let Ok(ip) = candidate.parse::<IpAddr>() {
            return Some(ip);
        }
    }
    None
}

/// Map a WeChat API `errcode` into a safe, secret-free error message.
pub fn map_wechat_errcode(errcode: i64, errmsg: &str) -> SocialAdapterError {
    match errcode {
        40164 => {
            let msg = match extract_wechat_40164_ip(errmsg) {
                Some(ip) => format!(
                    "WeChat MP rejected the request because your egress IP ({ip}) is not on the IP whitelist. Add it in WeChat MP Basic Configuration."
                ),
                None => "WeChat MP rejected the request because your egress IP is not on the IP whitelist. Add it in WeChat MP Basic Configuration.".to_string(),
            };
            SocialAdapterError::new("ip_not_whitelisted", msg)
        }
        40001 | 42001 => SocialAdapterError::new(
            "auth_expired",
            "WeChat MP access token expired. Retry to refresh automatically.",
        ),
        40013 | 40125 => SocialAdapterError::new(
            "auth_failed",
            "WeChat MP rejected your AppID or AppSecret.",
        ),
        45009 => SocialAdapterError::new(
            "rate_limited",
            "WeChat MP API daily quota reached. Try again later.",
        ),
        _ => SocialAdapterError::new(
            "publish_failed",
            format!("WeChat MP API returned error code {errcode}."),
        ),
    }
}

fn escape_html_text(input: &str) -> String {
    input
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn escape_html_attr(input: &str) -> String {
    escape_html_text(input).replace('"', "&quot;")
}

/// Dedicated Markdown -> inline-styled HTML converter for WeChat Official Account.
/// Does NOT modify `html_sanitize.rs`'s allowlist used by WordPress/Ghost.
pub fn wechatmp_markdown_to_inline_html(markdown: &str) -> String {
    let mut options = Options::empty();
    options.insert(Options::ENABLE_STRIKETHROUGH);
    options.insert(Options::ENABLE_TABLES);
    options.insert(Options::ENABLE_TASKLISTS);

    // First sanitize any raw HTML embedded in the markdown source.
    let mut out = String::new();
    let parser = Parser::new_ext(markdown, options);
    for event in parser {
        match event {
            Event::Start(tag) => match tag {
                Tag::Paragraph => out.push_str("<p style=\"margin:0 0 16px 0;font-size:15px;line-height:1.75;color:#222222;\">"),
                Tag::Heading { level, .. } => {
                    let (tag_name, size) = match level {
                        HeadingLevel::H1 => ("h1", "22px"),
                        HeadingLevel::H2 => ("h2", "19px"),
                        HeadingLevel::H3 => ("h3", "17px"),
                        _ => ("h4", "15px"),
                    };
                    out.push_str(&format!(
                        "<{tag_name} style=\"margin:24px 0 12px 0;font-size:{size};font-weight:700;line-height:1.4;color:#111111;\">"
                    ));
                }
                Tag::BlockQuote(_) => out.push_str("<blockquote style=\"margin:16px 0;padding:10px 14px;border-left:3px solid #07c160;background:#f7f8fa;color:#555555;font-size:14px;line-height:1.6;\">"),
                Tag::List(Some(_)) => out.push_str("<ol style=\"margin:0 0 16px 0;padding-left:22px;font-size:15px;line-height:1.75;color:#222222;\">"),
                Tag::List(None) => out.push_str("<ul style=\"margin:0 0 16px 0;padding-left:22px;font-size:15px;line-height:1.75;color:#222222;\">"),
                Tag::Item => out.push_str("<li style=\"margin:0 0 6px 0;\">"),
                Tag::Strong => out.push_str("<strong style=\"font-weight:700;color:#111111;\">"),
                Tag::Emphasis => out.push_str("<em style=\"font-style:italic;\">"),
                Tag::Strikethrough => out.push_str("<del style=\"text-decoration:line-through;color:#888888;\">"),
                Tag::CodeBlock(_) => out.push_str("<pre style=\"margin:16px 0;padding:12px 14px;background:#f4f5f7;border-radius:6px;overflow-x:auto;font-size:13px;line-height:1.5;color:#24292f;\"><code>"),
                Tag::Link { dest_url, .. } => {
                    let href = dest_url.trim();
                    if href.starts_with("https://") || href.starts_with("http://") {
                        out.push_str(&format!(
                            "<a href=\"{}\" style=\"color:#576b95;text-decoration:none;\">",
                            escape_html_attr(href)
                        ));
                    } else {
                        out.push_str("<span style=\"color:#576b95;\">");
                    }
                }
                Tag::Image { dest_url, title, .. } => {
                    let src = dest_url.trim();
                    if src.starts_with("https://") || src.starts_with("http://") {
                        out.push_str(&format!(
                            "<img src=\"{}\" alt=\"{}\" style=\"max-width:100%;height:auto;border-radius:4px;margin:12px 0;\" />",
                            escape_html_attr(src),
                            escape_html_attr(&title)
                        ));
                    }
                }
                _ => {}
            },
            Event::End(tag) => match tag {
                TagEnd::Paragraph => out.push_str("</p>"),
                TagEnd::Heading(level) => {
                    let tag_name = match level {
                        HeadingLevel::H1 => "h1",
                        HeadingLevel::H2 => "h2",
                        HeadingLevel::H3 => "h3",
                        _ => "h4",
                    };
                    out.push_str(&format!("</{tag_name}>"));
                }
                TagEnd::BlockQuote(_) => out.push_str("</blockquote>"),
                TagEnd::List(true) => out.push_str("</ol>"),
                TagEnd::List(false) => out.push_str("</ul>"),
                TagEnd::Item => out.push_str("</li>"),
                TagEnd::Strong => out.push_str("</strong>"),
                TagEnd::Emphasis => out.push_str("</em>"),
                TagEnd::Strikethrough => out.push_str("</del>"),
                TagEnd::CodeBlock => out.push_str("</code></pre>"),
                TagEnd::Link => out.push_str("</a>"),
                _ => {}
            },
            Event::Text(text) => out.push_str(&escape_html_text(&text)),
            Event::Code(code) => out.push_str(&format!(
                "<code style=\"padding:2px 5px;background:#f4f5f7;border-radius:3px;font-size:13px;color:#d63384;\">{}</code>",
                escape_html_text(&code)
            )),
            Event::Html(raw) | Event::InlineHtml(raw) => {
                out.push_str(&sanitize_html(&raw));
            }
            Event::SoftBreak | Event::HardBreak => out.push_str("<br />"),
            Event::Rule => out.push_str("<hr style=\"border:none;border-top:1px solid #e5e7eb;margin:20px 0;\" />"),
            _ => {}
        }
    }
    out
}

/// Format an honest Creator Studio export payload for clipboard handoff.
pub fn format_studio_export_payload(platform: &str, req: &SocialPublishRequest) -> String {
    let body = req.text.trim();
    match platform {
        "wechatmp" => wechatmp_markdown_to_inline_html(body),
        "weibo" => {
            if req.tags.is_empty() {
                body.to_string()
            } else {
                let topics = req
                    .tags
                    .iter()
                    .take(3)
                    .map(|t| format!("#{}#", t.trim().trim_matches('#')))
                    .collect::<Vec<_>>()
                    .join(" ");
                format!("{topics} {body}")
            }
        }
        "kuaishou" => {
            if req.tags.is_empty() {
                body.to_string()
            } else {
                let tags = req
                    .tags
                    .iter()
                    .take(5)
                    .map(|t| format!("#{}", t.trim().trim_matches('#')))
                    .collect::<Vec<_>>()
                    .join(" ");
                format!("{body}\n{tags}")
            }
        }
        _ => {
            if let Some(title) = req.title.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                format!("# {title}\n\n{body}")
            } else {
                body.to_string()
            }
        }
    }
}

fn build_multipart_body(
    boundary: &str,
    field_name: &str,
    filename: &str,
    mime: &str,
    bytes: &[u8],
) -> Vec<u8> {
    let mut body = Vec::with_capacity(bytes.len() + 256);
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"{field_name}\"; filename=\"{filename}\"\r\nContent-Type: {mime}\r\n\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    body
}

/// Obtain a valid WeChat MP `stable_token`, using cached Keychain token when fresh.
pub fn fetch_or_reuse_wechat_token(
    root: &Path,
    meta: &mut SocialAccountMeta,
    keyring: &dyn KeyringStore,
    http: &mut dyn SocialHttpTransport,
    now_secs: u64,
    force_refresh: bool,
) -> Result<String, SocialAdapterError> {
    if !force_refresh {
        if let Some(expires_at) = meta.token_expires_at {
            if expires_at > now_secs.saturating_add(WECHATMP_TOKEN_REFRESH_MARGIN_SECS) {
                if let Some(cached) = load_secret(keyring, "wechatmp", "access")? {
                    let val = cached.expose().trim().to_string();
                    if !val.is_empty() {
                        return Ok(val);
                    }
                }
            }
        }
    }
    let app_id = meta.client_id.clone().ok_or_else(|| {
        SocialAdapterError::new("not_connected", "WeChat MP AppID is missing. Reconnect your account.")
    })?;
    let app_secret = load_secret(keyring, "wechatmp", "client_secret")?.ok_or_else(|| {
        SocialAdapterError::new(
            "not_connected",
            "WeChat MP AppSecret is missing. Reconnect your account.",
        )
    })?;
    let resp = http
        .execute(&SocialHttpRequest {
            method: "POST".into(),
            url: WECHATMP_STABLE_TOKEN_URL.to_string(),
            headers: vec![],
            body: Some(
                json!({
                    "grant_type": "client_credential",
                    "appid": app_id,
                    "secret": app_secret.expose(),
                    "force_refresh": force_refresh,
                })
                .to_string(),
            ),
            form_encoded: false, max_response_bytes: None,
        })
        .map_err(|e| SocialAdapterError::new("network", e.message))?;
    let data = resp.json().unwrap_or(Value::Null);
    if let Some(code) = data.get("errcode").and_then(Value::as_i64) {
        if code != 0 {
            let errmsg = data.get("errmsg").and_then(Value::as_str).unwrap_or("");
            return Err(map_wechat_errcode(code, errmsg));
        }
    }
    if !(200..300).contains(&resp.status) {
        return Err(SocialAdapterError::new(
            "auth_failed",
            "WeChat MP token request failed.",
        ));
    }
    let token = data
        .get("access_token")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .ok_or_else(|| {
            SocialAdapterError::new(
                "invalid_response",
                "WeChat MP did not return an access token.",
            )
        })?;
    let expires_in = data.get("expires_in").and_then(Value::as_u64).unwrap_or(7200);
    save_secret_bounded(keyring, "wechatmp", "access", &token)?;
    meta.token_expires_at = Some(now_secs.saturating_add(expires_in));
    meta.updated_at = rfc3339_now();
    save_meta(root, meta)?;
    Ok(token)
}

fn wechat_upload_bytes(
    url: &str,
    filename: &str,
    mime: &str,
    bytes: &[u8],
    http: &mut dyn SocialHttpTransport,
) -> Result<Value, SocialAdapterError> {
    let boundary = "crevv-wechatmp-boundary-7e3a";
    let body = build_multipart_body(boundary, "media", filename, mime, bytes);
    let resp = http
        .execute_bytes(&SocialHttpBytesRequest {
            method: "POST".into(),
            url: url.to_string(),
            headers: vec![(
                "Content-Type".into(),
                format!("multipart/form-data; boundary={boundary}"),
            )],
            body,
        })
        .map_err(|e| SocialAdapterError::new("network", e.message))?;
    let data = resp.json().unwrap_or(Value::Null);
    if let Some(code) = data.get("errcode").and_then(Value::as_i64) {
        if code != 0 {
            let errmsg = data.get("errmsg").and_then(Value::as_str).unwrap_or("");
            return Err(map_wechat_errcode(code, errmsg));
        }
    }
    if !(200..300).contains(&resp.status) {
        return Err(SocialAdapterError::new(
            "publish_failed",
            "WeChat MP media upload failed.",
        ));
    }
    Ok(data)
}

fn resolve_media_bytes(req: &SocialPublishRequest) -> Option<Vec<u8>> {
    if let Some(ref raw) = req.media_raw_bytes {
        if !raw.is_empty() {
            return Some(raw.clone());
        }
    }
    if let Some(ref b64) = req.media_base64 {
        if let Some(bytes) = base64_decode(b64.trim()) {
            if !bytes.is_empty() {
                return Some(bytes);
            }
        }
    }
    None
}

pub fn connect_pr3a(
    platform: &str,
    params: &Value,
    root: &Path,
    keyring: &dyn KeyringStore,
    http: &mut dyn SocialHttpTransport,
    now_secs: u64,
) -> Result<SocialStatusInfo, SocialAdapterError> {
    let checked_at = rfc3339_now();
    match platform {
        "wechatmp" => {
            let app_id = req_str(params, "app_id")?;
            let app_secret = req_str(params, "app_secret")?;
            let default_author = opt_str(params, "default_author");
            save_secret_bounded(keyring, "wechatmp", "client_secret", &app_secret)?;
            let mut meta = SocialAccountMeta {
                platform: "wechatmp".into(),
                auth_mode: "app_credentials".into(),
                account_id: app_id.clone(),
                handle: default_author
                    .clone()
                    .unwrap_or_else(|| format!("WeChat MP ({app_id})")),
                client_id: Some(app_id.clone()),
                default_author,
                updated_at: checked_at.clone(),
                ..Default::default()
            };
            if let Err(err) =
                fetch_or_reuse_wechat_token(root, &mut meta, keyring, http, now_secs, false)
            {
                delete_secret(keyring, "wechatmp", "client_secret");
                return Err(err);
            }
            Ok(SocialStatusInfo {
                platform: "wechatmp".into(),
                status: "connected".into(),
                handle: Some(meta.handle),
                account_id: Some(meta.account_id),
                auth_mode: Some("app_credentials".into()),
                instance_host: None,
                targets: vec![],
                char_limit: Some(20_000),
                checked_at,
            })
        }
        "weibo" => {
            let client_id = req_str(params, "client_id")?;
            let client_secret = req_str(params, "client_secret")?;
            let redirect_uri = req_str(params, "redirect_uri")?;
            let safe_domain_url = req_str(params, "safe_domain_url")?;
            crevv_adapters::validate_public_url_443(&safe_domain_url, "https").map_err(|_| {
                SocialAdapterError::new(
                    "invalid_url",
                    "Safe Domain URL must be a public HTTPS URL on port 443.",
                )
            })?;
            let code = req_str(params, "code")?;
            let cfg = static_oauth2_provider_config("weibo").unwrap();
            let token = exchange_manual_oauth2_code(
                &cfg,
                &client_id,
                &client_secret,
                &redirect_uri,
                &code,
                now_secs,
                keyring,
                http,
            )?;
            let uid = http
                .execute(&SocialHttpRequest {
                    method: "GET".into(),
                    url: format!(
                        "{WEIBO_USER_INFO_URL}?access_token={}",
                        percent_encode(&token.access_token)
                    ),
                    headers: vec![],
                    body: None,
                    form_encoded: false, max_response_bytes: None,
                })
                .ok()
                .and_then(|r| if r.status == 200 { r.json() } else { None })
                .and_then(|v| v.get("uid").and_then(Value::as_u64))
                .map(|n| n.to_string())
                .unwrap_or_else(|| client_id.clone());
            let handle = format!("weibo:{uid}");
            let meta = SocialAccountMeta {
                platform: "weibo".into(),
                auth_mode: "oauth2".into(),
                account_id: uid.clone(),
                handle: handle.clone(),
                client_id: Some(client_id),
                safe_domain_url: Some(safe_domain_url),
                token_expires_at: token.expires_at,
                updated_at: checked_at.clone(),
                ..Default::default()
            };
            save_meta(root, &meta)?;
            Ok(SocialStatusInfo {
                platform: "weibo".into(),
                status: "connected".into(),
                handle: Some(handle),
                account_id: Some(uid),
                auth_mode: Some("oauth2".into()),
                instance_host: None,
                targets: vec![],
                char_limit: Some(WEIBO_API_FOLD_CHARS),
                checked_at,
            })
        }
        "kuaishou" => {
            let app_id = params
                .get("app_id")
                .or_else(|| params.get("client_id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .ok_or_else(|| SocialAdapterError::new("invalid_params", "app_id is required."))?;
            let app_secret = params
                .get("app_secret")
                .or_else(|| params.get("client_secret"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .ok_or_else(|| {
                    SocialAdapterError::new("invalid_params", "app_secret is required.")
                })?;
            let redirect_uri = req_str(params, "redirect_uri")?;
            let code = req_str(params, "code")?;
            let cfg = static_oauth2_provider_config("kuaishou").unwrap();
            let token = exchange_manual_oauth2_code(
                &cfg,
                &app_id,
                &app_secret,
                &redirect_uri,
                &code,
                now_secs,
                keyring,
                http,
            )?;
            let name = http
                .execute(&SocialHttpRequest {
                    method: "GET".into(),
                    url: format!(
                        "{KUAISHOU_USER_INFO_URL}?app_id={}&access_token={}",
                        percent_encode(&app_id),
                        percent_encode(&token.access_token)
                    ),
                    headers: vec![],
                    body: None,
                    form_encoded: false, max_response_bytes: None,
                })
                .ok()
                .and_then(|r| if r.status == 200 { r.json() } else { None })
                .and_then(|v| {
                    v.pointer("/user_info/name")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
                .unwrap_or_else(|| format!("kuaishou:{app_id}"));
            let meta = SocialAccountMeta {
                platform: "kuaishou".into(),
                auth_mode: "oauth2".into(),
                account_id: app_id.clone(),
                handle: name.clone(),
                client_id: Some(app_id.clone()),
                token_expires_at: token.expires_at,
                updated_at: checked_at.clone(),
                ..Default::default()
            };
            save_meta(root, &meta)?;
            Ok(SocialStatusInfo {
                platform: "kuaishou".into(),
                status: "connected".into(),
                handle: Some(name),
                account_id: Some(app_id),
                auth_mode: Some("oauth2".into()),
                instance_host: None,
                targets: vec![],
                char_limit: Some(KUAISHOU_CAPTION_MAX_CHARS),
                checked_at,
            })
        }
        _ => Err(SocialAdapterError::new(
            "platform_unsupported",
            "This platform is not supported by Batch-3 PR-3a.",
        )),
    }
}

pub fn status_pr3a(
    platform: &str,
    root: &Path,
    keyring: &dyn KeyringStore,
    _now_secs: u64,
) -> Result<SocialStatusInfo, SocialAdapterError> {
    let checked_at = rfc3339_now();
    let Some(meta) = load_meta(root, platform)? else {
        return Ok(SocialStatusInfo::disconnected(platform, checked_at));
    };
    let slot = match (platform, meta.auth_mode.as_str()) {
        ("wechatmp", "app_credentials") => "client_secret",
        ("weibo", "oauth2") | ("kuaishou", "oauth2") => "access",
        _ => return Ok(SocialStatusInfo::disconnected(platform, checked_at)),
    };
    if load_secret(keyring, platform, slot)?.is_none() {
        return Ok(SocialStatusInfo::disconnected(platform, checked_at));
    }
    Ok(SocialStatusInfo {
        platform: platform.to_string(),
        status: "connected".into(),
        handle: Some(meta.handle),
        account_id: Some(meta.account_id),
        auth_mode: Some(meta.auth_mode),
        instance_host: meta.instance_host,
        targets: meta.targets,
        char_limit: meta.char_limit,
        checked_at,
    })
}

pub fn disconnect_pr3a(platform: &str, root: &Path, keyring: &dyn KeyringStore) {
    for slot in ["access", "refresh", "client_secret"] {
        delete_secret(keyring, platform, slot);
    }
    delete_meta(root, platform);
}

pub fn preflight_pr3a(
    platform: &str,
    req: &SocialPublishRequest,
    meta: Option<&SocialAccountMeta>,
) -> SocialPreflightOutcome {
    let mut checks = Vec::new();
    let text = req.text.trim();
    let chars = text.chars().count();
    let bytes = text.len();
    let is_export = meta.is_some_and(|m| m.auth_mode == "import_only") || req.publish_mode == "export";

    let limit = match platform {
        "wechatmp" => 20_000,
        "weibo" => {
            if is_export {
                2000
            } else {
                WEIBO_API_FOLD_CHARS
            }
        }
        "kuaishou" => KUAISHOU_CAPTION_MAX_CHARS,
        _ => 2000,
    };

    if text.is_empty() {
        checks.push(PreflightCheckItem {
            id: "empty_text".into(),
            ok: false,
            level: "block".into(),
            message: "Post body cannot be empty.".into(),
            detail: None,
        });
    }

    if chars > limit {
        let level = if platform == "weibo" && !is_export {
            "warn"
        } else {
            "block"
        };
        checks.push(PreflightCheckItem {
            id: format!("{platform}_length_limit"),
            ok: level != "block",
            level: level.into(),
            message: if platform == "weibo" {
                format!(
                    "Weibo API statuses/share.json folds or rejects posts over {WEIBO_API_FOLD_CHARS} chars (got {chars})."
                )
            } else {
                format!("Exceeds {platform} limit: {chars} / {limit} chars.")
            },
            detail: Some("length_exceeded".into()),
        });
    } else {
        checks.push(PreflightCheckItem {
            id: format!("{platform}_length_limit"),
            ok: true,
            level: "pass".into(),
            message: format!("Length OK ({chars} / {limit} chars)."),
            detail: None,
        });
    }

    let title = req.title.as_deref().map(str::trim).unwrap_or("");
    match platform {
        "wechatmp" => {
            if title.is_empty() {
                checks.push(PreflightCheckItem {
                    id: "wechatmp_title_required".into(),
                    ok: false,
                    level: "block".into(),
                    message: "WeChat Official Account articles require a title.".into(),
                    detail: Some("title_required".into()),
                });
            } else if title.chars().count() > WECHATMP_TITLE_MAX_CHARS {
                checks.push(PreflightCheckItem {
                    id: "wechatmp_title_64".into(),
                    ok: false,
                    level: "block".into(),
                    message: format!(
                        "WeChat MP title must be <= {WECHATMP_TITLE_MAX_CHARS} chars (got {}).",
                        title.chars().count()
                    ),
                    detail: Some("title_too_long".into()),
                });
            }
            if let Some(digest) = req.digest.as_deref().map(str::trim) {
                if digest.chars().count() > WECHATMP_DIGEST_MAX_CHARS {
                    checks.push(PreflightCheckItem {
                        id: "wechatmp_digest_120".into(),
                        ok: true,
                        level: "warn".into(),
                        message: format!(
                            "Digest exceeds {WECHATMP_DIGEST_MAX_CHARS} chars and will be truncated in WeChat chat cards."
                        ),
                        detail: Some("digest_long".into()),
                    });
                }
            }
            if !is_export && resolve_media_bytes(req).is_none() {
                checks.push(PreflightCheckItem {
                    id: "wechatmp_cover_required".into(),
                    ok: false,
                    level: "block".into(),
                    message: "WeChat MP Draft Box requires a cover image (thumb_media_id).".into(),
                    detail: Some("media_required".into()),
                });
            }
        }
        "weibo" => {
            if req.tags.len() > 3 {
                checks.push(PreflightCheckItem {
                    id: "weibo_max_3_tags".into(),
                    ok: true,
                    level: "warn".into(),
                    message: "Keep Weibo #Topic# tags to 3 or fewer for cleaner feed placement.".into(),
                    detail: Some("too_many_tags".into()),
                });
            }
            if !is_export {
                let has_safe_domain = meta
                    .and_then(|m| m.safe_domain_url.as_deref())
                    .map(|u| !u.trim().is_empty())
                    .unwrap_or(false);
                if !has_safe_domain {
                    checks.push(PreflightCheckItem {
                        id: "weibo_safe_domain_url".into(),
                        ok: false,
                        level: "block".into(),
                        message: "Weibo API statuses/share.json requires a configured Safe Domain URL.".into(),
                        detail: Some("safe_domain_required".into()),
                    });
                } else if !text.contains("https://") && !text.contains("http://") {
                    checks.push(PreflightCheckItem {
                        id: "weibo_safe_domain_append".into(),
                        ok: true,
                        level: "warn".into(),
                        message: "Your configured Safe Domain URL will be appended to satisfy Weibo statuses/share.json.".into(),
                        detail: Some("safe_domain_appended".into()),
                    });
                }
            }
        }
        "kuaishou" => {
            if req.tags.len() > 5 {
                checks.push(PreflightCheckItem {
                    id: "kuaishou_max_5_tags".into(),
                    ok: true,
                    level: "warn".into(),
                    message: "Kuaishou recommends at most 5 #hashtags per video.".into(),
                    detail: Some("too_many_tags".into()),
                });
            }
            if !is_export && resolve_media_bytes(req).is_none() {
                checks.push(PreflightCheckItem {
                    id: "kuaishou_video_required".into(),
                    ok: false,
                    level: "block".into(),
                    message: "Attach a local video file before publishing to Kuaishou.".into(),
                    detail: Some("media_required".into()),
                });
            }
        }
        _ => {}
    }

    let ai_disclosure_hint =
        evaluate_ai_disclosure_hint(platform, req.ai_media_kind, req.ai_disclosure_selected);
    let ok = checks.iter().all(|c| c.level != "block");
    SocialPreflightOutcome {
        ok,
        checks,
        measured: chars,
        limit,
        length_unit: "chars".into(),
        bytes,
        byte_limit: 0,
        ai_disclosure_hint,
    }
}

pub fn publish_pr3a(
    platform: &str,
    req: &SocialPublishRequest,
    root: &Path,
    keyring: &dyn KeyringStore,
    http: &mut dyn SocialHttpTransport,
    now_secs: u64,
) -> Result<SocialPublishOutcome, SocialAdapterError> {
    let mut meta = load_meta(root, platform)?
        .ok_or_else(|| SocialAdapterError::new("not_connected", "Connect this platform first."))?;

    match platform {
        "wechatmp" => {
            let cover_bytes = resolve_media_bytes(req).ok_or_else(|| {
                SocialAdapterError::new(
                    "media_required",
                    "WeChat MP Draft Box requires a cover image.",
                )
            })?;
            let filename = req
                .media_filename
                .as_deref()
                .unwrap_or("cover.jpg");
            let mime = req.media_mime.as_deref().unwrap_or("image/jpeg");
            let content_html = wechatmp_markdown_to_inline_html(&req.text);
            let title = req.title.clone().unwrap_or_default();
            let author = meta.default_author.clone().unwrap_or_default();
            let digest = req.digest.clone().unwrap_or_else(|| {
                req.text
                    .chars()
                    .take(WECHATMP_DIGEST_MAX_CHARS)
                    .collect::<String>()
            });
            let source_url = req.content_source_url.clone().unwrap_or_default();

            let mut access_token =
                fetch_or_reuse_wechat_token(root, &mut meta, keyring, http, now_secs, false)?;

            // Upload permanent cover image for thumb_media_id (retry once on 40001/42001).
            let add_mat_res = wechat_upload_bytes(
                &format!(
                    "{WECHATMP_ADD_MATERIAL_URL}&access_token={}",
                    percent_encode(&access_token)
                ),
                filename,
                mime,
                &cover_bytes,
                http,
            );
            let mat_json = match add_mat_res {
                Ok(v) => v,
                Err(err) if err.kind == "auth_expired" => {
                    access_token = fetch_or_reuse_wechat_token(
                        root, &mut meta, keyring, http, now_secs, true,
                    )?;
                    wechat_upload_bytes(
                        &format!(
                            "{WECHATMP_ADD_MATERIAL_URL}&access_token={}",
                            percent_encode(&access_token)
                        ),
                        filename,
                        mime,
                        &cover_bytes,
                        http,
                    )?
                }
                Err(err) => return Err(err),
            };
            let thumb_media_id = mat_json
                .get("media_id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    SocialAdapterError::new(
                        "invalid_response",
                        "WeChat MP did not return a cover media_id.",
                    )
                })?
                .to_string();

            // Create Draft Box article.
            let draft_resp = http
                .execute(&SocialHttpRequest {
                    method: "POST".into(),
                    url: format!(
                        "{WECHATMP_DRAFT_ADD_URL}?access_token={}",
                        percent_encode(&access_token)
                    ),
                    headers: vec![],
                    body: Some(
                        json!({
                            "articles": [{
                                "title": title,
                                "author": author,
                                "digest": digest,
                                "content": content_html,
                                "content_source_url": source_url,
                                "thumb_media_id": thumb_media_id,
                                "need_open_comment": 0,
                                "only_fans_can_comment": 0
                            }]
                        })
                        .to_string(),
                    ),
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|e| SocialAdapterError::unknown(e.message))?;
            let draft_json = draft_resp.json().unwrap_or(Value::Null);
            if let Some(code) = draft_json.get("errcode").and_then(Value::as_i64) {
                if code != 0 {
                    let errmsg = draft_json.get("errmsg").and_then(Value::as_str).unwrap_or("");
                    return Err(map_wechat_errcode(code, errmsg));
                }
            }
            let draft_media_id = draft_json
                .get("media_id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    SocialAdapterError::new(
                        "invalid_response",
                        "WeChat MP draft/add did not return a media_id.",
                    )
                })?
                .to_string();

            if req.publish_mode == "publish" {
                let pub_resp = http
                    .execute(&SocialHttpRequest {
                        method: "POST".into(),
                        url: format!(
                            "{WECHATMP_FREEPUBLISH_URL}?access_token={}",
                            percent_encode(&access_token)
                        ),
                        headers: vec![],
                        body: Some(json!({ "media_id": draft_media_id }).to_string()),
                        form_encoded: false, max_response_bytes: None,
                    })
                    .map_err(|e| SocialAdapterError::unknown(e.message))?;
                let pub_json = pub_resp.json().unwrap_or(Value::Null);
                if let Some(code) = pub_json.get("errcode").and_then(Value::as_i64) {
                    if code != 0 {
                        let errmsg = pub_json.get("errmsg").and_then(Value::as_str).unwrap_or("");
                        return Err(map_wechat_errcode(code, errmsg));
                    }
                }
                let publish_id = pub_json
                    .get("publish_id")
                    .and_then(Value::as_u64)
                    .map(|n| n.to_string())
                    .or_else(|| {
                        pub_json
                            .get("publish_id")
                            .and_then(Value::as_str)
                            .map(str::to_string)
                    })
                    .unwrap_or(draft_media_id);
                Ok(SocialPublishOutcome {
                    external_id: publish_id,
                    url: None,
                    handle: Some(meta.handle),
                    publish_mode: "publish".into(),
                })
            } else {
                Ok(SocialPublishOutcome {
                    external_id: draft_media_id,
                    url: None,
                    handle: Some(meta.handle),
                    publish_mode: "draft".into(),
                })
            }
        }
        "weibo" => {
            let token = load_secret(keyring, "weibo", "access")?
                .ok_or_else(|| SocialAdapterError::new("not_connected", "Weibo OAuth token is missing."))?;
            let safe_domain = meta.safe_domain_url.clone().unwrap_or_default();
            if safe_domain.trim().is_empty() {
                return Err(SocialAdapterError::new(
                    "safe_domain_required",
                    "Weibo API statuses/share.json requires a configured Safe Domain URL.",
                ));
            }
            let status_text = if req.text.contains("https://") || req.text.contains("http://") {
                req.text.trim().to_string()
            } else {
                format!("{} {}", req.text.trim(), safe_domain.trim())
            };
            let form = format!(
                "access_token={}&status={}",
                percent_encode(token.expose()),
                percent_encode(&status_text)
            );
            let resp = http
                .execute(&SocialHttpRequest {
                    method: "POST".into(),
                    url: WEIBO_SHARE_URL.to_string(),
                    headers: vec![],
                    body: Some(form),
                    form_encoded: true, max_response_bytes: None,
                })
                .map_err(|e| SocialAdapterError::unknown(e.message))?;
            if !(200..300).contains(&resp.status) {
                return Err(SocialAdapterError::new(
                    "publish_failed",
                    "Weibo rejected the statuses/share.json request. Verify your Safe Domain URL and token.",
                ));
            }
            let data = resp.json().unwrap_or(Value::Null);
            let id_str = data
                .get("idstr")
                .and_then(Value::as_str)
                .map(str::to_string)
                .or_else(|| data.get("id").and_then(Value::as_u64).map(|n| n.to_string()))
                .unwrap_or_else(|| "posted".to_string());
            Ok(SocialPublishOutcome {
                external_id: id_str,
                url: Some("https://weibo.com/".to_string()),
                handle: Some(meta.handle),
                publish_mode: "publish".into(),
            })
        }
        "kuaishou" => {
            let app_id = meta.client_id.clone().ok_or_else(|| {
                SocialAdapterError::new("not_connected", "Kuaishou app_id is missing.")
            })?;
            let token = load_secret(keyring, "kuaishou", "access")?
                .ok_or_else(|| SocialAdapterError::new("not_connected", "Kuaishou OAuth token is missing."))?;
            let video_bytes = resolve_media_bytes(req).ok_or_else(|| {
                SocialAdapterError::new(
                    "media_required",
                    "Attach a local video file before publishing to Kuaishou.",
                )
            })?;

            // Step 1: start_upload
            let start_resp = http
                .execute(&SocialHttpRequest {
                    method: "POST".into(),
                    url: format!(
                        "{KUAISHOU_START_UPLOAD_URL}?app_id={}&access_token={}",
                        percent_encode(&app_id),
                        percent_encode(token.expose())
                    ),
                    headers: vec![],
                    body: Some("{}".into()),
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|e| SocialAdapterError::new("network", e.message))?;
            let start_json = start_resp.json().unwrap_or(Value::Null);
            if !(200..300).contains(&start_resp.status)
                || start_json.get("result").and_then(Value::as_i64).unwrap_or(1) != 1
            {
                return Err(SocialAdapterError::new(
                    "publish_failed",
                    "Kuaishou start_upload failed. Verify your app review status and token.",
                ));
            }
            let upload_token = start_json
                .get("upload_token")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    SocialAdapterError::new(
                        "invalid_response",
                        "Kuaishou did not return an upload_token.",
                    )
                })?
                .to_string();
            let raw_endpoint = start_json
                .get("endpoint")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    SocialAdapterError::new(
                        "invalid_response",
                        "Kuaishou did not return an upload endpoint.",
                    )
                })?;

            // SSRF guard: validate dynamically returned upload endpoint strictly.
            let candidate_url = if raw_endpoint.contains("://") {
                raw_endpoint.to_string()
            } else {
                format!("https://{raw_endpoint}")
            };
            crevv_adapters::validate_public_url_443(&candidate_url, "https").map_err(|_| {
                SocialAdapterError::new(
                    "invalid_url",
                    "Kuaishou returned an unsafe upload endpoint.",
                )
            })?;
            let upload_url = format!(
                "{}/api/upload?upload_token={}",
                candidate_url.trim_end_matches('/'),
                percent_encode(&upload_token)
            );

            // Step 2: upload raw video bytes
            let mime = req.media_mime.as_deref().unwrap_or("video/mp4");
            let upload_resp = http
                .execute_bytes(&SocialHttpBytesRequest {
                    method: "POST".into(),
                    url: upload_url,
                    headers: vec![("Content-Type".into(), mime.to_string())],
                    body: video_bytes,
                })
                .map_err(|e| SocialAdapterError::unknown(e.message))?;
            if !(200..300).contains(&upload_resp.status) {
                return Err(SocialAdapterError::new(
                    "publish_failed",
                    "Kuaishou video upload failed.",
                ));
            }

            // Step 3: photo/publish
            let pub_resp = http
                .execute(&SocialHttpRequest {
                    method: "POST".into(),
                    url: format!(
                        "{KUAISHOU_PUBLISH_URL}?app_id={}&access_token={}&upload_token={}",
                        percent_encode(&app_id),
                        percent_encode(token.expose()),
                        percent_encode(&upload_token)
                    ),
                    headers: vec![],
                    body: Some(json!({ "caption": req.text.trim() }).to_string()),
                    form_encoded: false, max_response_bytes: None,
                })
                .map_err(|e| SocialAdapterError::unknown(e.message))?;
            let pub_json = pub_resp.json().unwrap_or(Value::Null);
            if !(200..300).contains(&pub_resp.status)
                || pub_json.get("result").and_then(Value::as_i64).unwrap_or(1) != 1
            {
                return Err(SocialAdapterError::new(
                    "publish_failed",
                    "Kuaishou photo/publish failed.",
                ));
            }
            let photo_id = pub_json
                .pointer("/video_info/photo_id")
                .and_then(Value::as_str)
                .unwrap_or("published")
                .to_string();
            Ok(SocialPublishOutcome {
                external_id: photo_id,
                url: Some("https://cp.kuaishou.com/article/publish/video".to_string()),
                handle: Some(meta.handle),
                publish_mode: "publish".into(),
            })
        }
        _ => Err(SocialAdapterError::new(
            "platform_unsupported",
            "This platform is not supported by Batch-3 PR-3a.",
        )),
    }
}

/// Helper for uploading an inline body image to WeChat MP `media/uploadimg`.
pub fn wechatmp_upload_inline_image(
    access_token: &str,
    filename: &str,
    mime: &str,
    bytes: &[u8],
    http: &mut dyn SocialHttpTransport,
) -> Result<String, SocialAdapterError> {
    let data = wechat_upload_bytes(
        &format!(
            "{WECHATMP_UPLOADIMG_URL}?access_token={}",
            percent_encode(access_token)
        ),
        filename,
        mime,
        bytes,
        http,
    )?;
    data.get("url")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .ok_or_else(|| {
            SocialAdapterError::new("invalid_response", "WeChat MP uploadimg did not return a URL.")
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keyring::{KeyringError, SecretString};
    use crate::social::http::{SocialHttpError, SocialHttpResponse};
    use crate::social::platforms::{connect_platform, disconnect_platform, status_platform};
    use std::collections::{HashMap, VecDeque};
    use std::sync::Mutex;
    use tempfile::tempdir;

    struct MemKeyring(Mutex<HashMap<String, String>>);
    impl MemKeyring {
        fn new() -> Self {
            Self(Mutex::new(HashMap::new()))
        }
    }
    impl KeyringStore for MemKeyring {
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

    struct MockHttp {
        responses: VecDeque<SocialHttpResponse>,
        seen_urls: Vec<String>,
        seen_bytes_urls: Vec<String>,
    }
    impl MockHttp {
        fn new(responses: Vec<(u16, &str)>) -> Self {
            Self {
                responses: responses
                    .into_iter()
                    .map(|(status, body)| SocialHttpResponse {
                        status,
                        body: body.to_string(),
                    })
                    .collect(),
                seen_urls: Vec::new(),
                seen_bytes_urls: Vec::new(),
            }
        }
    }
    impl SocialHttpTransport for MockHttp {
        fn execute(&mut self, req: &SocialHttpRequest) -> Result<SocialHttpResponse, SocialHttpError> {
            self.seen_urls.push(req.url.clone());
            self.responses.pop_front().ok_or(SocialHttpError {
                kind: crate::social::http::SocialHttpErrorKind::Network,
                message: "unexpected request",
            })
        }
        fn execute_bytes(
            &mut self,
            req: &SocialHttpBytesRequest,
        ) -> Result<SocialHttpResponse, SocialHttpError> {
            self.seen_bytes_urls.push(req.url.clone());
            self.responses.pop_front().ok_or(SocialHttpError {
                kind: crate::social::http::SocialHttpErrorKind::Network,
                message: "unexpected bytes request",
            })
        }
    }

    #[test]
    fn wechat_40164_ip_extraction_is_strict_and_hides_raw_errmsg() {
        let err = map_wechat_errcode(
            40164,
            "invalid ip 203.0.113.42 ipv6 ::ffff:203.0.113.42, not in whitelist rid: abc",
        );
        assert_eq!(err.kind, "ip_not_whitelisted");
        assert!(err.message.contains("203.0.113.42"));
        assert!(!err.message.contains("rid: abc"));

        let v6 = extract_wechat_40164_ip("invalid ip 2001:db8::1, not in whitelist");
        assert_eq!(v6, "2001:db8::1".parse::<IpAddr>().ok());
        assert_eq!(extract_wechat_40164_ip("no ip here"), None);
    }

    #[test]
    fn wechatmp_markdown_to_inline_html_styles_and_sanitizes() {
        let md = "## Heading\n\nHello **world** with `code`.\n\n<script>alert(1)</script>";
        let html = wechatmp_markdown_to_inline_html(md);
        assert!(html.contains("<h2 style=\""));
        assert!(html.contains("<p style=\""));
        assert!(html.contains("<strong style=\""));
        assert!(html.contains("<code style=\""));
        assert!(!html.contains("<script"));
    }

    #[test]
    fn wechatmp_token_cache_media_upload_draft_and_freepublish() {
        let tmp = tempdir().unwrap();
        let keyring = MemKeyring::new();
        let mut http = MockHttp::new(vec![
            (200, r#"{"access_token":"wx_tok_1","expires_in":7200}"#),
            (200, r#"{"url":"https://mmbiz.qpic.cn/img.jpg"}"#),
            (200, r#"{"media_id":"thumb_123"}"#),
            (200, r#"{"media_id":"draft_456"}"#),
            (200, r#"{"media_id":"thumb_789"}"#),
            (200, r#"{"media_id":"draft_999"}"#),
            (200, r#"{"errcode":0,"publish_id":"pub_111"}"#),
        ]);

        let status = connect_platform(
            "wechatmp",
            &json!({ "app_id": "wx123", "app_secret": "sec_abc", "default_author": "Studio" }),
            tmp.path(),
            &keyring,
            &mut http,
            1000,
        )
        .unwrap();
        assert_eq!(status.status, "connected");
        assert_eq!(http.seen_urls.len(), 1);

        // uploadimg helper
        let img_url = wechatmp_upload_inline_image("wx_tok_1", "a.jpg", "image/jpeg", b"img", &mut http).unwrap();
        assert_eq!(img_url, "https://mmbiz.qpic.cn/img.jpg");

        // Draft publish reuses cached token (still only 1 stable_token call)
        let req = SocialPublishRequest {
            text: "Body text".into(),
            title: Some("Title".into()),
            publish_mode: "draft".into(),
            media_raw_bytes: Some(vec![1, 2, 3]),
            ..Default::default()
        };
        let out = publish_pr3a("wechatmp", &req, tmp.path(), &keyring, &mut http, 1100).unwrap();
        assert_eq!(out.external_id, "draft_456");
        assert_eq!(out.publish_mode, "draft");

        // FreePublish submit
        let mut pub_req = req;
        pub_req.publish_mode = "publish".into();
        let pub_out = publish_pr3a("wechatmp", &pub_req, tmp.path(), &keyring, &mut http, 1200).unwrap();
        assert_eq!(pub_out.external_id, "pub_111");
        assert_eq!(pub_out.publish_mode, "publish");

        // Only 1 stable_token request happened across connect + draft + publish!
        assert_eq!(
            http.seen_urls
                .iter()
                .filter(|u| u.contains("stable_token"))
                .count(),
            1
        );
    }

    #[test]
    fn weibo_manual_oauth2_preflight_and_share_json() {
        let tmp = tempdir().unwrap();
        let keyring = MemKeyring::new();
        let mut http = MockHttp::new(vec![
            (200, r#"{"access_token":"wb_tok","expires_in":3600}"#),
            (200, r#"{"uid":987654}"#),
            (200, r#"{"idstr":"500123"}"#),
        ]);

        let st = connect_platform(
            "weibo",
            &json!({
                "client_id": "wb_key",
                "client_secret": "wb_sec",
                "redirect_uri": "https://example.com/wb-cb",
                "safe_domain_url": "https://example.com/",
                "code": "auth_code_1"
            }),
            tmp.path(),
            &keyring,
            &mut http,
            1000,
        )
        .unwrap();
        assert_eq!(st.account_id.as_deref(), Some("987654"));

        let meta = load_meta(tmp.path(), "weibo").unwrap().unwrap();
        let long_req = SocialPublishRequest {
            text: "a".repeat(160),
            publish_mode: "publish".into(),
            ..Default::default()
        };
        let pf = preflight_pr3a("weibo", &long_req, Some(&meta));
        assert!(pf.checks.iter().any(|c| c.id == "weibo_length_limit" && c.level == "warn"));

        let out = publish_pr3a("weibo", &long_req, tmp.path(), &keyring, &mut http, 1005).unwrap();
        assert_eq!(out.external_id, "500123");
    }

    #[test]
    fn kuaishou_ssrf_guard_blocks_private_upload_endpoint() {
        let tmp = tempdir().unwrap();
        let keyring = MemKeyring::new();
        let mut http = MockHttp::new(vec![
            (200, r#"{"access_token":"ks_tok","expires_in":3600}"#),
            (200, r#"{"result":1,"user_info":{"name":"KS Creator"}}"#),
            (200, r#"{"result":1,"upload_token":"up_1","endpoint":"127.0.0.1"}"#),
        ]);

        connect_platform(
            "kuaishou",
            &json!({
                "app_id": "ks_app",
                "app_secret": "ks_sec",
                "redirect_uri": "https://example.com/ks-cb",
                "code": "ks_code"
            }),
            tmp.path(),
            &keyring,
            &mut http,
            1000,
        )
        .unwrap();

        let req = SocialPublishRequest {
            text: "Caption".into(),
            publish_mode: "publish".into(),
            media_raw_bytes: Some(vec![0, 1, 2, 3]),
            ..Default::default()
        };
        let err = publish_pr3a("kuaishou", &req, tmp.path(), &keyring, &mut http, 1010).unwrap_err();
        assert_eq!(err.kind, "invalid_url");
        assert!(http.seen_bytes_urls.is_empty());
    }

    #[test]
    fn kuaishou_full_upload_and_publish_flow() {
        let tmp = tempdir().unwrap();
        let keyring = MemKeyring::new();
        let mut http = MockHttp::new(vec![
            (200, r#"{"access_token":"ks_tok","expires_in":3600}"#),
            (200, r#"{"result":1,"user_info":{"name":"KS Creator"}}"#),
            (200, r#"{"result":1,"upload_token":"up_ok","endpoint":"upload.kuaishouzt.com"}"#),
            (200, r#"{"result":1}"#),
            (200, r#"{"result":1,"video_info":{"photo_id":"p_999"}}"#),
        ]);

        connect_platform(
            "kuaishou",
            &json!({
                "app_id": "ks_app",
                "app_secret": "ks_sec",
                "redirect_uri": "https://example.com/ks-cb",
                "code": "ks_code"
            }),
            tmp.path(),
            &keyring,
            &mut http,
            1000,
        )
        .unwrap();

        let req = SocialPublishRequest {
            text: "Hello Kuaishou".into(),
            publish_mode: "publish".into(),
            media_raw_bytes: Some(vec![0, 1, 2, 3]),
            ..Default::default()
        };
        let out = publish_pr3a("kuaishou", &req, tmp.path(), &keyring, &mut http, 1010).unwrap();
        assert_eq!(out.external_id, "p_999");
        assert_eq!(http.seen_bytes_urls.len(), 1);
    }

    #[test]
    fn import_only_connect_status_disconnect_without_keychain_secret() {
        let tmp = tempdir().unwrap();
        let keyring = MemKeyring::new();
        let mut http = MockHttp::new(vec![]);

        for pid in ["wechatmp", "weibo", "kuaishou", "medium", "reddit"] {
            let st = connect_platform(
                pid,
                &json!({ "auth_mode": "import_only" }),
                tmp.path(),
                &keyring,
                &mut http,
                1000,
            )
            .unwrap();
            assert_eq!(st.status, "connected");
            assert_eq!(st.auth_mode.as_deref(), Some("import_only"));
            assert_eq!(st.handle.as_deref(), Some("Creator Studio Export"));

            let checked = status_platform(pid, tmp.path(), &keyring, false, &mut http, 1001).unwrap();
            assert_eq!(checked.status, "connected");
            assert_eq!(checked.auth_mode.as_deref(), Some("import_only"));
            assert!(keyring.0.lock().unwrap().is_empty(), "must write zero secrets for {pid}");

            disconnect_platform(pid, tmp.path(), &keyring);
            let after = status_platform(pid, tmp.path(), &keyring, false, &mut http, 1002).unwrap();
            assert_eq!(after.status, "disconnected");
        }
    }
}
