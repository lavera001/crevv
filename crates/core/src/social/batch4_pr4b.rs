//! Batch-4 PR-4b platform adapters (2 platforms):
//! - Spotify (`spotify`): RSS 2.0 + `<itunes:*>` validator, episode XML generator,
//!   local `feed.xml` export, and Spotify for Creators handoff.
//! - Apple Podcasts (`apple_podcasts`): strict RSS 2.0 validator with Apple category
//!   taxonomy, lowercase `<itunes:explicit>` check, HTTP 206 byte-range audio probe,
//!   Guideline 1.11 optional AI audio disclosure, local `feed.xml` export, and
//!   Apple Podcasts Connect handoff.

use std::collections::BTreeMap;
use std::path::Path;

use serde_json::Value;

use crate::adapter_config::rfc3339_now;
use crate::external_url::{APPLE_PODCASTS_CONNECT_URL, SPOTIFY_CREATORS_SUBMIT_URL};
use crate::keyring::KeyringStore;
use crate::platform_registry::evaluate_ai_disclosure_hint;
use crate::social::http::SocialHttpTransport;
use crate::social::podcast_rss::{
    build_episode_item_xml, generate_unique_guid, merge_item_into_feed_xml, probe_audio_enclosure,
    probe_podcast_feed, validate_apple_category, validate_apple_explicit, validate_feed_url,
    write_podcast_feed_export, PodcastEpisodeInput, PodcastExportOutcome, APPLE_IN_AUDIO_REMINDER,
    PODCAST_MAX_DESC_CHARS,
};
use crate::social::{
    delete_meta, load_meta, save_meta, PermissionProbeResult, PreflightCheckItem,
    SocialAccountMeta, SocialAdapterError, SocialPreflightOutcome, SocialPublishOutcome,
    SocialPublishRequest, SocialStatusInfo,
};

/// Format a Unix timestamp (seconds since 1970-01-01T00:00:00Z) as an
/// RFC 822/2822 UTC date string, e.g. `"Thu, 31 Dec 2026 04:00:00 GMT"`.
pub fn format_rfc822_utc(unix_secs: u64) -> String {
    const WEEKDAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];

    let days = (unix_secs / 86_400) as i64;
    let secs_of_day = unix_secs % 86_400;
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;

    // 1970-01-01 was a Thursday (index 4).
    let wday = WEEKDAYS[((days + 4).rem_euclid(7)) as usize];

    // Howard Hinnant's civil_from_days algorithm (Gregorian calendar).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64; // [0, 146096]
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365; // [0, 399]
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = doy - (153 * mp + 2) / 5 + 1; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 }; // [1, 12]
    let year = y + if m <= 2 { 1 } else { 0 };
    let month = MONTHS[(m - 1) as usize];

    format!("{wday}, {d:02} {month} {year:04} {hour:02}:{minute:02}:{second:02} GMT")
}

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

fn official_url_for(platform: &str) -> &'static str {
    if platform == "apple_podcasts" {
        APPLE_PODCASTS_CONNECT_URL
    } else {
        SPOTIFY_CREATORS_SUBMIT_URL
    }
}

/// Connect `spotify` or `apple_podcasts` by validating the canonical RSS 2.0 feed URL
/// and storing non-secret metadata in `SocialAccountMeta.extra`.
pub fn connect_pr4b(
    platform: &str,
    params: &Value,
    root: &Path,
    _keyring: &dyn KeyringStore,
    http: &mut dyn SocialHttpTransport,
    _now_secs: u64,
) -> Result<SocialStatusInfo, SocialAdapterError> {
    let feed_url = validate_feed_url(&req_str(params, "feed_url")?)?;
    let (info, checks) = probe_podcast_feed(http, &feed_url, platform)?;

    if let Some(blocker) = checks.iter().find(|c| c.level == "block") {
        return Err(SocialAdapterError::new("invalid_feed", blocker.message.clone()));
    }

    let checked_at = rfc3339_now();
    let mut extra = BTreeMap::new();
    extra.insert("feed_url".into(), feed_url.clone());

    let show_title = opt_str(params, "show_title")
        .or_else(|| info.show_title.clone())
        .unwrap_or_else(|| {
            if platform == "apple_podcasts" {
                "Apple Podcasts Show".into()
            } else {
                "Spotify Podcast".into()
            }
        });
    extra.insert("show_title".into(), show_title.clone());

    if let Some(email) = opt_str(params, "owner_email").or(info.owner_email) {
        extra.insert("owner_email".into(), email);
    }

    if platform == "spotify" {
        if let Some(artwork) = opt_str(params, "artwork_url").or(info.itunes_image_url) {
            extra.insert("artwork_url".into(), artwork);
        }
    } else if platform == "apple_podcasts" {
        if let Some(cat) = opt_str(params, "primary_category") {
            if !validate_apple_category(&cat) {
                return Err(SocialAdapterError::new(
                    "invalid_params",
                    "Primary category must match Apple Podcasts official category taxonomy.",
                ));
            }
            extra.insert("primary_category".into(), cat);
        } else if let Some(first_cat) = info.categories.into_iter().next() {
            extra.insert("primary_category".into(), first_cat);
        }

        let explicit = opt_str(params, "explicit")
            .or(info.explicit)
            .unwrap_or_else(|| "false".into());
        if !validate_apple_explicit(&explicit) {
            return Err(SocialAdapterError::new(
                "invalid_params",
                "Apple Podcasts explicit flag must be lowercase \"true\" or \"false\".",
            ));
        }
        extra.insert("explicit".into(), explicit);
    }

    let meta = SocialAccountMeta {
        platform: platform.to_string(),
        auth_mode: "podcast_rss_feed".into(),
        account_id: feed_url,
        handle: show_title.clone(),
        char_limit: Some(PODCAST_MAX_DESC_CHARS),
        extra,
        updated_at: checked_at.clone(),
        ..Default::default()
    };
    save_meta(root, &meta)?;

    Ok(SocialStatusInfo {
        platform: platform.to_string(),
        status: "connected".into(),
        handle: Some(show_title),
        account_id: Some(meta.account_id),
        auth_mode: Some("podcast_rss_feed".into()),
        instance_host: None,
        targets: vec![],
        char_limit: Some(PODCAST_MAX_DESC_CHARS),
        checked_at,
    })
}

pub fn status_pr4b(
    platform: &str,
    root: &Path,
    _keyring: &dyn KeyringStore,
    _now_secs: u64,
) -> Result<SocialStatusInfo, SocialAdapterError> {
    let checked_at = rfc3339_now();
    let Some(meta) = load_meta(root, platform)? else {
        return Ok(SocialStatusInfo::disconnected(platform, checked_at));
    };
    Ok(SocialStatusInfo {
        platform: platform.to_string(),
        status: "connected".into(),
        handle: Some(meta.handle),
        account_id: Some(meta.account_id),
        auth_mode: Some(meta.auth_mode),
        instance_host: None,
        targets: vec![],
        char_limit: Some(PODCAST_MAX_DESC_CHARS),
        checked_at,
    })
}

pub fn disconnect_pr4b(platform: &str, root: &Path, _keyring: &dyn KeyringStore) {
    delete_meta(root, platform);
}

pub fn probe_permissions_pr4b(
    platform: &str,
    root: &Path,
    _keyring: &dyn KeyringStore,
    http: &mut dyn SocialHttpTransport,
) -> Result<PermissionProbeResult, SocialAdapterError> {
    let meta = load_meta(root, platform)?
        .ok_or_else(|| SocialAdapterError::new("not_connected", "Podcast RSS feed is not connected."))?;
    let feed_url = meta
        .extra
        .get("feed_url")
        .cloned()
        .unwrap_or(meta.account_id);
    let (_info, checks) = probe_podcast_feed(http, &feed_url, platform)?;
    let blocked = checks.iter().filter(|c| c.level == "block").count();
    let warns = checks.iter().filter(|c| c.level == "warn").count();
    let ok = blocked == 0;
    let summary = if ok && warns == 0 {
        "Podcast RSS 2.0 feed is valid and reachable.".into()
    } else if ok {
        format!("Feed reachable with {warns} warning(s).")
    } else {
        format!("Feed validation found {blocked} blocking issue(s) and {warns} warning(s).")
    };
    Ok(PermissionProbeResult {
        ok,
        can_post: Some(ok),
        summary,
        creator_info: None,
    })
}

pub fn preflight_pr4b(
    platform: &str,
    req: &SocialPublishRequest,
    meta: Option<&SocialAccountMeta>,
) -> SocialPreflightOutcome {
    let mut checks = Vec::new();
    let desc_len = req.text.chars().count();
    let bytes = req.text.len();

    if desc_len > PODCAST_MAX_DESC_CHARS {
        checks.push(PreflightCheckItem {
            id: if platform == "spotify" {
                "spotify_desc_4000".into()
            } else {
                "podcast_desc_4000".into()
            },
            ok: false,
            level: "block".into(),
            message: format!(
                "Episode description exceeds the {PODCAST_MAX_DESC_CHARS}-character limit ({desc_len} chars)."
            ),
            detail: None,
        });
    } else {
        checks.push(PreflightCheckItem {
            id: if platform == "spotify" {
                "spotify_desc_4000".into()
            } else {
                "podcast_desc_4000".into()
            },
            ok: true,
            level: "pass".into(),
            message: format!("Description length is within {PODCAST_MAX_DESC_CHARS} chars ({desc_len})."),
            detail: None,
        });
    }

    let has_title = req.title.as_deref().is_some_and(|t| !t.trim().is_empty());
    checks.push(PreflightCheckItem {
        id: "podcast_title_required".into(),
        ok: has_title,
        level: if has_title { "pass" } else { "block" }.into(),
        message: if has_title {
            "Episode title is present.".into()
        } else {
            "Episode title is required.".into()
        },
        detail: None,
    });

    if let Some(url) = req.media_url.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let valid_https = crevv_adapters::validate_public_url_443(url, "https").is_ok();
        checks.push(PreflightCheckItem {
            id: "podcast_enclosure_https".into(),
            ok: valid_https,
            level: if valid_https { "pass" } else { "block" }.into(),
            message: if valid_https {
                "Audio enclosure URL uses public HTTPS.".into()
            } else {
                "Audio enclosure URL must be a public HTTPS URL on port 443.".into()
            },
            detail: None,
        });
    } else {
        checks.push(PreflightCheckItem {
            id: "podcast_enclosure_https".into(),
            ok: false,
            level: "warn".into(),
            message: "Provide a public HTTPS audio enclosure URL to probe and embed in <enclosure>.".into(),
            detail: None,
        });
    }

    if platform == "apple_podcasts" {
        if let Some(cat) = meta.and_then(|m| m.extra.get("primary_category")) {
            let valid = validate_apple_category(cat);
            checks.push(PreflightCheckItem {
                id: "apple_category_taxonomy".into(),
                ok: valid,
                level: if valid { "pass" } else { "warn" }.into(),
                message: if valid {
                    format!("Apple category \"{cat}\" matches official taxonomy.")
                } else {
                    format!("Unrecognized Apple category \"{cat}\".")
                },
                detail: None,
            });
        }
        if let Some(explicit) = meta.and_then(|m| m.extra.get("explicit")) {
            let valid = validate_apple_explicit(explicit);
            checks.push(PreflightCheckItem {
                id: "apple_explicit_boolean".into(),
                ok: valid,
                level: if valid { "pass" } else { "block" }.into(),
                message: if valid {
                    "<itunes:explicit> uses valid lowercase boolean.".into()
                } else {
                    "Apple Podcasts requires lowercase true or false for <itunes:explicit>.".into()
                },
                detail: None,
            });
        }
    }

    let ok = checks.iter().all(|c| c.level != "block");
    let ai_disclosure_hint =
        evaluate_ai_disclosure_hint(platform, req.ai_media_kind, req.ai_disclosure_selected);

    SocialPreflightOutcome {
        ok,
        checks,
        measured: desc_len,
        limit: PODCAST_MAX_DESC_CHARS,
        length_unit: "chars".into(),
        bytes,
        byte_limit: PODCAST_MAX_DESC_CHARS * 4,
        ai_disclosure_hint,
    }
}

/// Generate a compliant `<item>` XML snippet, merge it into the live/cached RSS feed,
/// probe the audio enclosure (and HTTP 206 byte-range for Apple Podcasts), and export
/// `feed.xml` locally under `<data_root>/exports/podcast/<platform>/feed.xml`.
pub fn export_podcast_episode(
    platform: &str,
    req: &SocialPublishRequest,
    root: &Path,
    http: &mut dyn SocialHttpTransport,
    now_secs: u64,
) -> Result<PodcastExportOutcome, SocialAdapterError> {
    let meta = load_meta(root, platform)?
        .ok_or_else(|| SocialAdapterError::new("not_connected", "Podcast RSS feed is not connected."))?;
    let title = req
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SocialAdapterError::new("invalid_params", "Episode title is required."))?;
    if req.text.chars().count() > PODCAST_MAX_DESC_CHARS {
        return Err(SocialAdapterError::new(
            "content_too_long",
            format!("Episode description exceeds {PODCAST_MAX_DESC_CHARS} characters."),
        ));
    }

    let feed_url = meta
        .extra
        .get("feed_url")
        .cloned()
        .unwrap_or_else(|| meta.account_id.clone());
    let (feed_info, mut findings) = probe_podcast_feed(http, &feed_url, platform)?;
    if let Some(blocker) = findings.iter().find(|c| c.level == "block") {
        return Err(SocialAdapterError::new("invalid_feed", blocker.message.clone()));
    }

    let enclosure_url = req.media_url.as_deref().unwrap_or("").trim().to_string();
    let mut enclosure_length = req.media_bytes.map(|n| n as u64);
    let mut enclosure_type = req.media_mime.clone();
    if !enclosure_url.is_empty() {
        let probe = probe_audio_enclosure(
            http,
            &enclosure_url,
            platform,
            &feed_info.existing_enclosure_urls,
        )?;
        if let Some(ct) = probe.content_type {
            enclosure_type = Some(ct);
        }
        if let Some(len) = probe.content_length {
            enclosure_length = Some(len);
        }
        findings.extend(probe.checks);
        if let Some(blocker) = findings.iter().find(|c| c.level == "block") {
            return Err(SocialAdapterError::new("invalid_enclosure", blocker.message.clone()));
        }
    }

    let guid = generate_unique_guid(platform, title, now_secs, &feed_info.existing_guids);
    let explicit = meta
        .extra
        .get("explicit")
        .cloned()
        .or_else(|| feed_info.explicit.clone())
        .unwrap_or_else(|| "false".into());
    let input = PodcastEpisodeInput {
        platform: platform.to_string(),
        title: title.to_string(),
        show_notes: req.text.clone(),
        enclosure_url,
        enclosure_length,
        enclosure_type,
        guid: guid.clone(),
        pub_date_rfc2822: format_rfc822_utc(now_secs),
        explicit,
        season: req.podcast_season,
        episode: req.podcast_episode,
        duration: None,
        ai_disclosure_selected: req.ai_disclosure_selected,
        show_title_fallback: meta.extra.get("show_title").cloned().or(feed_info.show_title),
        owner_email_fallback: meta.extra.get("owner_email").cloned().or(feed_info.owner_email),
        artwork_url_fallback: meta.extra.get("artwork_url").cloned().or(feed_info.itunes_image_url),
        primary_category_fallback: meta.extra.get("primary_category").cloned(),
        feed_url: Some(feed_url),
    };

    let (item_xml, show_notes) = build_episode_item_xml(&input);
    let merged_feed = merge_item_into_feed_xml(Some(&feed_info.raw_xml), &item_xml, &input);
    let feed_path = write_podcast_feed_export(root, platform, &merged_feed)?;

    let ai_audio_reminder = if platform == "apple_podcasts" && req.ai_disclosure_selected {
        Some(APPLE_IN_AUDIO_REMINDER.to_string())
    } else {
        None
    };

    Ok(PodcastExportOutcome {
        platform: platform.to_string(),
        guid,
        feed_path: feed_path.to_string_lossy().into_owned(),
        item_xml,
        show_notes,
        findings,
        official_url: official_url_for(platform).to_string(),
        ai_audio_reminder,
    })
}

pub fn publish_pr4b(
    platform: &str,
    req: &SocialPublishRequest,
    root: &Path,
    _keyring: &dyn KeyringStore,
    http: &mut dyn SocialHttpTransport,
    now_secs: u64,
) -> Result<SocialPublishOutcome, SocialAdapterError> {
    let exported = export_podcast_episode(platform, req, root, http, now_secs)?;
    let handle = load_meta(root, platform)?.map(|m| m.handle);
    Ok(SocialPublishOutcome {
        external_id: exported.guid,
        url: Some(exported.official_url),
        handle,
        publish_mode: "export".into(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keyring::{KeyringError, SecretString};
    use crate::platform_registry::AiMediaKind;
    use crate::social::http::{
        SocialHttpError, SocialHttpRequest, SocialHttpResponse, SocialHttpResponseWithHeaders,
    };
    use crate::social::podcast_rss::PODCAST_MAX_FEED_BYTES;
    use std::collections::HashMap;
    use std::sync::Mutex;
    use tempfile::tempdir;

    #[derive(Default)]
    struct MemoryKeyring(Mutex<HashMap<String, String>>);
    impl MemoryKeyring {
        fn new() -> Self {
            Self::default()
        }
    }
    impl KeyringStore for MemoryKeyring {
        fn set(&self, k: &str, s: &SecretString) -> Result<(), KeyringError> {
            self.0.lock().unwrap().insert(k.into(), s.expose().into());
            Ok(())
        }
        fn get(&self, k: &str) -> Result<SecretString, KeyringError> {
            self.0
                .lock()
                .unwrap()
                .get(k)
                .map(|v| SecretString::new(v.clone()))
                .ok_or(KeyringError::NotFound)
        }
        fn delete(&self, k: &str) -> Result<(), KeyringError> {
            self.0.lock().unwrap().remove(k);
            Ok(())
        }
    }

    struct MockHttp {
        handler: Box<
            dyn FnMut(&SocialHttpRequest) -> Result<SocialHttpResponseWithHeaders, SocialHttpError>
                + Send,
        >,
    }

    impl SocialHttpTransport for MockHttp {
        fn execute(&mut self, req: &SocialHttpRequest) -> Result<SocialHttpResponse, SocialHttpError> {
            let r = (self.handler)(req)?;
            Ok(SocialHttpResponse {
                status: r.status,
                body: r.body,
            })
        }
        fn execute_with_headers(
            &mut self,
            req: &SocialHttpRequest,
        ) -> Result<SocialHttpResponseWithHeaders, SocialHttpError> {
            (self.handler)(req)
        }
    }

    const VALID_FEED: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
  <channel>
    <title>Signal &amp; Noise</title>
    <link>https://podcast.example.com</link>
    <description>A show about builders.</description>
    <language>en-us</language>
    <itunes:author>Host</itunes:author>
    <itunes:image href="https://cdn.example.com/art.jpg" />
    <itunes:owner><itunes:email>host@example.com</itunes:email></itunes:owner>
    <itunes:category text="Technology" />
    <itunes:explicit>false</itunes:explicit>
  </channel>
</rss>"#;

    #[test]
    fn connect_and_export_spotify_with_5mb_cap_and_redirect_error() {
        let tmp = tempdir().unwrap();
        let kr = MemoryKeyring::new();
        let mut redirect_http = MockHttp {
            handler: Box::new(|req| {
                assert_eq!(req.max_response_bytes, Some(PODCAST_MAX_FEED_BYTES));
                Ok(SocialHttpResponseWithHeaders {
                    status: 301,
                    headers: vec![("location".into(), "https://final.example.com/feed.xml".into())],
                    body: String::new(),
                })
            }),
        };
        let err = connect_pr4b(
            "spotify",
            &serde_json::json!({ "feed_url": "https://old.example.com/feed.xml" }),
            tmp.path(),
            &kr,
            &mut redirect_http,
            1700000000,
        )
        .unwrap_err();
        assert_eq!(
            err.message,
            "Feed returned redirect (HTTP 3xx) — paste the final canonical HTTPS URL"
        );

        let mut http = MockHttp {
            handler: Box::new(|req| {
                if req.method == "HEAD" {
                    return Ok(SocialHttpResponseWithHeaders {
                        status: 200,
                        headers: vec![
                            ("content-type".into(), "audio/mpeg".into()),
                            ("content-length".into(), "5555".into()),
                        ],
                        body: String::new(),
                    });
                }
                assert_eq!(req.max_response_bytes, Some(PODCAST_MAX_FEED_BYTES));
                Ok(SocialHttpResponseWithHeaders {
                    status: 200,
                    headers: vec![],
                    body: VALID_FEED.into(),
                })
            }),
        };

        let status = connect_pr4b(
            "spotify",
            &serde_json::json!({ "feed_url": "https://podcast.example.com/feed.xml" }),
            tmp.path(),
            &kr,
            &mut http,
            1700000000,
        )
        .unwrap();
        assert_eq!(status.handle.as_deref(), Some("Signal & Noise"));

        let exported = export_podcast_episode(
            "spotify",
            &SocialPublishRequest {
                title: Some("Ep 1".into()),
                text: "<p>Show notes</p>".into(),
                media_url: Some("https://cdn.example.com/ep1.mp3".into()),
                ..Default::default()
            },
            tmp.path(),
            &mut http,
            1798689600, // Thu, 31 Dec 2026 04:00:00 GMT
        )
        .unwrap();
        assert!(exported.feed_path.ends_with("exports/podcast/spotify/feed.xml"));
        assert!(exported.item_xml.contains("length=\"5555\""));
        assert!(exported.item_xml.contains("<pubDate>Thu, 31 Dec 2026 04:00:00 GMT</pubDate>"));
        let spotify_feed_xml = std::fs::read_to_string(&exported.feed_path).unwrap();
        assert!(spotify_feed_xml.contains("<pubDate>Thu, 31 Dec 2026 04:00:00 GMT</pubDate>"));
        assert_eq!(exported.official_url, SPOTIFY_CREATORS_SUBMIT_URL);
        assert!(exported.ai_audio_reminder.is_none());
    }

    #[test]
    fn apple_podcasts_checks_byte_range_206_and_guideline_111_toggle() {
        let tmp = tempdir().unwrap();
        let kr = MemoryKeyring::new();
        let mut fail_range_http = MockHttp {
            handler: Box::new(|req| {
                if req.method == "HEAD" {
                    return Ok(SocialHttpResponseWithHeaders {
                        status: 200,
                        headers: vec![("content-type".into(), "audio/mpeg".into())],
                        body: String::new(),
                    });
                }
                if req.headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("range")) {
                    return Ok(SocialHttpResponseWithHeaders {
                        status: 200,
                        headers: vec![],
                        body: "ab".into(),
                    });
                }
                Ok(SocialHttpResponseWithHeaders {
                    status: 200,
                    headers: vec![],
                    body: VALID_FEED.into(),
                })
            }),
        };

        connect_pr4b(
            "apple_podcasts",
            &serde_json::json!({
                "feed_url": "https://podcast.example.com/feed.xml",
                "primary_category": "Technology",
                "explicit": "false"
            }),
            tmp.path(),
            &kr,
            &mut fail_range_http,
            1700000000,
        )
        .unwrap();

        let err = export_podcast_episode(
            "apple_podcasts",
            &SocialPublishRequest {
                title: Some("Synthetic Voice Test".into()),
                text: "Notes".into(),
                media_url: Some("https://cdn.example.com/ep1.mp3".into()),
                ai_media_kind: AiMediaKind::RealisticAudio,
                ai_disclosure_selected: true,
                ..Default::default()
            },
            tmp.path(),
            &mut fail_range_http,
            1700000100,
        )
        .unwrap_err();
        assert!(err.message.contains("206 Partial Content"));

        let mut large_200_http = MockHttp {
            handler: Box::new(|req| {
                if req.method == "HEAD" {
                    return Ok(SocialHttpResponseWithHeaders {
                        status: 200,
                        headers: vec![
                            ("content-type".into(), "audio/mpeg".into()),
                            ("accept-ranges".into(), "bytes".into()),
                        ],
                        body: String::new(),
                    });
                }
                if req.headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("range")) {
                    assert_eq!(req.max_response_bytes, Some(1024));
                    return Err(SocialHttpError {
                        kind: crate::social::http::SocialHttpErrorKind::ResponseTooLarge,
                        message: "Server response exceeded size limit.",
                    });
                }
                Ok(SocialHttpResponseWithHeaders {
                    status: 200,
                    headers: vec![],
                    body: VALID_FEED.into(),
                })
            }),
        };

        let large_err = export_podcast_episode(
            "apple_podcasts",
            &SocialPublishRequest {
                title: Some("Large 200 Test".into()),
                text: "Notes".into(),
                media_url: Some("https://cdn.example.com/ep-large.mp3".into()),
                ..Default::default()
            },
            tmp.path(),
            &mut large_200_http,
            1798689600,
        )
        .unwrap_err();
        assert!(large_err.message.contains("does not support HTTP byte ranges"));

        let mut ok_range_http = MockHttp {
            handler: Box::new(|req| {
                if req.method == "HEAD" {
                    return Ok(SocialHttpResponseWithHeaders {
                        status: 200,
                        headers: vec![
                            ("content-type".into(), "audio/mpeg".into()),
                            ("accept-ranges".into(), "bytes".into()),
                        ],
                        body: String::new(),
                    });
                }
                if req.headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("range")) {
                    return Ok(SocialHttpResponseWithHeaders {
                        status: 206,
                        headers: vec![("accept-ranges".into(), "bytes".into())],
                        body: "ab".into(),
                    });
                }
                Ok(SocialHttpResponseWithHeaders {
                    status: 200,
                    headers: vec![],
                    body: VALID_FEED.into(),
                })
            }),
        };

        let exported = export_podcast_episode(
            "apple_podcasts",
            &SocialPublishRequest {
                title: Some("Synthetic Voice Test".into()),
                text: "Notes".into(),
                media_url: Some("https://cdn.example.com/ep1.mp3".into()),
                ai_media_kind: AiMediaKind::RealisticAudio,
                ai_disclosure_selected: true,
                podcast_season: Some(2),
                podcast_episode: Some(7),
                ..Default::default()
            },
            tmp.path(),
            &mut ok_range_http,
            1798689600, // Thu, 31 Dec 2026 04:00:00 GMT
        )
        .unwrap();
        assert!(exported.item_xml.contains("<pubDate>Thu, 31 Dec 2026 04:00:00 GMT</pubDate>"));
        let apple_feed_xml = std::fs::read_to_string(&exported.feed_path).unwrap();
        assert!(apple_feed_xml.contains("<pubDate>Thu, 31 Dec 2026 04:00:00 GMT</pubDate>"));
        assert!(exported.item_xml.contains("<itunes:season>2</itunes:season>"));
        assert!(exported.item_xml.contains("<itunes:episode>7</itunes:episode>"));
        assert!(exported.show_notes.contains("AI Disclosure: This episode includes AI-generated or synthetic audio."));
        assert!(exported.ai_audio_reminder.is_some());
        assert_eq!(exported.official_url, APPLE_PODCASTS_CONNECT_URL);

        // Preflight nudge only for realistic_audio, never for text_only.
        let text_pf = preflight_pr4b(
            "apple_podcasts",
            &SocialPublishRequest {
                title: Some("Ep".into()),
                text: "Script".into(),
                ai_media_kind: AiMediaKind::TextOnly,
                ..Default::default()
            },
            None,
        );
        assert!(!text_pf.ai_disclosure_hint.should_nudge);

        let audio_pf = preflight_pr4b(
            "apple_podcasts",
            &SocialPublishRequest {
                title: Some("Ep".into()),
                text: "Notes".into(),
                ai_media_kind: AiMediaKind::RealisticAudio,
                ..Default::default()
            },
            None,
        );
        assert!(audio_pf.ai_disclosure_hint.should_nudge);
        assert!(!audio_pf.ai_disclosure_hint.supports_api_label);
    }

    #[test]
    fn format_rfc822_utc_formats_known_timestamps() {
        assert_eq!(format_rfc822_utc(0), "Thu, 01 Jan 1970 00:00:00 GMT");
        assert_eq!(format_rfc822_utc(1798689600), "Thu, 31 Dec 2026 04:00:00 GMT");
        assert_eq!(format_rfc822_utc(1709164800), "Thu, 29 Feb 2024 00:00:00 GMT");
    }
}
