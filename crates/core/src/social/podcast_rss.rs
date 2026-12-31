//! Zero-dependency Podcast RSS 2.0 + `<itunes:*>` XML builder, escaper,
//! well-formedness validator, live HTTPS feed & byte-range enclosure prober,
//! and local `feed.xml` exporter for Spotify and Apple Podcasts.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::social::http::{SocialHttpErrorKind, SocialHttpRequest, SocialHttpTransport};
use crate::social::{PreflightCheckItem, SocialAdapterError};

/// Per-request response cap for podcast RSS feeds (5 MB).
pub const PODCAST_MAX_FEED_BYTES: usize = 5 * 1024 * 1024;
/// Maximum episode description length for Spotify and Apple Podcasts.
pub const PODCAST_MAX_DESC_CHARS: usize = 4_000;
/// Exact AI audio disclosure sentence appended when opted in on Apple Podcasts.
pub const APPLE_AI_DISCLOSURE_LINE: &str =
    "AI Disclosure: This episode includes AI-generated or synthetic audio.";
/// Reminder shown alongside Apple Podcasts AI audio disclosure opt-in.
pub const APPLE_IN_AUDIO_REMINDER: &str =
    "Apple Podcasts Guideline 1.11 also requires disclosing synthetic voices or AI-generated audio inside the episode audio itself.";

/// Official Apple Podcasts top-level categories (exact case-sensitive names).
pub const APPLE_PODCAST_CATEGORIES: &[&str] = &[
    "Arts",
    "Business",
    "Comedy",
    "Education",
    "Fiction",
    "Government",
    "History",
    "Health & Fitness",
    "Kids & Family",
    "Leisure",
    "Music",
    "News",
    "Religion & Spirituality",
    "Science",
    "Society & Culture",
    "Sports",
    "Technology",
    "True Crime",
    "TV & Film",
];

/// Common official Apple Podcasts subcategories (exact case-sensitive names).
pub const APPLE_PODCAST_SUBCATEGORIES: &[&str] = &[
    // Arts
    "Books",
    "Design",
    "Fashion & Beauty",
    "Food",
    "Performing Arts",
    "Visual Arts",
    // Business
    "Careers",
    "Entrepreneurship",
    "Investing",
    "Management",
    "Marketing",
    "Non-Profit",
    // Comedy
    "Comedy Interviews",
    "Improv",
    "Stand-Up",
    // Education
    "Courses",
    "How To",
    "Language Learning",
    "Self-Improvement",
    // Fiction
    "Comedy Fiction",
    "Drama",
    "Science Fiction",
    // Health & Fitness
    "Alternative Health",
    "Fitness",
    "Medicine",
    "Mental Health",
    "Nutrition",
    "Sexuality",
    // Kids & Family
    "Education for Kids",
    "Parenting",
    "Pets & Animals",
    "Stories for Kids",
    // Leisure
    "Animation & Manga",
    "Automotive",
    "Aviation",
    "Crafts",
    "Games",
    "Hobbies",
    "Home & Garden",
    "Video Games",
    // Music
    "Music Commentary",
    "Music History",
    "Music Interviews",
    // News
    "Business News",
    "Daily News",
    "Entertainment News",
    "News Commentary",
    "Politics",
    "Sports News",
    "Tech News",
    // Religion & Spirituality
    "Buddhism",
    "Christianity",
    "Hinduism",
    "Islam",
    "Judaism",
    "Religion",
    "Spirituality",
    // Science
    "Astronomy",
    "Chemistry",
    "Earth Sciences",
    "Life Sciences",
    "Mathematics",
    "Natural Sciences",
    "Nature",
    "Physics",
    "Social Sciences",
    // Society & Culture
    "Documentary",
    "Personal Journals",
    "Philosophy",
    "Places & Travel",
    "Relationships",
    // Sports
    "Baseball",
    "Basketball",
    "Cricket",
    "Fantasy Sports",
    "Football",
    "Golf",
    "Hockey",
    "Rugby",
    "Running",
    "Soccer",
    "Swimming",
    "Tennis",
    "Volleyball",
    "Wilderness",
    "Wrestling",
    // TV & Film
    "After Shows",
    "Film History",
    "Film Interviews",
    "Film Reviews",
    "TV Reviews",
];

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PodcastFeedInfo {
    pub has_rss_2_0: bool,
    pub has_itunes_ns: bool,
    pub show_title: Option<String>,
    pub link: Option<String>,
    pub description: Option<String>,
    pub language: Option<String>,
    pub itunes_author: Option<String>,
    pub itunes_image_url: Option<String>,
    pub owner_email: Option<String>,
    pub categories: Vec<String>,
    pub explicit: Option<String>,
    pub existing_guids: Vec<String>,
    pub existing_enclosure_urls: Vec<String>,
    pub raw_xml: String,
}

#[derive(Debug, Clone, Default)]
pub struct PodcastEpisodeInput {
    pub platform: String,
    pub title: String,
    pub show_notes: String,
    pub enclosure_url: String,
    pub enclosure_length: Option<u64>,
    pub enclosure_type: Option<String>,
    pub guid: String,
    pub pub_date_rfc2822: String,
    pub explicit: String,
    pub season: Option<u32>,
    pub episode: Option<u32>,
    pub duration: Option<String>,
    pub ai_disclosure_selected: bool,
    pub show_title_fallback: Option<String>,
    pub owner_email_fallback: Option<String>,
    pub artwork_url_fallback: Option<String>,
    pub primary_category_fallback: Option<String>,
    pub feed_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PodcastExportOutcome {
    pub platform: String,
    pub guid: String,
    pub feed_path: String,
    pub item_xml: String,
    pub show_notes: String,
    pub findings: Vec<PreflightCheckItem>,
    pub official_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ai_audio_reminder: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EnclosureProbeResult {
    pub checks: Vec<PreflightCheckItem>,
    pub content_type: Option<String>,
    pub content_length: Option<u64>,
    pub byte_range_ok: Option<bool>,
}

/// Strip XML 1.0 illegal control characters and escape `&`, `<`, `>`.
pub fn escape_xml_text(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        if !is_valid_xml_char(ch) {
            continue;
        }
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            _ => out.push(ch),
        }
    }
    out
}

/// Escape XML attribute value (escapes `&`, `<`, `>`, `"`, `'`).
pub fn escape_xml_attr(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        if !is_valid_xml_char(ch) {
            continue;
        }
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(ch),
        }
    }
    out
}

/// Wrap text in a CDATA section, safely splitting any embedded `]]>` sequence.
pub fn wrap_cdata(input: &str) -> String {
    let cleaned: String = input.chars().filter(|&c| is_valid_xml_char(c)).collect();
    let safe = cleaned.replace("]]>", "]]]]><![CDATA[>");
    format!("<![CDATA[{safe}]]>")
}

/// Decode the 5 standard XML entities plus decimal/hex numeric references.
pub fn unescape_xml(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input;
    while let Some(pos) = chars.find('&') {
        out.push_str(&chars[..pos]);
        let rest = &chars[pos + 1..];
        if let Some(end) = rest.find(';') {
            let entity = &rest[..end];
            let decoded = match entity {
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                    u32::from_str_radix(&entity[2..], 16).ok().and_then(char::from_u32)
                }
                _ if entity.starts_with('#') => {
                    entity[1..].parse::<u32>().ok().and_then(char::from_u32)
                }
                _ => None,
            };
            if let Some(ch) = decoded {
                out.push(ch);
                chars = &rest[end + 1..];
                continue;
            }
        }
        out.push('&');
        chars = rest;
    }
    out.push_str(chars);
    out
}

fn is_valid_xml_char(ch: char) -> bool {
    let code = ch as u32;
    matches!(code, 0x09 | 0x0A | 0x0D | 0x20..=0xD7FF | 0xE000..=0xFFFD | 0x10000..=0x10FFFF)
}

/// Validate a podcast RSS feed URL strictly (public HTTPS on port 443, no userinfo/fragment).
pub fn validate_feed_url(raw: &str) -> Result<String, SocialAdapterError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(SocialAdapterError::new(
            "invalid_url",
            "Podcast RSS feed URL is required.",
        ));
    }
    let (parsed, _) = crevv_adapters::validate_public_url_443(trimmed, "https").map_err(|_| {
        SocialAdapterError::new(
            "invalid_url",
            "Feed URL must be a public HTTPS URL on port 443.",
        )
    })?;
    if parsed.fragment().is_some() {
        return Err(SocialAdapterError::new(
            "invalid_url",
            "Feed URL must not include a fragment.",
        ));
    }
    Ok(trimmed.to_string())
}

/// Validate an Apple Podcasts category or `"Category > Subcategory"` string.
pub fn validate_apple_category(category: &str) -> bool {
    let trimmed = category.trim();
    if trimmed.is_empty() {
        return false;
    }
    if let Some((parent, sub)) = trimmed.split_once('>') {
        return APPLE_PODCAST_CATEGORIES.contains(&parent.trim())
            && APPLE_PODCAST_SUBCATEGORIES.contains(&sub.trim());
    }
    APPLE_PODCAST_CATEGORIES.contains(&trimmed) || APPLE_PODCAST_SUBCATEGORIES.contains(&trimmed)
}

/// Validate `<itunes:explicit>` as strictly lowercase `"true"` or `"false"`.
pub fn validate_apple_explicit(raw: &str) -> bool {
    matches!(raw.trim(), "true" | "false")
}

/// Zero-dependency XML 1.0 well-formedness check verifying balanced open/close tags,
/// legal XML 1.0 characters, properly closed comments/CDATA, and a single root element.
pub fn check_xml_well_formed(xml: &str) -> Result<String, String> {
    let input = xml.strip_prefix('\u{feff}').unwrap_or(xml).trim();
    if input.is_empty() {
        return Err("Feed XML is empty.".into());
    }
    if let Some(bad) = input.chars().find(|&c| !is_valid_xml_char(c)) {
        return Err(format!(
            "Feed XML contains illegal XML 1.0 control character (U+{:04X}).",
            bad as u32
        ));
    }

    let bytes = input.as_bytes();
    let mut i = 0;
    let mut stack: Vec<String> = Vec::new();
    let mut root_tag: Option<String> = None;
    let mut saw_root = false;

    while i < bytes.len() {
        if bytes[i] == b'<' {
            let rest = &input[i..];
            if rest.starts_with("<!--") {
                let Some(end) = rest.find("-->") else {
                    return Err("Unclosed XML comment.".into());
                };
                i += end + 3;
            } else if rest.starts_with("<![CDATA[") {
                let Some(end) = rest.find("]]>") else {
                    return Err("Unclosed CDATA section.".into());
                };
                i += end + 3;
            } else if rest.starts_with("<?") {
                let Some(end) = rest.find("?>") else {
                    return Err("Unclosed XML processing instruction.".into());
                };
                i += end + 2;
            } else if rest.starts_with("<!") {
                let upper_prefix: String = rest
                    .chars()
                    .take(16)
                    .map(|c| c.to_ascii_uppercase())
                    .collect();
                if upper_prefix.starts_with("<!DOCTYPE") {
                    return Err("XML DOCTYPE declarations are not allowed for security reasons.".into());
                }
                if upper_prefix.starts_with("<!ENTITY") {
                    return Err("XML ENTITY declarations are not allowed for security reasons.".into());
                }
                let Some(end) = find_tag_end(rest) else {
                    return Err("Unclosed XML declaration.".into());
                };
                i += end + 1;
            } else if let Some(after_slash) = rest.strip_prefix("</") {
                let Some(end) = after_slash.find('>') else {
                    return Err("Unclosed XML closing tag.".into());
                };
                let name = after_slash[..end].trim();
                let Some(expected) = stack.pop() else {
                    return Err(format!("Unexpected closing tag </{name}>."));
                };
                if expected != name {
                    return Err(format!(
                        "Mismatched XML closing tag: expected </{expected}>, found </{name}>."
                    ));
                }
                i += 2 + end + 1;
            } else {
                let Some(end) = find_tag_end(rest) else {
                    return Err("Unclosed XML opening tag.".into());
                };
                let inside = &rest[1..end];
                let self_closing = inside.trim_end().ends_with('/');
                let name_part = inside
                    .split(|c: char| c.is_whitespace() || c == '/')
                    .next()
                    .unwrap_or("")
                    .trim();
                if name_part.is_empty() {
                    return Err("Empty XML tag name.".into());
                }
                if stack.is_empty() {
                    if saw_root {
                        return Err("XML must contain a single root element.".into());
                    }
                    saw_root = true;
                    root_tag = Some(name_part.to_string());
                }
                if !self_closing {
                    stack.push(name_part.to_string());
                }
                i += end + 1;
            }
        } else {
            let next_lt = input[i..].find('<').map(|off| i + off).unwrap_or(bytes.len());
            i = next_lt;
        }
    }

    if let Some(unclosed) = stack.pop() {
        return Err(format!("Unclosed XML tag <{unclosed}>."));
    }
    root_tag.ok_or_else(|| "Feed XML has no root element.".into())
}

fn find_tag_end(s: &str) -> Option<usize> {
    let mut quote: Option<char> = None;
    for (idx, ch) in s.char_indices() {
        match quote {
            Some(q) if ch == q => quote = None,
            Some(_) => {}
            None if ch == '"' || ch == '\'' => quote = Some(ch),
            None if ch == '>' => return Some(idx),
            None => {}
        }
    }
    None
}

fn extract_attr(attrs: &str, name: &str) -> Option<String> {
    let needle = format!("{name}=");
    let mut rest = attrs;
    while let Some(pos) = rest.find(&needle) {
        let valid_boundary = pos == 0
            || rest.as_bytes()[pos - 1].is_ascii_whitespace();
        let after = &rest[pos + needle.len()..];
        if valid_boundary {
            let trimmed = after.trim_start();
            let quote = trimmed.chars().next()?;
            if quote == '"' || quote == '\'' {
                let inner = &trimmed[1..];
                let end = inner.find(quote)?;
                return Some(unescape_xml(&inner[..end]));
            }
        }
        rest = after;
    }
    None
}

fn extract_element_value(xml: &str, tag: &str) -> Option<String> {
    let open = format!("<{tag}");
    let close = format!("</{tag}>");
    let mut pos = 0;
    while let Some(off) = xml[pos..].find(&open) {
        let start = pos + off;
        let after_name = xml[start + open.len()..].chars().next()?;
        if !matches!(after_name, '>' | ' ' | '\t' | '\r' | '\n' | '/') {
            pos = start + open.len();
            continue;
        }
        let end_rel = find_tag_end(&xml[start..])?;
        let open_end = start + end_rel + 1;
        if xml[start..open_end].trim_end().ends_with("/>") {
            return Some(String::new());
        }
        let close_rel = xml[open_end..].find(&close)?;
        let raw = xml[open_end..open_end + close_rel].trim();
        if let Some(inner) = raw.strip_prefix("<![CDATA[").and_then(|s| s.strip_suffix("]]>")) {
            return Some(inner.trim().to_string());
        }
        return Some(unescape_xml(raw).trim().to_string());
    }
    None
}

fn extract_all_opening_attrs(xml: &str, tag: &str) -> Vec<String> {
    let open = format!("<{tag}");
    let mut out = Vec::new();
    let mut pos = 0;
    while let Some(off) = xml[pos..].find(&open) {
        let start = pos + off;
        let Some(after_name) = xml[start + open.len()..].chars().next() else {
            break;
        };
        if !matches!(after_name, '>' | ' ' | '\t' | '\r' | '\n' | '/') {
            pos = start + open.len();
            continue;
        }
        let Some(end_rel) = find_tag_end(&xml[start..]) else {
            break;
        };
        let attrs = xml[start + open.len()..start + end_rel]
            .trim_end_matches('/')
            .trim()
            .to_string();
        out.push(attrs);
        pos = start + end_rel + 1;
    }
    out
}

fn split_channel_and_items(xml: &str) -> (&str, Vec<&str>) {
    let ch_start = xml.find("<channel").unwrap_or(0);
    let ch_end = xml.rfind("</channel>").unwrap_or(xml.len());
    let channel_slice = &xml[ch_start..ch_end];

    let mut items = Vec::new();
    let mut pos = 0;
    while let Some(off) = channel_slice[pos..].find("<item") {
        let start = pos + off;
        let Some(next) = channel_slice[start + 5..].chars().next() else {
            break;
        };
        if !matches!(next, '>' | ' ' | '\t' | '\r' | '\n') {
            pos = start + 5;
            continue;
        }
        let Some(end_off) = channel_slice[start..].find("</item>") else {
            break;
        };
        let end = start + end_off + "</item>".len();
        items.push(&channel_slice[start..end]);
        pos = end;
    }

    let first_item = channel_slice.find("<item").unwrap_or(channel_slice.len());
    (&channel_slice[..first_item], items)
}

/// Parse and validate a podcast RSS 2.0 + iTunes XML feed for `spotify` or `apple_podcasts`.
pub fn validate_podcast_feed_xml(
    platform: &str,
    xml: &str,
) -> (PodcastFeedInfo, Vec<PreflightCheckItem>) {
    let mut info = PodcastFeedInfo {
        raw_xml: xml.to_string(),
        ..Default::default()
    };
    let mut checks = Vec::new();

    match check_xml_well_formed(xml) {
        Ok(root) if root == "rss" => {
            checks.push(PreflightCheckItem {
                id: "podcast_rss_valid_xml".into(),
                ok: true,
                level: "pass".into(),
                message: "Feed XML is well-formed with <rss> root element.".into(),
                detail: None,
            });
        }
        Ok(root) => {
            checks.push(PreflightCheckItem {
                id: "podcast_rss_valid_xml".into(),
                ok: false,
                level: "block".into(),
                message: format!("Expected <rss> root element, found <{root}>."),
                detail: None,
            });
            return (info, checks);
        }
        Err(err) => {
            checks.push(PreflightCheckItem {
                id: "podcast_rss_valid_xml".into(),
                ok: false,
                level: "block".into(),
                message: err,
                detail: None,
            });
            return (info, checks);
        }
    }

    if let Some(rss_attrs) = extract_all_opening_attrs(xml, "rss").into_iter().next() {
        info.has_rss_2_0 = extract_attr(&rss_attrs, "version").as_deref() == Some("2.0");
        info.has_itunes_ns = rss_attrs.contains("xmlns:itunes");
    }
    if !info.has_rss_2_0 {
        checks.push(PreflightCheckItem {
            id: "podcast_rss_version".into(),
            ok: false,
            level: "block".into(),
            message: "Feed <rss> element must declare version=\"2.0\".".into(),
            detail: None,
        });
    }
    if !info.has_itunes_ns {
        checks.push(PreflightCheckItem {
            id: "podcast_itunes_ns".into(),
            ok: false,
            level: "block".into(),
            message: "Feed <rss> element is missing xmlns:itunes namespace declaration.".into(),
            detail: None,
        });
    }

    let (header, items) = split_channel_and_items(xml);
    info.show_title = extract_element_value(header, "title").filter(|s| !s.is_empty());
    info.link = extract_element_value(header, "link").filter(|s| !s.is_empty());
    info.description = extract_element_value(header, "description").filter(|s| !s.is_empty());
    info.language = extract_element_value(header, "language").filter(|s| !s.is_empty());
    info.itunes_author = extract_element_value(header, "itunes:author").filter(|s| !s.is_empty());
    info.itunes_image_url = extract_all_opening_attrs(header, "itunes:image")
        .into_iter()
        .find_map(|a| extract_attr(&a, "href"))
        .filter(|s| !s.is_empty());
    info.owner_email = extract_element_value(header, "itunes:owner")
        .and_then(|owner_block| extract_element_value(&owner_block, "itunes:email"))
        .or_else(|| extract_element_value(header, "itunes:email"))
        .filter(|s| !s.is_empty());
    info.explicit = extract_element_value(header, "itunes:explicit").filter(|s| !s.is_empty());
    info.categories = extract_all_opening_attrs(header, "itunes:category")
        .into_iter()
        .filter_map(|a| extract_attr(&a, "text"))
        .filter(|s| !s.is_empty())
        .collect();

    for item in items {
        if let Some(guid) = extract_element_value(item, "guid").filter(|s| !s.is_empty()) {
            info.existing_guids.push(guid);
        }
        for attrs in extract_all_opening_attrs(item, "enclosure") {
            if let Some(url) = extract_attr(&attrs, "url").filter(|s| !s.is_empty()) {
                info.existing_enclosure_urls.push(url);
            }
        }
    }

    let missing_required: Vec<&str> = [
        ("title", info.show_title.is_some()),
        ("link", info.link.is_some()),
        ("description", info.description.is_some()),
        ("language", info.language.is_some()),
        ("itunes:author", info.itunes_author.is_some()),
        ("itunes:image", info.itunes_image_url.is_some()),
        ("itunes:owner/itunes:email", info.owner_email.is_some()),
    ]
    .into_iter()
    .filter_map(|(name, ok)| if ok { None } else { Some(name) })
    .collect();

    if !missing_required.is_empty() {
        checks.push(PreflightCheckItem {
            id: "podcast_channel_required_tags".into(),
            ok: false,
            level: "warn".into(),
            message: format!(
                "Feed <channel> is missing recommended/required tags: {}.",
                missing_required.join(", ")
            ),
            detail: None,
        });
    }

    if let Some(ref img) = info.itunes_image_url {
        if !img.starts_with("https://") {
            checks.push(PreflightCheckItem {
                id: "podcast_artwork_https".into(),
                ok: false,
                level: "warn".into(),
                message: "Cover artwork <itunes:image> URL should use HTTPS (1400–3000 px JPEG/PNG).".into(),
                detail: None,
            });
        }
    }

    if platform == "apple_podcasts" {
        if info.categories.is_empty() {
            checks.push(PreflightCheckItem {
                id: "apple_category_taxonomy".into(),
                ok: false,
                level: "warn".into(),
                message: "Apple Podcasts requires at least one official <itunes:category> tag.".into(),
                detail: None,
            });
        } else {
            let invalid: Vec<&str> = info
                .categories
                .iter()
                .map(String::as_str)
                .filter(|c| !validate_apple_category(c))
                .collect();
            if invalid.is_empty() {
                checks.push(PreflightCheckItem {
                    id: "apple_category_taxonomy".into(),
                    ok: true,
                    level: "pass".into(),
                    message: "Apple Podcasts category matches official taxonomy.".into(),
                    detail: None,
                });
            } else {
                checks.push(PreflightCheckItem {
                    id: "apple_category_taxonomy".into(),
                    ok: false,
                    level: "warn".into(),
                    message: format!(
                        "Unrecognized Apple Podcasts category: {}.",
                        invalid.join(", ")
                    ),
                    detail: None,
                });
            }
        }

        match info.explicit.as_deref() {
            Some(v) if validate_apple_explicit(v) => {
                checks.push(PreflightCheckItem {
                    id: "apple_explicit_boolean".into(),
                    ok: true,
                    level: "pass".into(),
                    message: "<itunes:explicit> uses valid lowercase boolean.".into(),
                    detail: None,
                });
            }
            Some(v) => {
                checks.push(PreflightCheckItem {
                    id: "apple_explicit_boolean".into(),
                    ok: false,
                    level: "block".into(),
                    message: format!(
                        "Apple Podcasts requires lowercase true/false for <itunes:explicit> (found \"{v}\")."
                    ),
                    detail: None,
                });
            }
            None => {
                checks.push(PreflightCheckItem {
                    id: "apple_explicit_boolean".into(),
                    ok: false,
                    level: "warn".into(),
                    message: "Add <itunes:explicit> (lowercase true or false) for Apple Podcasts.".into(),
                    detail: None,
                });
            }
        }
    }

    (info, checks)
}

/// Probe a live podcast RSS feed over public HTTPS (5 MB cap, no redirects).
pub fn probe_podcast_feed(
    http: &mut dyn SocialHttpTransport,
    feed_url: &str,
    platform: &str,
) -> Result<(PodcastFeedInfo, Vec<PreflightCheckItem>), SocialAdapterError> {
    let url = validate_feed_url(feed_url)?;
    let resp = http
        .execute_with_headers(&SocialHttpRequest {
            method: "GET".into(),
            url,
            headers: vec![("Accept".into(), "application/rss+xml, application/xml, text/xml".into())],
            body: None,
            form_encoded: false,
            max_response_bytes: Some(PODCAST_MAX_FEED_BYTES),
        })
        .map_err(|e| SocialAdapterError::new("network", e.message))?;

    if (300..400).contains(&resp.status) {
        return Err(SocialAdapterError::new(
            "redirect_not_followed",
            "Feed returned redirect (HTTP 3xx) — paste the final canonical HTTPS URL",
        ));
    }
    if !(200..300).contains(&resp.status) {
        return Err(SocialAdapterError::new(
            "http_error",
            format!("Podcast RSS feed returned HTTP {}.", resp.status),
        ));
    }
    Ok(validate_podcast_feed_xml(platform, &resp.body))
}

/// Probe a public HTTPS audio enclosure URL via `HEAD`, and for `apple_podcasts`
/// verify byte-range (`206 Partial Content` or `Accept-Ranges: bytes`).
pub fn probe_audio_enclosure(
    http: &mut dyn SocialHttpTransport,
    enclosure_url: &str,
    platform: &str,
    existing_enclosures: &[String],
) -> Result<EnclosureProbeResult, SocialAdapterError> {
    let url = enclosure_url.trim();
    let (parsed, _) = crevv_adapters::validate_public_url_443(url, "https").map_err(|_| {
        SocialAdapterError::new(
            "invalid_url",
            "Audio enclosure URL must be a public HTTPS URL on port 443.",
        )
    })?;
    if parsed.fragment().is_some() {
        return Err(SocialAdapterError::new(
            "invalid_url",
            "Audio enclosure URL must not include a fragment.",
        ));
    }

    let mut checks = Vec::new();
    if existing_enclosures.iter().any(|existing| existing == url) {
        checks.push(PreflightCheckItem {
            id: "podcast_enclosure_reused".into(),
            ok: false,
            level: "warn".into(),
            message: "This audio enclosure URL is already used by an existing episode in your feed.".into(),
            detail: None,
        });
    }

    let head = http
        .execute_with_headers(&SocialHttpRequest {
            method: "HEAD".into(),
            url: url.to_string(),
            headers: vec![],
            body: None,
            form_encoded: false,
            max_response_bytes: None,
        })
        .map_err(|e| SocialAdapterError::new("network", e.message))?;

    if (300..400).contains(&head.status) {
        checks.push(PreflightCheckItem {
            id: "podcast_enclosure_https".into(),
            ok: false,
            level: "warn".into(),
            message: "Audio enclosure URL returned HTTP 3xx redirect — use the final canonical HTTPS URL.".into(),
            detail: None,
        });
        return Ok(EnclosureProbeResult {
            checks,
            content_type: None,
            content_length: None,
            byte_range_ok: None,
        });
    }
    if !(200..300).contains(&head.status) {
        checks.push(PreflightCheckItem {
            id: "podcast_enclosure_https".into(),
            ok: false,
            level: "block".into(),
            message: format!("Audio enclosure HEAD check returned HTTP {}.", head.status),
            detail: None,
        });
        return Ok(EnclosureProbeResult {
            checks,
            content_type: None,
            content_length: None,
            byte_range_ok: None,
        });
    }

    let ct = head.header("content-type").map(|s| s.to_ascii_lowercase());
    let len = head
        .header("content-length")
        .and_then(|s| s.trim().parse::<u64>().ok());
    let accept_ranges_bytes = head
        .header("accept-ranges")
        .is_some_and(|v| v.to_ascii_lowercase().contains("bytes"));

    let valid_mime = ct.as_deref().is_some_and(|m| {
        m.starts_with("audio/mpeg")
            || m.starts_with("audio/mp4")
            || m.starts_with("audio/aac")
            || m.starts_with("audio/x-m4a")
            || m.starts_with("audio/ogg")
            || m.starts_with("audio/mp3")
    });
    if valid_mime {
        checks.push(PreflightCheckItem {
            id: "podcast_enclosure_https".into(),
            ok: true,
            level: "pass".into(),
            message: "Audio enclosure is reachable over HTTPS with a supported audio MIME type.".into(),
            detail: None,
        });
    } else {
        checks.push(PreflightCheckItem {
            id: "podcast_enclosure_https".into(),
            ok: false,
            level: "warn".into(),
            message: "Audio enclosure MIME type is not standard MP3/M4A/AAC (expected audio/mpeg, audio/mp4, or audio/aac).".into(),
            detail: ct.clone(),
        });
    }

    let mut byte_range_ok = None;
    if platform == "apple_podcasts" {
        let range_resp = match http.execute_with_headers(&SocialHttpRequest {
            method: "GET".into(),
            url: url.to_string(),
            headers: vec![("Range".into(), "bytes=0-1".into())],
            body: None,
            form_encoded: false,
            max_response_bytes: Some(1024),
        }) {
            Ok(resp) => resp,
            Err(e) if e.kind == SocialHttpErrorKind::ResponseTooLarge => {
                checks.push(PreflightCheckItem {
                    id: "apple_byte_range_206".into(),
                    ok: false,
                    level: "block".into(),
                    message: "Audio host does not support HTTP byte ranges (it ignored Range and returned a large response instead of 206 Partial Content).".into(),
                    detail: None,
                });
                return Ok(EnclosureProbeResult {
                    checks,
                    content_type: ct,
                    content_length: len,
                    byte_range_ok: Some(false),
                });
            }
            Err(e) => return Err(SocialAdapterError::new("network", e.message)),
        };
        let ok = range_resp.status == 206 || accept_ranges_bytes;
        byte_range_ok = Some(ok);
        checks.push(PreflightCheckItem {
            id: "apple_byte_range_206".into(),
            ok,
            level: if ok { "pass" } else { "block" }.into(),
            message: if ok {
                "Audio host supports HTTP byte-range requests (206 Partial Content).".into()
            } else {
                "Audio host did not return HTTP 206 Partial Content or Accept-Ranges: bytes (required by Apple Podcasts).".into()
            },
            detail: None,
        });
    }

    Ok(EnclosureProbeResult {
        checks,
        content_type: ct,
        content_length: len,
        byte_range_ok,
    })
}

/// Generate a unique episode GUID avoiding collisions with existing feed GUIDs.
pub fn generate_unique_guid(platform: &str, title: &str, now_secs: u64, existing: &[String]) -> String {
    let seen: HashSet<&str> = existing.iter().map(String::as_str).collect();
    let slug: String = title
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect::<String>()
        .split('-')
        .filter(|s| !s.is_empty())
        .take(4)
        .collect::<Vec<_>>()
        .join("-");
    let base = if slug.is_empty() {
        format!("{platform}-{now_secs}")
    } else {
        format!("{platform}-{slug}-{now_secs}")
    };
    if !seen.contains(base.as_str()) {
        return base;
    }
    for n in 2..1000 {
        let candidate = format!("{base}-{n}");
        if !seen.contains(candidate.as_str()) {
            return candidate;
        }
    }
    format!("{base}-ep")
}

/// Build the final episode show notes, optionally appending Apple Podcasts Guideline 1.11 disclosure.
pub fn build_episode_show_notes(platform: &str, raw_notes: &str, ai_disclosure_selected: bool) -> String {
    let trimmed = raw_notes.trim();
    if platform == "apple_podcasts" && ai_disclosure_selected {
        if trimmed.contains(APPLE_AI_DISCLOSURE_LINE) {
            trimmed.to_string()
        } else if trimmed.is_empty() {
            APPLE_AI_DISCLOSURE_LINE.to_string()
        } else {
            format!("{trimmed}\n\n{APPLE_AI_DISCLOSURE_LINE}")
        }
    } else {
        trimmed.to_string()
    }
}

/// Build a spec-compliant RSS 2.0 + `<itunes:*>` `<item>` XML snippet.
pub fn build_episode_item_xml(input: &PodcastEpisodeInput) -> (String, String) {
    let show_notes = build_episode_show_notes(
        &input.platform,
        &input.show_notes,
        input.ai_disclosure_selected,
    );
    let explicit = if validate_apple_explicit(&input.explicit) {
        input.explicit.trim()
    } else {
        "false"
    };
    let enclosure_type = input.enclosure_type.as_deref().unwrap_or("audio/mpeg");
    let enclosure_length = input.enclosure_length.unwrap_or(0);

    let mut xml = String::new();
    xml.push_str("  <item>\n");
    xml.push_str(&format!("    <title>{}</title>\n", escape_xml_text(&input.title)));
    xml.push_str(&format!(
        "    <description>{}</description>\n",
        wrap_cdata(&show_notes)
    ));
    xml.push_str(&format!(
        "    <guid isPermaLink=\"false\">{}</guid>\n",
        escape_xml_text(&input.guid)
    ));
    if !input.pub_date_rfc2822.is_empty() {
        xml.push_str(&format!(
            "    <pubDate>{}</pubDate>\n",
            escape_xml_text(&input.pub_date_rfc2822)
        ));
    }
    if !input.enclosure_url.trim().is_empty() {
        xml.push_str(&format!(
            "    <enclosure url=\"{}\" length=\"{}\" type=\"{}\" />\n",
            escape_xml_attr(input.enclosure_url.trim()),
            enclosure_length,
            escape_xml_attr(enclosure_type)
        ));
    }
    xml.push_str(&format!("    <itunes:explicit>{explicit}</itunes:explicit>\n"));
    if let Some(season) = input.season {
        xml.push_str(&format!("    <itunes:season>{season}</itunes:season>\n"));
    }
    if let Some(episode) = input.episode {
        xml.push_str(&format!("    <itunes:episode>{episode}</itunes:episode>\n"));
    }
    if let Some(ref dur) = input.duration {
        let d = dur.trim();
        if !d.is_empty() {
            xml.push_str(&format!(
                "    <itunes:duration>{}</itunes:duration>\n",
                escape_xml_text(d)
            ));
        }
    }
    xml.push_str("  </item>");
    (xml, show_notes)
}

/// Merge an `<item>` XML snippet into an existing feed, or wrap it in a minimal
/// valid RSS 2.0 + `xmlns:itunes` feed document.
pub fn merge_item_into_feed_xml(
    existing_feed_xml: Option<&str>,
    item_xml: &str,
    input: &PodcastEpisodeInput,
) -> String {
    if let Some(existing) = existing_feed_xml {
        if let Some(idx) = existing.rfind("</channel>") {
            let mut out = String::with_capacity(existing.len() + item_xml.len() + 8);
            out.push_str(&existing[..idx]);
            out.push_str(item_xml);
            out.push('\n');
            out.push_str(&existing[idx..]);
            return out;
        }
    }

    let title = input.show_title_fallback.as_deref().unwrap_or("Podcast");
    let link = input.feed_url.as_deref().unwrap_or("https://example.com");
    let category = input
        .primary_category_fallback
        .as_deref()
        .filter(|c| !c.trim().is_empty())
        .unwrap_or("Technology");
    let owner_email = input.owner_email_fallback.as_deref().unwrap_or("");
    let artwork = input.artwork_url_fallback.as_deref().unwrap_or("");

    let mut out = String::new();
    out.push_str("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n");
    out.push_str("<rss version=\"2.0\" xmlns:itunes=\"http://www.itunes.com/dtds/podcast-1.0.dtd\">\n");
    out.push_str("  <channel>\n");
    out.push_str(&format!("    <title>{}</title>\n", escape_xml_text(title)));
    out.push_str(&format!("    <link>{}</link>\n", escape_xml_text(link)));
    out.push_str(&format!(
        "    <description>{}</description>\n",
        wrap_cdata(title)
    ));
    out.push_str("    <language>en-us</language>\n");
    out.push_str(&format!(
        "    <itunes:author>{}</itunes:author>\n",
        escape_xml_text(title)
    ));
    if !owner_email.is_empty() {
        out.push_str(&format!(
            "    <itunes:owner><itunes:email>{}</itunes:email></itunes:owner>\n",
            escape_xml_text(owner_email)
        ));
    }
    if !artwork.is_empty() {
        out.push_str(&format!(
            "    <itunes:image href=\"{}\" />\n",
            escape_xml_attr(artwork)
        ));
    }
    out.push_str(&format!(
        "    <itunes:category text=\"{}\" />\n",
        escape_xml_attr(category)
    ));
    out.push_str(&format!(
        "    <itunes:explicit>{}</itunes:explicit>\n",
        if validate_apple_explicit(&input.explicit) {
            input.explicit.trim()
        } else {
            "false"
        }
    ));
    out.push_str(item_xml);
    out.push_str("\n  </channel>\n</rss>\n");
    out
}

/// Atomically write the merged podcast RSS feed to `<data_root>/exports/podcast/<platform>/feed.xml`.
pub fn write_podcast_feed_export(
    root: &Path,
    platform: &str,
    feed_xml: &str,
) -> Result<PathBuf, SocialAdapterError> {
    let safe_platform = match platform {
        "spotify" | "apple_podcasts" => platform,
        _ => {
            return Err(SocialAdapterError::new(
                "invalid_params",
                "Unsupported podcast platform.",
            ));
        }
    };
    let dir = root.join("exports").join("podcast").join(safe_platform);
    std::fs::create_dir_all(&dir).map_err(|_| {
        SocialAdapterError::new("storage_error", "Could not create podcast export directory.")
    })?;
    let target = dir.join("feed.xml");
    let tmp = dir.join("feed.xml.tmp");
    std::fs::write(&tmp, feed_xml.as_bytes()).map_err(|_| {
        SocialAdapterError::new("storage_error", "Could not write podcast RSS feed export.")
    })?;
    std::fs::rename(&tmp, &target).map_err(|_| {
        SocialAdapterError::new("storage_error", "Could not finalize podcast RSS feed export.")
    })?;
    Ok(target)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE_VALID_FEED: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
  <channel>
    <title>Builder &amp; Craft</title>
    <link>https://example.com/show</link>
    <description><![CDATA[Weekly conversations on software craft.]]></description>
    <language>en-us</language>
    <itunes:author>Studio</itunes:author>
    <itunes:image href="https://cdn.example.com/cover.jpg" />
    <itunes:owner><itunes:email>owner@example.com</itunes:email></itunes:owner>
    <itunes:category text="Technology" />
    <itunes:explicit>false</itunes:explicit>
    <item>
      <title>Episode 1</title>
      <guid isPermaLink="false">ep-001</guid>
      <enclosure url="https://cdn.example.com/ep1.mp3" length="1024" type="audio/mpeg" />
    </item>
  </channel>
</rss>"#;

    #[test]
    fn xml_escaping_and_cdata_splitting_are_safe() {
        assert_eq!(escape_xml_text("a < b & c > d"), "a &lt; b &amp; c &gt; d");
        assert_eq!(escape_xml_attr("x=\"1\"&'2'"), "x=&quot;1&quot;&amp;&apos;2&apos;");
        assert_eq!(wrap_cdata("hello ]]> world"), "<![CDATA[hello ]]]]><![CDATA[> world]]>");
        assert_eq!(unescape_xml("AT&amp;T &lt;ok&gt; &#65;"), "AT&T <ok> A");
    }

    #[test]
    fn validates_well_formed_and_rejects_malformed_rss() {
        let (info, checks) = validate_podcast_feed_xml("apple_podcasts", SAMPLE_VALID_FEED);
        assert!(info.has_rss_2_0);
        assert!(info.has_itunes_ns);
        assert_eq!(info.show_title.as_deref(), Some("Builder & Craft"));
        assert_eq!(info.owner_email.as_deref(), Some("owner@example.com"));
        assert_eq!(info.existing_guids, vec!["ep-001"]);
        assert_eq!(info.existing_enclosure_urls, vec!["https://cdn.example.com/ep1.mp3"]);
        assert!(checks.iter().all(|c| c.level != "block"));

        let (_bad_info, bad_checks) =
            validate_podcast_feed_xml("spotify", "<rss version=\"2.0\"><channel></rss>");
        assert!(bad_checks.iter().any(|c| c.id == "podcast_rss_valid_xml" && c.level == "block"));

        let doctype_xml = r#"<?xml version="1.0"?><!DOCTYPE rss [<!ENTITY xxe "boom">]><rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel></channel></rss>"#;
        let (_dt_info, dt_checks) = validate_podcast_feed_xml("spotify", doctype_xml);
        let dt_err = dt_checks
            .iter()
            .find(|c| c.id == "podcast_rss_valid_xml" && c.level == "block")
            .unwrap();
        assert!(dt_err.message.contains("DOCTYPE"));

        let entity_xml = r#"<?xml version="1.0"?><!entity foo "bar"><rss version="2.0"><channel></channel></rss>"#;
        let (_ent_info, ent_checks) = validate_podcast_feed_xml("apple_podcasts", entity_xml);
        let ent_err = ent_checks
            .iter()
            .find(|c| c.id == "podcast_rss_valid_xml" && c.level == "block")
            .unwrap();
        assert!(ent_err.message.contains("ENTITY"));
    }

    #[test]
    fn validates_apple_taxonomy_and_explicit_boolean() {
        assert!(validate_apple_category("Technology"));
        assert!(validate_apple_category("Business > Entrepreneurship"));
        assert!(!validate_apple_category("NotARealCategory"));
        assert!(validate_apple_explicit("true"));
        assert!(validate_apple_explicit("false"));
        assert!(!validate_apple_explicit("True"));
        assert!(!validate_apple_explicit("yes"));
    }

    #[test]
    fn generates_unique_guid_and_handles_apple_ai_disclosure() {
        let guid = generate_unique_guid(
            "spotify",
            "Ship Fast!",
            1700000000,
            &["spotify-ship-fast-1700000000".into()],
        );
        assert_eq!(guid, "spotify-ship-fast-1700000000-2");

        let unchecked = build_episode_show_notes("apple_podcasts", "Episode summary", false);
        assert!(!unchecked.contains(APPLE_AI_DISCLOSURE_LINE));

        let checked = build_episode_show_notes("apple_podcasts", "Episode summary", true);
        assert!(checked.contains(APPLE_AI_DISCLOSURE_LINE));

        let spotify_checked = build_episode_show_notes("spotify", "Episode summary", true);
        assert!(!spotify_checked.contains(APPLE_AI_DISCLOSURE_LINE));
    }

    #[test]
    fn builds_item_xml_and_merges_into_feed_and_writes_export() {
        let input = PodcastEpisodeInput {
            platform: "apple_podcasts".into(),
            title: "Launch & Learn".into(),
            show_notes: "<p>Takeaways ]]> end</p>".into(),
            enclosure_url: "https://cdn.example.com/ep2.mp3?v=1&t=2".into(),
            enclosure_length: Some(2048),
            enclosure_type: Some("audio/mpeg".into()),
            guid: "apple-ep-2".into(),
            pub_date_rfc2822: "Thu, 31 Dec 2026 04:00:00 GMT".into(),
            explicit: "false".into(),
            season: Some(1),
            episode: Some(2),
            duration: Some("24:10".into()),
            ai_disclosure_selected: true,
            ..Default::default()
        };
        let (item_xml, notes) = build_episode_item_xml(&input);
        assert!(item_xml.contains("<title>Launch &amp; Learn</title>"));
        assert!(item_xml.contains("]]]]><![CDATA[>"));
        assert!(item_xml.contains("enclosure url=\"https://cdn.example.com/ep2.mp3?v=1&amp;t=2\""));
        assert!(item_xml.contains("<itunes:season>1</itunes:season>"));
        assert!(item_xml.contains("<itunes:episode>2</itunes:episode>"));
        assert!(notes.contains(APPLE_AI_DISCLOSURE_LINE));

        let merged = merge_item_into_feed_xml(Some(SAMPLE_VALID_FEED), &item_xml, &input);
        assert!(check_xml_well_formed(&merged).is_ok());

        let tmp = tempfile::tempdir().unwrap();
        let path = write_podcast_feed_export(tmp.path(), "apple_podcasts", &merged).unwrap();
        assert_eq!(path, tmp.path().join("exports/podcast/apple_podcasts/feed.xml"));
        assert!(std::fs::read_to_string(&path).unwrap().contains("apple-ep-2"));
    }
}
