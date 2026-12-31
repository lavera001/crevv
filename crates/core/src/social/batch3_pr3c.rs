//! Batch-3 PR-3c platform adapters (4 platforms):
//! RedNote (`rednote`), WeChat Channels (`wechat`), Zhihu (`zhihu`),
//! and Ximalaya (`ximalaya`).
//!
//! All 4 platforms have no public personal publishing API and operate solely
//! in `import_only` (Creator Studio Export) mode with zero OS Keychain secrets
//! required.

use std::path::Path;

use serde_json::Value;

use crate::adapter_config::rfc3339_now;
use crate::keyring::KeyringStore;
use crate::platform_registry::evaluate_ai_disclosure_hint;
use crate::social::http::SocialHttpTransport;
use crate::social::{
    delete_meta, load_meta, PreflightCheckItem, SocialAccountMeta, SocialAdapterError,
    SocialPreflightOutcome, SocialPublishOutcome, SocialPublishRequest, SocialStatusInfo,
};

const REDNOTE_TITLE_MAX_CHARS: usize = 20;
const REDNOTE_BODY_MAX_CHARS: usize = 1000;
const REDNOTE_MAX_TAGS: usize = 10;

const WECHAT_SHORT_TITLE_MIN_CHARS: usize = 6;
const WECHAT_SHORT_TITLE_MAX_CHARS: usize = 16;
const WECHAT_CAPTION_MAX_CHARS: usize = 1000;
const WECHAT_MAX_TAGS: usize = 5;

const ZHIHU_TITLE_MAX_CHARS: usize = 100;
const ZHIHU_BODY_MAX_CHARS: usize = 50_000;
const ZHIHU_MAX_TAGS: usize = 5;

const XIMALAYA_TITLE_MAX_CHARS: usize = 40;
const XIMALAYA_NOTES_MAX_CHARS: usize = 5000;
const XIMALAYA_MAX_TAGS: usize = 5;

fn contains_external_url(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("http://") || lower.contains("https://")
}

fn contains_non_oa_external_url(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    for part in lower.split_whitespace() {
        let cleaned = part.trim_matches(|c: char| matches!(c, '(' | ')' | '[' | ']' | '<' | '>' | ',' | '.' | ';' | '"' | '\''));
        if let Some(rest) = cleaned
            .strip_prefix("https://")
            .or_else(|| cleaned.strip_prefix("http://"))
        {
            let host = rest.split(['/', '?', '#']).next().unwrap_or("");
            if !host.eq_ignore_ascii_case("mp.weixin.qq.com") {
                return true;
            }
        }
    }
    false
}

fn contains_contact_solicitation(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("wechat:")
        || lower.contains("weixin:")
        || lower.contains("wx:")
        || text.contains("\u{5fae}\u{4fe1}\u{53f7}")
        || text.contains("\u{52a0}\u{5fae}\u{4fe1}")
        || text.contains("\u{52a0}V")
}

fn clean_tags(tags: &[String], max: usize) -> Vec<String> {
    tags.iter()
        .take(max)
        .map(|t| t.trim().trim_start_matches('#').to_string())
        .filter(|t| !t.is_empty())
        .collect()
}

/// Format an honest Creator Studio export payload for clipboard handoff.
pub fn format_studio_export_payload(platform: &str, req: &SocialPublishRequest) -> String {
    let body = req.text.trim();
    match platform {
        "rednote" => {
            let mut parts: Vec<String> = Vec::new();
            if let Some(title) = req.title.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                parts.push(format!("Title: {title}"));
            }
            if !body.is_empty() {
                parts.push(body.to_string());
            }
            let tags = clean_tags(&req.tags, REDNOTE_MAX_TAGS);
            if !tags.is_empty() {
                parts.push(
                    tags.into_iter()
                        .map(|t| format!("#{t}"))
                        .collect::<Vec<_>>()
                        .join(" "),
                );
            }
            parts.join("\n\n")
        }
        "wechat" => {
            let mut out = String::new();
            if let Some(title) = req.title.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                out.push_str(title);
                if !body.is_empty() {
                    out.push('\n');
                }
            }
            out.push_str(body);
            let tags = clean_tags(&req.tags, WECHAT_MAX_TAGS);
            if !tags.is_empty() {
                if !out.is_empty() {
                    out.push(' ');
                }
                out.push_str(
                    &tags
                        .into_iter()
                        .map(|t| format!("#{t}"))
                        .collect::<Vec<_>>()
                        .join(" "),
                );
            }
            out
        }
        "zhihu" => {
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
        "ximalaya" => {
            let mut parts: Vec<String> = Vec::new();
            if let Some(title) = req.title.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                parts.push(format!("Episode Title: {title}"));
            }
            if !body.is_empty() {
                parts.push(body.to_string());
            }
            let tags = clean_tags(&req.tags, XIMALAYA_MAX_TAGS);
            if !tags.is_empty() {
                parts.push(format!("Tags: {}", tags.join(", ")));
            }
            parts.join("\n\n")
        }
        _ => body.to_string(),
    }
}

pub fn connect_pr3c(
    platform: &str,
    _params: &Value,
    _root: &Path,
    _keyring: &dyn KeyringStore,
    _http: &mut dyn SocialHttpTransport,
    _now_secs: u64,
) -> Result<SocialStatusInfo, SocialAdapterError> {
    let name = match platform {
        "rednote" => "RedNote (XHS)",
        "wechat" => "WeChat Channels",
        "zhihu" => "Zhihu",
        "ximalaya" => "Ximalaya",
        _ => {
            return Err(SocialAdapterError::new(
                "unsupported_platform",
                "Platform is not supported by batch-3 PR-3c.",
            ));
        }
    };
    Err(SocialAdapterError::new(
        "invalid_params",
        format!(
            "{name} has no public personal publishing API. Enable Creator Studio Export instead."
        ),
    ))
}

pub fn status_pr3c(
    platform: &str,
    root: &Path,
    _keyring: &dyn KeyringStore,
    _now_secs: u64,
) -> Result<SocialStatusInfo, SocialAdapterError> {
    let checked_at = rfc3339_now();
    let Some(meta) = load_meta(root, platform)? else {
        return Ok(SocialStatusInfo::disconnected(platform, checked_at));
    };
    let char_limit = match platform {
        "rednote" => Some(REDNOTE_BODY_MAX_CHARS),
        "wechat" => Some(WECHAT_CAPTION_MAX_CHARS),
        "zhihu" => Some(ZHIHU_BODY_MAX_CHARS),
        "ximalaya" => Some(XIMALAYA_NOTES_MAX_CHARS),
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
    Ok(SocialStatusInfo::disconnected(platform, checked_at))
}

pub fn disconnect_pr3c(platform: &str, root: &Path, _keyring: &dyn KeyringStore) {
    delete_meta(root, platform);
}

pub fn preflight_pr3c(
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
        || req
            .media_url
            .as_deref()
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false)
        || !req.media_urls.is_empty();
    let is_export = meta.map(|m| m.auth_mode == "import_only").unwrap_or(true)
        || req.publish_mode == "export";
    let mime_lower = req
        .media_mime
        .as_deref()
        .map(|s| s.trim().to_ascii_lowercase());

    let limit = match platform {
        "rednote" => {
            if title.is_empty() {
                checks.push(PreflightCheckItem {
                    id: "rednote_title_required".into(),
                    ok: false,
                    level: "block".into(),
                    message: "RedNote requires a title (up to 20 characters).".into(),
                    detail: None,
                });
            } else if title_chars > REDNOTE_TITLE_MAX_CHARS {
                checks.push(PreflightCheckItem {
                    id: "rednote_title_20".into(),
                    ok: false,
                    level: "block".into(),
                    message: format!(
                        "RedNote title is {title_chars} characters (max {REDNOTE_TITLE_MAX_CHARS})."
                    ),
                    detail: None,
                });
            }
            if body_chars > REDNOTE_BODY_MAX_CHARS {
                checks.push(PreflightCheckItem {
                    id: "rednote_length_1000".into(),
                    ok: false,
                    level: "block".into(),
                    message: format!(
                        "RedNote note body is {body_chars} characters (max {REDNOTE_BODY_MAX_CHARS})."
                    ),
                    detail: None,
                });
            }
            if req.tags.len() > REDNOTE_MAX_TAGS {
                checks.push(PreflightCheckItem {
                    id: "rednote_max_10_tags".into(),
                    ok: false,
                    level: "block".into(),
                    message: format!(
                        "RedNote allows up to {REDNOTE_MAX_TAGS} # tags (got {}).",
                        req.tags.len()
                    ),
                    detail: None,
                });
            }
            if !has_media {
                checks.push(PreflightCheckItem {
                    id: "rednote_media_required".into(),
                    ok: is_export,
                    level: if is_export { "warn" } else { "block" }.into(),
                    message: if is_export {
                        "Attach a 3:4 vertical image or video, or upload it inside RedNote Creator Studio.".into()
                    } else {
                        "RedNote requires at least one image or video.".into()
                    },
                    detail: None,
                });
            } else if let Some(ref mime) = mime_lower {
                if !mime.starts_with("image/") && !mime.starts_with("video/") {
                    checks.push(PreflightCheckItem {
                        id: "rednote_media_kind".into(),
                        ok: false,
                        level: "block".into(),
                        message: "RedNote accepts image or video attachments only.".into(),
                        detail: None,
                    });
                }
            }
            if contains_external_url(body) || contains_external_url(title) {
                checks.push(PreflightCheckItem {
                    id: "rednote_external_url".into(),
                    ok: true,
                    level: "warn".into(),
                    message: "Remove external URLs before publishing; RedNote restricts off-platform links.".into(),
                    detail: None,
                });
            }
            if contains_contact_solicitation(body) || contains_contact_solicitation(title) {
                checks.push(PreflightCheckItem {
                    id: "rednote_contact_solicitation".into(),
                    ok: true,
                    level: "warn".into(),
                    message: "Remove WeChat or direct contact solicitation to avoid RedNote moderation penalties.".into(),
                    detail: None,
                });
            }
            REDNOTE_BODY_MAX_CHARS
        }
        "wechat" => {
            if title_chars > 0
                && !(WECHAT_SHORT_TITLE_MIN_CHARS..=WECHAT_SHORT_TITLE_MAX_CHARS)
                    .contains(&title_chars)
            {
                checks.push(PreflightCheckItem {
                    id: "wechat_short_title_6_16".into(),
                    ok: true,
                    level: "warn".into(),
                    message: format!(
                        "WeChat Channels recommends a short title of {WECHAT_SHORT_TITLE_MIN_CHARS}-{WECHAT_SHORT_TITLE_MAX_CHARS} characters (got {title_chars})."
                    ),
                    detail: None,
                });
            }
            if body_chars > WECHAT_CAPTION_MAX_CHARS {
                checks.push(PreflightCheckItem {
                    id: "wechat_caption_1000".into(),
                    ok: false,
                    level: "block".into(),
                    message: format!(
                        "WeChat Channels caption is {body_chars} characters (max {WECHAT_CAPTION_MAX_CHARS})."
                    ),
                    detail: None,
                });
            }
            if req.tags.len() > WECHAT_MAX_TAGS {
                checks.push(PreflightCheckItem {
                    id: "wechat_max_5_tags".into(),
                    ok: false,
                    level: "block".into(),
                    message: format!(
                        "WeChat Channels allows up to {WECHAT_MAX_TAGS} # tags (got {}).",
                        req.tags.len()
                    ),
                    detail: None,
                });
            }
            if !has_media {
                checks.push(PreflightCheckItem {
                    id: "wechat_media_required".into(),
                    ok: is_export,
                    level: if is_export { "warn" } else { "block" }.into(),
                    message: if is_export {
                        "Attach a video or image, or select it inside WeChat Channels Studio.".into()
                    } else {
                        "WeChat Channels requires a video or image attachment.".into()
                    },
                    detail: None,
                });
            } else if let Some(ref mime) = mime_lower {
                if !mime.starts_with("video/") && !mime.starts_with("image/") {
                    checks.push(PreflightCheckItem {
                        id: "wechat_media_kind".into(),
                        ok: false,
                        level: "block".into(),
                        message: "WeChat Channels accepts video or image attachments only.".into(),
                        detail: None,
                    });
                }
            }
            if contains_non_oa_external_url(body) {
                checks.push(PreflightCheckItem {
                    id: "wechat_external_url".into(),
                    ok: true,
                    level: "warn".into(),
                    message: "Use native WeChat Official Account article links instead of raw external URLs.".into(),
                    detail: None,
                });
            }
            WECHAT_CAPTION_MAX_CHARS
        }
        "zhihu" => {
            if title.is_empty() {
                checks.push(PreflightCheckItem {
                    id: "zhihu_title_required".into(),
                    ok: false,
                    level: "block".into(),
                    message: "Zhihu requires an article title (up to 100 characters).".into(),
                    detail: None,
                });
            } else if title_chars > ZHIHU_TITLE_MAX_CHARS {
                checks.push(PreflightCheckItem {
                    id: "zhihu_title_100".into(),
                    ok: false,
                    level: "block".into(),
                    message: format!(
                        "Zhihu title is {title_chars} characters (max {ZHIHU_TITLE_MAX_CHARS})."
                    ),
                    detail: None,
                });
            }
            if body_chars > ZHIHU_BODY_MAX_CHARS {
                checks.push(PreflightCheckItem {
                    id: "zhihu_length_50000".into(),
                    ok: false,
                    level: "block".into(),
                    message: format!(
                        "Zhihu article body is {body_chars} characters (max {ZHIHU_BODY_MAX_CHARS})."
                    ),
                    detail: None,
                });
            }
            if req.tags.len() > ZHIHU_MAX_TAGS {
                checks.push(PreflightCheckItem {
                    id: "zhihu_max_5_tags".into(),
                    ok: false,
                    level: "block".into(),
                    message: format!(
                        "Zhihu allows up to {ZHIHU_MAX_TAGS} topic tags (got {}).",
                        req.tags.len()
                    ),
                    detail: None,
                });
            }
            if let Some(ref mime) = mime_lower {
                if !mime.starts_with("image/") {
                    checks.push(PreflightCheckItem {
                        id: "zhihu_media_kind".into(),
                        ok: true,
                        level: "warn".into(),
                        message: "Zhihu column articles accept image attachments; embed other media in the editor.".into(),
                        detail: None,
                    });
                }
            }
            ZHIHU_BODY_MAX_CHARS
        }
        "ximalaya" => {
            if title.is_empty() {
                checks.push(PreflightCheckItem {
                    id: "ximalaya_title_required".into(),
                    ok: false,
                    level: "block".into(),
                    message: "Ximalaya requires an episode title (up to 40 characters).".into(),
                    detail: None,
                });
            } else if title_chars > XIMALAYA_TITLE_MAX_CHARS {
                checks.push(PreflightCheckItem {
                    id: "ximalaya_title_40".into(),
                    ok: false,
                    level: "block".into(),
                    message: format!(
                        "Ximalaya title is {title_chars} characters (max {XIMALAYA_TITLE_MAX_CHARS})."
                    ),
                    detail: None,
                });
            }
            if body_chars > XIMALAYA_NOTES_MAX_CHARS {
                checks.push(PreflightCheckItem {
                    id: "ximalaya_notes_5000".into(),
                    ok: false,
                    level: "block".into(),
                    message: format!(
                        "Ximalaya show notes are {body_chars} characters (max {XIMALAYA_NOTES_MAX_CHARS})."
                    ),
                    detail: None,
                });
            }
            if req.tags.len() > XIMALAYA_MAX_TAGS {
                checks.push(PreflightCheckItem {
                    id: "ximalaya_max_5_tags".into(),
                    ok: false,
                    level: "block".into(),
                    message: format!(
                        "Ximalaya allows up to {XIMALAYA_MAX_TAGS} tags (got {}).",
                        req.tags.len()
                    ),
                    detail: None,
                });
            }
            if !has_media {
                checks.push(PreflightCheckItem {
                    id: "ximalaya_audio_required".into(),
                    ok: is_export,
                    level: if is_export { "warn" } else { "block" }.into(),
                    message: if is_export {
                        "Attach an MP3/WAV/M4A audio file, or upload it inside Ximalaya Studio.".into()
                    } else {
                        "Ximalaya requires an audio file attachment.".into()
                    },
                    detail: None,
                });
            } else if let Some(ref mime) = mime_lower {
                if !mime.starts_with("audio/") {
                    checks.push(PreflightCheckItem {
                        id: "ximalaya_media_kind".into(),
                        ok: false,
                        level: "block".into(),
                        message: "Ximalaya accepts audio attachments only (MP3/WAV/M4A).".into(),
                        detail: None,
                    });
                }
            }
            if contains_external_url(body) || contains_contact_solicitation(body) {
                checks.push(PreflightCheckItem {
                    id: "ximalaya_external_contact".into(),
                    ok: true,
                    level: "warn".into(),
                    message: "Avoid off-platform commercial links or contact handles in Ximalaya show notes.".into(),
                    detail: None,
                });
            }
            XIMALAYA_NOTES_MAX_CHARS
        }
        _ => 1000,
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

pub fn publish_pr3c(
    platform: &str,
    _req: &SocialPublishRequest,
    _root: &Path,
    _keyring: &dyn KeyringStore,
    _http: &mut dyn SocialHttpTransport,
    _now_secs: u64,
) -> Result<SocialPublishOutcome, SocialAdapterError> {
    let name = match platform {
        "rednote" => "RedNote (XHS)",
        "wechat" => "WeChat Channels",
        "zhihu" => "Zhihu",
        "ximalaya" => "Ximalaya",
        _ => {
            return Err(SocialAdapterError::new(
                "unsupported_platform",
                "Platform is not supported by batch-3 PR-3c.",
            ));
        }
    };
    Err(SocialAdapterError::new(
        "invalid_mode",
        format!(
            "{name} has no public personal publishing API. Use Creator Studio Export instead."
        ),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform_registry::AiMediaKind;
    use crate::publish::MemoryKeyring;
    use crate::social::http::{SocialHttpBytesRequest, SocialHttpError, SocialHttpRequest, SocialHttpResponse};
    use crate::social::save_meta;

    struct UnusedHttp;
    impl SocialHttpTransport for UnusedHttp {
        fn execute(
            &mut self,
            _req: &SocialHttpRequest,
        ) -> Result<SocialHttpResponse, SocialHttpError> {
            panic!("HTTP must not be called for import-only PR-3c platforms")
        }
        fn execute_bytes(
            &mut self,
            _req: &SocialHttpBytesRequest,
        ) -> Result<SocialHttpResponse, SocialHttpError> {
            panic!("HTTP must not be called for import-only PR-3c platforms")
        }
    }

    #[test]
    fn studio_export_formatting_for_all_four_platforms() {
        let rn = SocialPublishRequest {
            title: Some("Coffee Setup".into()),
            text: "- Grinder\n- Scale".into(),
            tags: vec!["coffee".into(), "#homecafe".into()],
            ..Default::default()
        };
        assert_eq!(
            format_studio_export_payload("rednote", &rn),
            "Title: Coffee Setup\n\n- Grinder\n- Scale\n\n#coffee #homecafe"
        );

        let wc = SocialPublishRequest {
            title: Some("Morning Routine".into()),
            text: "Three quick tips.".into(),
            tags: vec!["habits".into(), "#focus".into()],
            ..Default::default()
        };
        assert_eq!(
            format_studio_export_payload("wechat", &wc),
            "Morning Routine\nThree quick tips. #habits #focus"
        );

        let zh = SocialPublishRequest {
            title: Some("How Indexing Works".into()),
            text: "TL;DR: Use B-trees.".into(),
            ..Default::default()
        };
        assert_eq!(
            format_studio_export_payload("zhihu", &zh),
            "# How Indexing Works\n\nTL;DR: Use B-trees."
        );

        let xm = SocialPublishRequest {
            title: Some("Ep 12 Audio Gear".into()),
            text: "00:00 Intro\n03:00 Mics".into(),
            tags: vec!["audio".into(), "#podcast".into()],
            ..Default::default()
        };
        assert_eq!(
            format_studio_export_payload("ximalaya", &xm),
            "Episode Title: Ep 12 Audio Gear\n\n00:00 Intro\n03:00 Mics\n\nTags: audio, podcast"
        );
    }

    #[test]
    fn import_only_status_disconnect_and_api_rejection() {
        let tmp = tempfile::tempdir().unwrap();
        let kr = MemoryKeyring::default();
        let mut http = UnusedHttp;

        for p in ["rednote", "wechat", "zhihu", "ximalaya"] {
            let meta = SocialAccountMeta {
                platform: p.into(),
                auth_mode: "import_only".into(),
                account_id: format!("studio_export:{p}"),
                handle: "Creator Studio Export".into(),
                updated_at: "2026-12-31T00:00:00Z".into(),
                ..Default::default()
            };
            save_meta(tmp.path(), &meta).unwrap();

            let st = status_pr3c(p, tmp.path(), &kr, 1000).unwrap();
            assert_eq!(st.status, "connected");
            assert_eq!(st.auth_mode.as_deref(), Some("import_only"));
            assert!(st.char_limit.is_some());

            let conn_err =
                connect_pr3c(p, &Value::Null, tmp.path(), &kr, &mut http, 1000).unwrap_err();
            assert_eq!(conn_err.kind, "invalid_params");

            let pub_err = publish_pr3c(
                p,
                &SocialPublishRequest::default(),
                tmp.path(),
                &kr,
                &mut http,
                1000,
            )
            .unwrap_err();
            assert_eq!(pub_err.kind, "invalid_mode");

            disconnect_pr3c(p, tmp.path(), &kr);
            let after = status_pr3c(p, tmp.path(), &kr, 1001).unwrap();
            assert_eq!(after.status, "disconnected");
        }
    }

    #[test]
    fn preflight_enforces_limits_warnings_and_ai_disclosure_policy() {
        // RedNote: blocks missing/long title, >10 tags, warns on external URL & contact, AI nudge only for realistic media
        let rn_bad = preflight_pr3c(
            "rednote",
            &SocialPublishRequest {
                title: Some("a".repeat(21)),
                text: "Visit https://example.com or wx:abc".into(),
                tags: (0..11).map(|i| format!("t{i}")).collect(),
                ai_media_kind: AiMediaKind::RealisticImage,
                ..Default::default()
            },
            None,
        );
        assert!(!rn_bad.ok);
        assert!(rn_bad.checks.iter().any(|c| c.id == "rednote_title_20"));
        assert!(rn_bad.checks.iter().any(|c| c.id == "rednote_max_10_tags"));
        assert!(rn_bad.checks.iter().any(|c| c.id == "rednote_external_url"));
        assert!(rn_bad.checks.iter().any(|c| c.id == "rednote_contact_solicitation"));
        assert!(rn_bad.ai_disclosure_hint.should_nudge);
        assert!(!rn_bad.ai_disclosure_hint.supports_api_label);

        let rn_text = preflight_pr3c(
            "rednote",
            &SocialPublishRequest {
                title: Some("Clean title".into()),
                text: "Helpful note".into(),
                media_artifact_id: Some("art-1".into()),
                media_mime: Some("image/png".into()),
                ai_media_kind: AiMediaKind::TextOnly,
                ..Default::default()
            },
            None,
        );
        assert!(rn_text.ok);
        assert!(!rn_text.ai_disclosure_hint.should_nudge);

        // WeChat Channels: warns on short title outside 6..=16, blocks >5 tags, non-blocking OA link check
        let wc = preflight_pr3c(
            "wechat",
            &SocialPublishRequest {
                title: Some("Hi".into()),
                text: "See https://other.example/post".into(),
                tags: (0..6).map(|i| format!("t{i}")).collect(),
                ai_media_kind: AiMediaKind::RealisticVideo,
                ..Default::default()
            },
            None,
        );
        assert!(!wc.ok);
        assert!(wc.checks.iter().any(|c| c.id == "wechat_short_title_6_16"));
        assert!(wc.checks.iter().any(|c| c.id == "wechat_external_url"));
        assert!(wc.ai_disclosure_hint.should_nudge);

        // Zhihu: blocks title > 100, allows no media
        let zh_ok = preflight_pr3c(
            "zhihu",
            &SocialPublishRequest {
                title: Some("A clear breakdown".into()),
                text: "TL;DR: structured evidence.".into(),
                tags: vec!["tech".into()],
                ai_media_kind: AiMediaKind::None,
                ..Default::default()
            },
            None,
        );
        assert!(zh_ok.ok);
        assert!(!zh_ok.ai_disclosure_hint.should_nudge);

        // Ximalaya: blocks wrong media kind and title > 40, nudges for realistic AI audio
        let xm_bad = preflight_pr3c(
            "ximalaya",
            &SocialPublishRequest {
                title: Some("x".repeat(41)),
                text: "Show notes with https://example.com".into(),
                media_artifact_id: Some("art-2".into()),
                media_mime: Some("image/png".into()),
                ai_media_kind: AiMediaKind::RealisticAudio,
                ..Default::default()
            },
            None,
        );
        assert!(!xm_bad.ok);
        assert!(xm_bad.checks.iter().any(|c| c.id == "ximalaya_title_40"));
        assert!(xm_bad.checks.iter().any(|c| c.id == "ximalaya_media_kind"));
        assert!(xm_bad.checks.iter().any(|c| c.id == "ximalaya_external_contact"));
        assert!(xm_bad.ai_disclosure_hint.should_nudge);
    }
}
