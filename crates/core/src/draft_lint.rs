//! Deterministic post-processing lint for finished drafts.
//!
//! Pure, local checks that run after a draft is generated: platform length
//! limits, hashtag count/format, link format, banned words from a local JSON
//! config, blank lines, repeated punctuation, and mention format. No network
//! calls, no model calls, and no UI or bridge wiring.
//!
//! Each rule is a pure function returning structured [`Issue`] values with a
//! `rule_id`, a `severity` (`error` or `warn`), a `char_offset` (Unicode scalar
//! index into the input text), and a human-readable `message`. Hard failures
//! (length, banned words, malformed links, hard hashtag limits) are `error`;
//! style and format suggestions are `warn`.
//!
//! Length counts grapheme clusters. X uses weighted counting: CJK and emoji
//! grapheme clusters weigh 2, and a valid link token weighs a flat 23. Other
//! platforms count grapheme clusters literally.

use std::fmt;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// Local config file name inside the build's selected data directory.
pub const CONFIG_FILE: &str = "draft-lint.json";

/// Rule id for the platform length check.
pub const RULE_LENGTH: &str = "length";
/// Rule id for the hashtag count check.
pub const RULE_HASHTAG_COUNT: &str = "hashtag_count";
/// Rule id for the hashtag format check.
pub const RULE_HASHTAG_FORMAT: &str = "hashtag_format";
/// Rule id for the link format check.
pub const RULE_LINK_FORMAT: &str = "link_format";
/// Rule id for the banned word check.
pub const RULE_BANNED_WORD: &str = "banned_word";
/// Rule id for the blank line check.
pub const RULE_BLANK_LINES: &str = "blank_lines";
/// Rule id for the repeated punctuation check.
pub const RULE_REPEAT_PUNCT: &str = "repeat_punct";
/// Rule id for the mention format check.
pub const RULE_MENTION_FORMAT: &str = "mention_format";

/// Platform whose length and hashtag limits apply.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Platform {
    X,
    Bluesky,
    Threads,
    Instagram,
    LinkedIn,
    Mastodon,
    Nostr,
    Lemmy,
    Farcaster,
    WordPress,
    Ghost,
    Devto,
    Hashnode,
    Medium,
    Tumblr,
    Telegram,
    Discord,
    Slack,
}

impl Platform {
    /// Maximum post length for this platform (UTF-8 bytes for byte-capped platforms).
    pub fn max_length(self) -> usize {
        match self {
            Platform::X => 280,
            Platform::Bluesky => 300,
            Platform::Threads => 500,
            Platform::Instagram => 2200,
            Platform::LinkedIn => 3000,
            Platform::Mastodon => 500,
            Platform::Nostr => 8000,
            Platform::Lemmy => 10_000,
            Platform::Farcaster => 320,
            Platform::WordPress => 100_000,
            Platform::Ghost => 100_000,
            Platform::Devto => 100_000,
            Platform::Hashnode => 100_000,
            Platform::Medium => 100_000,
            Platform::Tumblr => 1_000_000,
            Platform::Telegram => 4096,
            Platform::Discord => 2000,
            Platform::Slack => 40_000,
        }
    }

    /// Human-readable platform name used in issue messages.
    pub fn name(self) -> &'static str {
        match self {
            Platform::X => "X",
            Platform::Bluesky => "Bluesky",
            Platform::Threads => "Threads",
            Platform::Instagram => "Instagram",
            Platform::LinkedIn => "LinkedIn",
            Platform::Mastodon => "Mastodon",
            Platform::Nostr => "Nostr",
            Platform::Lemmy => "Lemmy",
            Platform::Farcaster => "Farcaster",
            Platform::WordPress => "WordPress",
            Platform::Ghost => "Ghost",
            Platform::Devto => "Dev.to",
            Platform::Hashnode => "Hashnode",
            Platform::Medium => "Medium",
            Platform::Tumblr => "Tumblr",
            Platform::Telegram => "Telegram",
            Platform::Discord => "Discord",
            Platform::Slack => "Slack",
        }
    }

    /// Parse a platform name; accepts common aliases such as `twitter` and `ig`.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "x" | "twitter" => Some(Platform::X),
            "bluesky" | "bsky" => Some(Platform::Bluesky),
            "threads" => Some(Platform::Threads),
            "instagram" | "ig" => Some(Platform::Instagram),
            "linkedin" => Some(Platform::LinkedIn),
            "mastodon" => Some(Platform::Mastodon),
            "nostr" => Some(Platform::Nostr),
            "lemmy" => Some(Platform::Lemmy),
            "farcaster" | "warpcast" => Some(Platform::Farcaster),
            "wordpress" | "wp" => Some(Platform::WordPress),
            "ghost" => Some(Platform::Ghost),
            "devto" | "dev.to" => Some(Platform::Devto),
            "hashnode" => Some(Platform::Hashnode),
            "medium" => Some(Platform::Medium),
            "tumblr" => Some(Platform::Tumblr),
            "telegram" | "tg" => Some(Platform::Telegram),
            "discord" => Some(Platform::Discord),
            "slack" => Some(Platform::Slack),
            _ => None,
        }
    }
}

/// How serious a lint finding is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    Error,
    Warn,
}

/// One structured lint finding.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Issue {
    pub rule_id: &'static str,
    pub severity: Severity,
    /// Unicode scalar index into the linted text.
    pub char_offset: usize,
    pub message: String,
}

/// Local lint configuration loaded from [`CONFIG_FILE`].
#[derive(Debug, Clone, PartialEq, Eq, Default, Deserialize)]
pub struct LintConfig {
    #[serde(default)]
    pub banned_words: Vec<String>,
}

/// Why loading the local lint config failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigError {
    pub message: String,
}

impl ConfigError {
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for ConfigError {}

/// Result of running lint with config loaded from a directory.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LintOutcome {
    pub issues: Vec<Issue>,
    /// Present when the config file exists but could not be parsed; the
    /// `banned_word` rule is skipped in that case.
    pub config_error: Option<String>,
}

/// Config file path under a data directory root.
pub fn config_path(root: &Path) -> PathBuf {
    root.join(CONFIG_FILE)
}

/// Load lint config from `root`.
///
/// A missing file is an empty config (no banned words), not an error. A
/// present-but-damaged file is a readable error so the caller can report it
/// and skip the banned-word rule.
pub fn load_config(root: &Path) -> Result<LintConfig, ConfigError> {
    let path = config_path(root);
    let text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(LintConfig::default()),
        Err(err) => return Err(ConfigError::new(format!("Failed to read lint config: {err}"))),
    };
    serde_json::from_str(&text)
        .map_err(|err| ConfigError::new(format!("Lint config is corrupted. Check {CONFIG_FILE}: {err}")))
}

/// Run every lint rule on `text`.
pub fn lint(text: &str, platform: Platform, config: &LintConfig) -> Vec<Issue> {
    lint_rules(text, platform, Some(config))
}

/// Load config from `root` and run lint.
///
/// When the config file is damaged, the returned outcome reports the error in
/// `config_error` and skips the banned-word rule while still running every
/// other rule.
pub fn lint_with_config_dir(text: &str, platform: Platform, root: &Path) -> LintOutcome {
    match load_config(root) {
        Ok(config) => LintOutcome {
            issues: lint_rules(text, platform, Some(&config)),
            config_error: None,
        },
        Err(err) => LintOutcome {
            issues: lint_rules(text, platform, None),
            config_error: Some(err.message),
        },
    }
}

fn lint_rules(text: &str, platform: Platform, config: Option<&LintConfig>) -> Vec<Issue> {
    let mut issues = Vec::new();
    issues.extend(check_length(text, platform));
    issues.extend(check_hashtag_count(text, platform));
    issues.extend(check_hashtag_format(text));
    issues.extend(check_link_format(text));
    if let Some(config) = config {
        issues.extend(check_banned_word(text, config));
    }
    issues.extend(check_blank_lines(text));
    issues.extend(check_repeat_punct(text));
    issues.extend(check_mention_format(text));
    issues.sort_by(|a, b| {
        a.char_offset
            .cmp(&b.char_offset)
            .then_with(|| a.rule_id.cmp(b.rule_id))
    });
    issues
}

// ---------------------------------------------------------------------------
// Shared scanning helpers
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct LinkSpan {
    start: usize,
    end: usize,
    valid: bool,
    reason: Option<&'static str>,
}

fn is_ascii_alpha(c: char) -> bool {
    c.is_ascii_alphabetic()
}

fn is_url_terminator(c: char) -> bool {
    c.is_whitespace()
        || c.is_control()
        || matches!(c, '<' | '>' | '"' | '\'' | '“' | '”' | '‘' | '’')
}

fn count_char(chars: &[char], start: usize, end: usize, target: char) -> usize {
    chars[start..end].iter().filter(|&&c| c == target).count()
}

fn trim_trailing_punct(chars: &[char], start: usize, mut end: usize) -> usize {
    while end > start {
        let c = chars[end - 1];
        let trim = match c {
            '.' | ',' | ';' | ':' | '!' | '?' | '。' | '，' | '；' | '：' | '！' | '？' | '、' => {
                true
            }
            ')' => count_char(chars, start, end, '(') < count_char(chars, start, end, ')'),
            ']' => count_char(chars, start, end, '[') < count_char(chars, start, end, ']'),
            '}' => count_char(chars, start, end, '{') < count_char(chars, start, end, '}'),
            _ => false,
        };
        if trim {
            end -= 1;
        } else {
            break;
        }
    }
    end
}

fn is_www_at(chars: &[char], i: usize) -> bool {
    i + 3 < chars.len()
        && chars[i].eq_ignore_ascii_case(&'w')
        && chars[i + 1].eq_ignore_ascii_case(&'w')
        && chars[i + 2].eq_ignore_ascii_case(&'w')
        && chars[i + 3] == '.'
}

fn is_www_boundary(prev: char) -> bool {
    !(prev.is_alphanumeric() || matches!(prev, '_' | '.' | '/' | '@'))
}

fn matches_web_scheme_at(chars: &[char], i: usize) -> Option<(&'static str, usize)> {
    for scheme in ["https", "http"] {
        let len = scheme.len();
        if i + len < chars.len()
            && chars[i..i + len]
                .iter()
                .zip(scheme.chars())
                .all(|(c, expected)| c.eq_ignore_ascii_case(&expected))
            && chars[i + len] == ':'
        {
            return Some((scheme, i + len));
        }
    }
    None
}

fn is_scheme_boundary(prev: char) -> bool {
    !(prev.is_ascii_alphanumeric() || matches!(prev, '+' | '-' | '.'))
}

fn scan_token_end(chars: &[char], start: usize, from: usize) -> usize {
    let n = chars.len();
    let mut end = from;
    while end < n && !is_url_terminator(chars[end]) {
        end += 1;
    }
    trim_trailing_punct(chars, start, end)
}

fn scan_links(chars: &[char]) -> Vec<LinkSpan> {
    let mut spans = Vec::new();
    let n = chars.len();
    let mut i = 0;
    while i < n {
        if let Some((scheme, colon)) = matches_web_scheme_at(chars, i) {
            let has_slashes = colon + 2 < n && chars[colon + 1] == '/' && chars[colon + 2] == '/';
            let malformed = !has_slashes && colon + 1 < n && !chars[colon + 1].is_whitespace();
            if has_slashes || malformed {
                let token_start = i;
                let token_end = scan_token_end(
                    chars,
                    token_start,
                    if has_slashes { colon + 3 } else { colon + 1 },
                );
                let token: String = chars[token_start..token_end].iter().collect();
                let reason = validate_url(&token, scheme, false);
                spans.push(LinkSpan {
                    start: token_start,
                    end: token_end,
                    valid: reason.is_none(),
                    reason,
                });
                i = token_end.max(i + 1);
                continue;
            }
        }
        if is_ascii_alpha(chars[i]) && (i == 0 || is_scheme_boundary(chars[i - 1])) {
            let mut j = i + 1;
            while j < n && (chars[j].is_ascii_alphanumeric() || matches!(chars[j], '+' | '-' | '.'))
            {
                j += 1;
            }
            if j + 2 < n && chars[j] == ':' && chars[j + 1] == '/' && chars[j + 2] == '/' {
                let lower: String = chars[i..j].iter().collect::<String>().to_ascii_lowercase();
                if !(lower.ends_with("http") || lower.ends_with("https")) {
                    let token_start = i;
                    let token_end = scan_token_end(chars, token_start, j + 3);
                    spans.push(LinkSpan {
                        start: token_start,
                        end: token_end,
                        valid: false,
                        reason: Some("Unsupported link scheme"),
                    });
                    i = token_end.max(i + 1);
                    continue;
                }
            }
        }
        if is_www_at(chars, i) && (i == 0 || is_www_boundary(chars[i - 1])) {
            let token_start = i;
            let token_end = scan_token_end(chars, token_start, i + 4);
            let token: String = chars[token_start..token_end].iter().collect();
            let reason = validate_url(&token, "http", true);
            spans.push(LinkSpan {
                start: token_start,
                end: token_end,
                valid: reason.is_none(),
                reason,
            });
            i = token_end.max(i + 1);
            continue;
        }
        i += 1;
    }
    spans
}

fn valid_port(port: &str) -> bool {
    !port.is_empty()
        && port.len() <= 5
        && port.chars().all(|c| c.is_ascii_digit())
        && matches!(port.parse::<u16>(), Ok(value) if value > 0)
}

fn valid_host(host: &str) -> bool {
    if host.is_empty() || host.len() > 253 {
        return false;
    }
    if host.chars().all(|c| c.is_ascii_digit() || c == '.') {
        let parts: Vec<&str> = host.split('.').collect();
        if parts.len() != 4 {
            return false;
        }
        return parts
            .iter()
            .all(|part| !part.is_empty() && part.len() <= 3 && part.parse::<u8>().is_ok());
    }
    let labels: Vec<&str> = host.split('.').collect();
    if labels.len() < 2 {
        return false;
    }
    for label in &labels {
        if label.is_empty() || label.chars().count() > 63 {
            return false;
        }
        if label.starts_with('-') || label.ends_with('-') {
            return false;
        }
        if !label.chars().all(|c| c.is_alphanumeric() || c == '-') {
            return false;
        }
    }
    let Some(tld) = labels.last() else {
        return false;
    };
    let tld_chars: Vec<char> = tld.chars().collect();
    if tld_chars.len() < 2 {
        return false;
    }
    if tld.starts_with("xn--") {
        tld_chars.len() > 4
            && tld_chars
                .iter()
                .all(|c| c.is_ascii_alphanumeric() || *c == '-')
    } else {
        tld_chars.iter().all(|c| c.is_alphabetic())
    }
}

fn validate_url(token: &str, scheme: &str, implicit_scheme: bool) -> Option<&'static str> {
    let rest = if implicit_scheme {
        token
    } else {
        if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
            return Some("Unsupported link scheme");
        }
        match token.find("://") {
            Some(pos) => &token[pos + 3..],
            None => return Some("Invalid link format"),
        }
    };
    if rest.is_empty() {
        return Some("Link is missing a hostname");
    }
    if rest.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Some("Link contains whitespace or control characters");
    }
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    let tail = &rest[authority_end..];
    if authority.is_empty() {
        return Some("Link is missing a hostname");
    }
    let host_port = match authority.rsplit_once('@') {
        Some((userinfo, host_port)) => {
            if userinfo.is_empty() || userinfo.contains('@') {
                return Some("Invalid link userinfo format");
            }
            host_port
        }
        None => authority,
    };
    if host_port.is_empty() {
        return Some("Link is missing a hostname");
    }
    if let Some(bracketed) = host_port.strip_prefix('[') {
        let Some(close) = bracketed.find(']') else {
            return Some("IPv6 host is missing closing ]");
        };
        let ip = &bracketed[..close];
        let after = &bracketed[close + 1..];
        if ip.is_empty()
            || !ip.contains(':')
            || !ip
                .chars()
                .all(|c| c.is_ascii_hexdigit() || matches!(c, ':' | '.' | '%'))
        {
            return Some("Invalid IPv6 host format");
        }
        if !after.is_empty() {
            let Some(port) = after.strip_prefix(':') else {
                return Some("Invalid link port format");
            };
            if !valid_port(port) {
                return Some("Invalid link port format");
            }
        }
    } else {
        let (host, port) = match host_port.rsplit_once(':') {
            Some((host, port)) => (host, Some(port)),
            None => (host_port, None),
        };
        if host.contains(':') {
            return Some("Invalid link host format");
        }
        if let Some(port) = port {
            if !valid_port(port) {
                return Some("Invalid link port format");
            }
        }
        if !valid_host(host) {
            return Some("Invalid link host format");
        }
    }
    let tail_chars: Vec<char> = tail.chars().collect();
    let mut k = 0;
    while k < tail_chars.len() {
        if tail_chars[k] == '%' {
            if k + 2 >= tail_chars.len()
                || !tail_chars[k + 1].is_ascii_hexdigit()
                || !tail_chars[k + 2].is_ascii_hexdigit()
            {
                return Some("Invalid percent-encoding in link");
            }
            k += 3;
        } else {
            k += 1;
        }
    }
    None
}

fn in_link_spans(idx: usize, links: &[LinkSpan]) -> bool {
    links.iter().any(|link| idx >= link.start && idx < link.end)
}

// ---------------------------------------------------------------------------
// Grapheme clusters, CJK/emoji weighting
// ---------------------------------------------------------------------------

fn is_regional_indicator(c: char) -> bool {
    let u = c as u32;
    (0x1F1E6..=0x1F1FF).contains(&u)
}

fn is_hangul_l(c: char) -> bool {
    let u = c as u32;
    (0x1100..=0x115F).contains(&u) || (0xA960..=0xA97C).contains(&u)
}

fn is_hangul_v(c: char) -> bool {
    let u = c as u32;
    (0x1160..=0x11A7).contains(&u) || (0xD7B0..=0xD7C6).contains(&u)
}

fn is_hangul_t(c: char) -> bool {
    let u = c as u32;
    (0x11A8..=0x11FF).contains(&u) || (0xD7CB..=0xD7FB).contains(&u)
}

fn is_extend(c: char) -> bool {
    let u = c as u32;
    matches!(
        u,
        0x0300..=0x036F
            | 0x0483..=0x0489
            | 0x0591..=0x05BD
            | 0x05BF
            | 0x05C1..=0x05C2
            | 0x05C4..=0x05C5
            | 0x05C7
            | 0x0610..=0x061A
            | 0x064B..=0x065F
            | 0x0670
            | 0x06D6..=0x06DC
            | 0x06DF..=0x06E4
            | 0x06E7..=0x06E8
            | 0x06EA..=0x06ED
            | 0x0E31
            | 0x0E34..=0x0E3A
            | 0x0E47..=0x0E4E
            | 0x1AB0..=0x1AFF
            | 0x1DC0..=0x1DFF
            | 0x20D0..=0x20FF
            | 0xFE00..=0xFE0F
            | 0xFE20..=0xFE2F
            | 0x1F3FB..=0x1F3FF
            | 0xE0100..=0xE01EF
            | 0xE0020..=0xE007F
    )
}

fn grapheme_clusters(chars: &[char]) -> Vec<(usize, usize)> {
    let mut clusters = Vec::new();
    let n = chars.len();
    let mut i = 0;
    while i < n {
        let start = i;
        let c = chars[i];
        i += 1;
        if c == '\r' && i < n && chars[i] == '\n' {
            i += 1;
            clusters.push((start, i));
            continue;
        }
        if is_regional_indicator(c) {
            if i < n && is_regional_indicator(chars[i]) {
                i += 1;
            }
            clusters.push((start, i));
            continue;
        }
        loop {
            if i < n && is_extend(chars[i]) {
                i += 1;
                continue;
            }
            if i < n && chars[i] == '\u{200D}' {
                if i + 1 < n && !chars[i + 1].is_control() {
                    i += 2;
                } else {
                    i += 1;
                }
                continue;
            }
            if i < n {
                let prev = chars[i - 1];
                let next = chars[i];
                let hangul_joins = (is_hangul_l(prev) && (is_hangul_l(next) || is_hangul_v(next)))
                    || (is_hangul_v(prev) && (is_hangul_v(next) || is_hangul_t(next)))
                    || (is_hangul_t(prev) && is_hangul_t(next));
                if hangul_joins {
                    i += 1;
                    continue;
                }
            }
            break;
        }
        clusters.push((start, i));
    }
    clusters
}

fn grapheme_count(chars: &[char]) -> usize {
    grapheme_clusters(chars).len()
}

/// Count Unicode grapheme clusters using the same segmentation rules as
/// platform length checks (used by Bluesky publish preflight).
pub fn count_graphemes(text: &str) -> usize {
    let chars: Vec<char> = text.chars().collect();
    grapheme_count(&chars)
}

fn is_cjk(c: char) -> bool {
    let u = c as u32;
    matches!(
        u,
        0x1100..=0x11FF
            | 0x2E80..=0x2FFF
            | 0x3000..=0x303F
            | 0x3040..=0x30FF
            | 0x3100..=0x312F
            | 0x3130..=0x318F
            | 0x3190..=0x31FF
            | 0x3200..=0x33FF
            | 0x3400..=0x4DBF
            | 0x4E00..=0x9FFF
            | 0xA000..=0xA4CF
            | 0xA960..=0xA97F
            | 0xAC00..=0xD7AF
            | 0xF900..=0xFAFF
            | 0xFE30..=0xFE4F
            | 0xFF00..=0xFFEF
            | 0x20000..=0x3FFFF
    )
}

fn is_emoji(c: char) -> bool {
    let u = c as u32;
    matches!(
        u,
        0x00A9
            | 0x00AE
            | 0x203C
            | 0x2049
            | 0x2122
            | 0x2139
            | 0x2300..=0x23FF
            | 0x2600..=0x27BF
            | 0x2934..=0x2935
            | 0x2B00..=0x2BFF
            | 0x3030
            | 0x303D
            | 0x3297
            | 0x3299
            | 0x1F000..=0x1FAFF
            | 0xFE0F
            | 0x20E3
    )
}

fn weighted_x_length(chars: &[char], links: &[LinkSpan]) -> usize {
    let clusters = grapheme_clusters(chars);
    let valid_links: Vec<(usize, usize)> = links
        .iter()
        .filter(|link| link.valid)
        .map(|link| (link.start, link.end))
        .collect();
    let mut total = 0;
    for (start, end) in clusters {
        if let Some((link_start, _)) = valid_links
            .iter()
            .find(|(link_start, link_end)| start >= *link_start && start < *link_end)
        {
            if start == *link_start {
                total += 23;
            }
            continue;
        }
        let cluster = &chars[start..end];
        if cluster.iter().any(|c| is_cjk(*c) || is_emoji(*c)) {
            total += 2;
        } else {
            total += 1;
        }
    }
    total
}

// ---------------------------------------------------------------------------
// Rule: length
// ---------------------------------------------------------------------------

/// Compute X's weighted character count (links = 23, CJK/emoji = 2, rest = 1).
pub fn x_weighted_length(text: &str) -> usize {
    let chars: Vec<char> = text.chars().collect();
    let links = scan_links(&chars);
    weighted_x_length(&chars, &links)
}

/// Platform length limit. X uses weighted counting; Farcaster/Nostr/Tumblr count
/// UTF-8 bytes; other platforms count grapheme clusters.
pub fn check_length(text: &str, platform: Platform) -> Vec<Issue> {
    let chars: Vec<char> = text.chars().collect();
    let (measured, unit) = match platform {
        Platform::X => {
            let links = scan_links(&chars);
            (weighted_x_length(&chars, &links), "character")
        }
        Platform::Farcaster | Platform::Nostr | Platform::Tumblr => (text.len(), "byte"),
        _ => (grapheme_count(&chars), "character"),
    };
    let limit = platform.max_length();
    if measured > limit {
        vec![Issue {
            rule_id: RULE_LENGTH,
            severity: Severity::Error,
            char_offset: 0,
            message: format!(
                "Exceeds {} {} limit: {} / {}",
                platform.name(),
                unit,
                measured,
                limit
            ),
        }]
    } else {
        Vec::new()
    }
}

// ---------------------------------------------------------------------------
// Rules: hashtags
// ---------------------------------------------------------------------------

struct Hashtag {
    start: usize,
    body: String,
}

fn is_hashtag_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

fn scan_hashtags(chars: &[char], links: &[LinkSpan]) -> Vec<Hashtag> {
    let mut out = Vec::new();
    let n = chars.len();
    let mut i = 0;
    while i < n {
        if chars[i] == '#' && !in_link_spans(i, links) {
            let prev_blocks = i > 0
                && (chars[i - 1].is_ascii_alphanumeric()
                    || chars[i - 1] == '_'
                    || chars[i - 1] == '#');
            if !prev_blocks {
                let mut j = i + 1;
                while j < n && is_hashtag_char(chars[j]) {
                    j += 1;
                }
                out.push(Hashtag {
                    start: i,
                    body: chars[i + 1..j].iter().collect(),
                });
                i = j.max(i + 1);
                continue;
            }
        }
        i += 1;
    }
    out
}

fn hashtag_limit(platform: Platform) -> (usize, Severity) {
    match platform {
        Platform::X => (2, Severity::Warn),
        Platform::Bluesky => (3, Severity::Warn),
        Platform::Threads => (1, Severity::Error),
        Platform::Instagram => (30, Severity::Error),
        Platform::LinkedIn => (5, Severity::Warn),
        Platform::Mastodon => (5, Severity::Warn),
        Platform::Nostr => (10, Severity::Warn),
        Platform::Lemmy => (5, Severity::Warn),
        Platform::Farcaster => (3, Severity::Warn),
        Platform::WordPress => (10, Severity::Warn),
        Platform::Ghost => (10, Severity::Warn),
        Platform::Devto => (4, Severity::Error),
        Platform::Hashnode => (5, Severity::Warn),
        Platform::Medium => (5, Severity::Warn),
        Platform::Tumblr => (30, Severity::Warn),
        Platform::Telegram => (10, Severity::Warn),
        Platform::Discord => (10, Severity::Warn),
        Platform::Slack => (10, Severity::Warn),
    }
}

/// Hashtag count limit per platform.
pub fn check_hashtag_count(text: &str, platform: Platform) -> Vec<Issue> {
    let chars: Vec<char> = text.chars().collect();
    let links = scan_links(&chars);
    let tags: Vec<Hashtag> = scan_hashtags(&chars, &links)
        .into_iter()
        .filter(|tag| tag.body.chars().any(|c| c.is_alphanumeric()))
        .collect();
    let (limit, severity) = hashtag_limit(platform);
    if tags.len() > limit {
        vec![Issue {
            rule_id: RULE_HASHTAG_COUNT,
            severity,
            char_offset: tags[limit].start,
            message: format!(
                "{} hashtag count {} exceeds limit of {}",
                platform.name(),
                tags.len(),
                limit
            ),
        }]
    } else {
        Vec::new()
    }
}

/// Hashtag format: `#` must be followed by a label containing at least one
/// letter (not a bare `#` and not digits only).
pub fn check_hashtag_format(text: &str) -> Vec<Issue> {
    let chars: Vec<char> = text.chars().collect();
    let links = scan_links(&chars);
    let mut issues = Vec::new();
    for tag in scan_hashtags(&chars, &links) {
        if tag.body.is_empty() {
            issues.push(Issue {
                rule_id: RULE_HASHTAG_FORMAT,
                severity: Severity::Warn,
                char_offset: tag.start,
                message: "Hashtag is missing a label".to_string(),
            });
        } else if !tag.body.chars().any(|c| c.is_alphabetic()) {
            issues.push(Issue {
                rule_id: RULE_HASHTAG_FORMAT,
                severity: Severity::Warn,
                char_offset: tag.start,
                message: format!("Hashtag \"#{}\" must include a letter", tag.body),
            });
        }
    }
    issues
}

// ---------------------------------------------------------------------------
// Rule: link format
// ---------------------------------------------------------------------------

/// Link format check. Only `http://`, `https://`, and `www.` links are
/// recognized; validation is purely syntactic and never touches the network.
pub fn check_link_format(text: &str) -> Vec<Issue> {
    let chars: Vec<char> = text.chars().collect();
    let links = scan_links(&chars);
    let mut issues = Vec::new();
    for link in links {
        if let Some(reason) = link.reason {
            issues.push(Issue {
                rule_id: RULE_LINK_FORMAT,
                severity: Severity::Error,
                char_offset: link.start,
                message: reason.to_string(),
            });
        }
    }
    issues
}

// ---------------------------------------------------------------------------
// Rule: banned words
// ---------------------------------------------------------------------------

fn lowercase_chars(text: &str) -> Vec<(char, usize)> {
    let mut out = Vec::new();
    for (idx, c) in text.chars().enumerate() {
        for lower in c.to_lowercase() {
            out.push((lower, idx));
        }
    }
    out
}

/// Banned word check. Matching is case-insensitive substring matching against
/// `config.banned_words`; blank entries are ignored.
pub fn check_banned_word(text: &str, config: &LintConfig) -> Vec<Issue> {
    let haystack = lowercase_chars(text);
    let mut issues = Vec::new();
    for word in &config.banned_words {
        if word.trim().is_empty() {
            continue;
        }
        let needle: Vec<char> = word.chars().flat_map(|c| c.to_lowercase()).collect();
        if needle.is_empty() {
            continue;
        }
        let mut pos = 0;
        while pos + needle.len() <= haystack.len() {
            let matched = haystack[pos..pos + needle.len()]
                .iter()
                .zip(needle.iter())
                .all(|((found, _), expected)| found == expected);
            if matched {
                issues.push(Issue {
                    rule_id: RULE_BANNED_WORD,
                    severity: Severity::Error,
                    char_offset: haystack[pos].1,
                    message: format!("Contains banned word \"{}\"", word),
                });
                pos += needle.len();
            } else {
                pos += 1;
            }
        }
    }
    issues.sort_by_key(|issue| issue.char_offset);
    issues
}

// ---------------------------------------------------------------------------
// Rule: blank lines
// ---------------------------------------------------------------------------

/// Blank line check: two or more consecutive blank lines (whitespace-only
/// lines count as blank) produce one warning per run.
pub fn check_blank_lines(text: &str) -> Vec<Issue> {
    let mut lines: Vec<(usize, bool)> = Vec::new();
    let mut start = 0usize;
    let mut content = String::new();
    for (idx, c) in text.chars().enumerate() {
        if c == '\n' {
            lines.push((start, content.trim().is_empty()));
            content.clear();
            start = idx + 1;
        } else {
            content.push(c);
        }
    }
    if !text.is_empty() && !text.ends_with('\n') {
        lines.push((start, content.trim().is_empty()));
    }
    let mut issues = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        if !lines[i].1 {
            i += 1;
            continue;
        }
        let run_start = i;
        while i < lines.len() && lines[i].1 {
            i += 1;
        }
        let run_len = i - run_start;
        if run_len >= 2 {
            issues.push(Issue {
                rule_id: RULE_BLANK_LINES,
                severity: Severity::Warn,
                char_offset: lines[run_start].0,
                message: format!("{} consecutive blank lines", run_len),
            });
        }
    }
    issues
}

// ---------------------------------------------------------------------------
// Rule: repeated punctuation
// ---------------------------------------------------------------------------

fn is_repeatable_punct(c: char) -> bool {
    matches!(
        c,
        '!' | '?' | '.' | ',' | ';' | ':' | '！' | '？' | '。' | '，' | '；' | '：'
    )
}

/// Repeated punctuation check: two or more identical punctuation marks in a
/// row warn, except a three-dot ellipsis (`...`).
pub fn check_repeat_punct(text: &str) -> Vec<Issue> {
    let chars: Vec<char> = text.chars().collect();
    let mut issues = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if is_repeatable_punct(c) {
            let mut j = i + 1;
            while j < chars.len() && chars[j] == c {
                j += 1;
            }
            let run = j - i;
            let is_ellipsis = c == '.' && run == 3;
            if run >= 2 && !is_ellipsis {
                issues.push(Issue {
                    rule_id: RULE_REPEAT_PUNCT,
                    severity: Severity::Warn,
                    char_offset: i,
                    message: format!("Repeated punctuation \"{}\" x{}", c, run),
                });
            }
            i = j;
        } else {
            i += 1;
        }
    }
    issues
}

// ---------------------------------------------------------------------------
// Rule: mentions
// ---------------------------------------------------------------------------

fn is_handle_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == '.'
}

fn mention_problem(body: &str) -> Option<String> {
    if body.is_empty() {
        return Some("Mention is missing a handle".to_string());
    }
    if body.chars().count() > 30 {
        return Some("Mention handle exceeds 30 characters".to_string());
    }
    if body.starts_with('.') || body.ends_with('.') || body.contains("..") {
        return Some("Invalid dot placement in mention handle".to_string());
    }
    if !body.chars().any(|c| c.is_ascii_alphabetic()) {
        return Some("Mention handle must include a letter".to_string());
    }
    None
}

/// Mention format check: `@` must be followed by a 1-30 character handle with
/// at least one letter (letters, digits, underscores, and inner dots allowed).
/// Email addresses and mentions inside links are ignored.
pub fn check_mention_format(text: &str) -> Vec<Issue> {
    let chars: Vec<char> = text.chars().collect();
    let links = scan_links(&chars);
    let mut issues = Vec::new();
    let n = chars.len();
    let mut i = 0;
    while i < n {
        if chars[i] == '@' && !in_link_spans(i, &links) {
            let prev_blocks = i > 0
                && (chars[i - 1].is_ascii_alphanumeric()
                    || matches!(chars[i - 1], '_' | '.' | '@'));
            if !prev_blocks {
                let mut j = i + 1;
                while j < n && is_handle_char(chars[j]) {
                    j += 1;
                }
                while j > i + 1 && chars[j - 1] == '.' {
                    j -= 1;
                }
                let body: String = chars[i + 1..j].iter().collect();
                if let Some(message) = mention_problem(&body) {
                    issues.push(Issue {
                        rule_id: RULE_MENTION_FORMAT,
                        severity: Severity::Warn,
                        char_offset: i,
                        message,
                    });
                }
                i = j.max(i + 1);
                continue;
            }
        }
        i += 1;
    }
    issues
}

// ---------------------------------------------------------------------------
// 选题闭环第五类 lint：QMN 五项（并入 CV-38 四道，四道不减）
// 规格 §5.2 / AC-VT-6：不新建 lint 模块、不新增 bridge 方法；在草稿完成态
// lint 结果中追加 qmn_check 字段。四道确定性 lint（字数/平台长度、违禁与
// 绝对化用语、AI 味词表、结构项）仍随完成态产出，本处只做分类记录 + 追加。
// ---------------------------------------------------------------------------

/// I1 四道确定性 lint 的分类 id（不得缩减为仅 QMN）。
pub const BATCH2_FOUR_LINT_IDS: [&str; 4] = [
    "length_platform",
    "banned_absolute",
    "ai_flavor",
    "structure",
];

/// QMN 五项（值得收藏分享 / 承诺清晰 / 陌生人看懂 / 具体收益 / 高于同类平均）。
pub const QMN_ITEM_IDS: [&str; 5] = [
    "worth_save_share",
    "clear_promise",
    "stranger_understands",
    "concrete_benefit",
    "above_average",
];

/// AI 味词表（英文市场优先；命中即记为 ai_flavor 类问题，warn 级）。
const AI_FLAVOR_TERMS: [&str; 6] = [
    "game-changer",
    "in today's fast-paced world",
    "delve into",
    "tapestry",
    "let's dive in",
    "unlock the power",
];

/// QMN 单项结果：id / label / pass / 理由，缺项判 FAIL。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct QmnItemResult {
    pub id: &'static str,
    pub label: &'static str,
    pub pass: bool,
    pub reason: String,
}

/// 四道 lint 分类结果（每类必存在，带该类命中数）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CoreLintCategory {
    pub id: &'static str,
    pub issue_count: usize,
}

/// 草稿完成态 lint 结果：四道核心分类 + 追加第五类 qmn_check。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Batch2LintOutcome {
    pub four_core_lints: Vec<CoreLintCategory>,
    pub qmn_check: Vec<QmnItemResult>,
    pub issues: Vec<Issue>,
}

impl Batch2LintOutcome {
    /// 四道核心 lint 结果必须全部存在（AC-VT-6 断言用）。
    pub fn has_all_four_core_lints(&self) -> bool {
        BATCH2_FOUR_LINT_IDS
            .iter()
            .all(|id| self.four_core_lints.iter().any(|c| c.id == *id))
    }
    /// QMN 五项必须齐全（缺项判 FAIL）。
    pub fn has_all_qmn_items(&self) -> bool {
        QMN_ITEM_IDS
            .iter()
            .all(|id| self.qmn_check.iter().any(|q| q.id == *id))
    }
}

/// AI 味词表检查（英文市场优先；分类为第三道核心 lint）。
fn check_ai_flavor(text: &str) -> Vec<Issue> {
    let lower = text.to_ascii_lowercase();
    let mut issues = Vec::new();
    for term in AI_FLAVOR_TERMS {
        if let Some(pos) = lower.find(term) {
            let char_offset = lower[..pos].chars().count();
            issues.push(Issue {
                rule_id: "ai_flavor",
                severity: Severity::Warn,
                char_offset,
                message: format!("AI-style phrase detected: {term}"),
            });
        }
    }
    issues
}

/// 运行草稿完成态 lint：四道核心（分类记录）+ 追加 QMN 第五类。
/// 不缩减 I1：check_length / check_banned_word / check_ai_flavor / 结构项全部执行。
pub fn run_batch2_lint(text: &str, platform: Platform, config: &LintConfig) -> Batch2LintOutcome {
    let length = check_length(text, platform);
    let banned = check_banned_word(text, config);
    let ai_flavor = check_ai_flavor(text);
    let structure: Vec<Issue> = check_blank_lines(text)
        .into_iter()
        .chain(check_hashtag_format(text))
        .chain(check_repeat_punct(text))
        .chain(check_hashtag_count(text, platform))
        .collect();
    let four_core_lints = vec![
        CoreLintCategory { id: "length_platform", issue_count: length.len() },
        CoreLintCategory { id: "banned_absolute", issue_count: banned.len() },
        CoreLintCategory { id: "ai_flavor", issue_count: ai_flavor.len() },
        CoreLintCategory { id: "structure", issue_count: structure.len() },
    ];
    let issues: Vec<Issue> = length
        .into_iter()
        .chain(banned)
        .chain(ai_flavor)
        .chain(structure)
        .collect();

    // QMN 五项：确定性启发式，pass/fail + 理由，缺项由 has_all_qmn_items 抓。
    let trimmed = text.trim();
    let words = trimmed.split_whitespace().count();
    let has_question = trimmed.contains('?');
    let has_number = trimmed.chars().any(|c| c.is_ascii_digit());
    let has_cta = trimmed.to_ascii_lowercase().contains("save")
        || trimmed.to_ascii_lowercase().contains("share")
        || trimmed.to_ascii_lowercase().contains("follow");
    let qmn_check = vec![
        QmnItemResult {
            id: "worth_save_share",
            label: "Worth saving or sharing",
            pass: has_cta,
            reason: if has_cta { "Includes save/share/follow call to action".to_string() } else { "No save/share call to action".to_string() },
        },
        QmnItemResult {
            id: "clear_promise",
            label: "Clear promise",
            pass: has_question || words >= 6,
            reason: if has_question || words >= 6 { "Promise is recognizable".to_string() } else { "Promise is unclear".to_string() },
        },
        QmnItemResult {
            id: "stranger_understands",
            label: "A stranger can understand",
            pass: words >= 8,
            reason: if words >= 8 { "Sufficient context".to_string() } else { "Not enough context for a new reader".to_string() },
        },
        QmnItemResult {
            id: "concrete_benefit",
            label: "Concrete benefit",
            pass: has_number,
            reason: if has_number { "Includes concrete numeric benefit".to_string() } else { "Missing concrete benefit".to_string() },
        },
        QmnItemResult {
            id: "above_average",
            label: "Above similar content",
            pass: words >= 10 && has_number,
            reason: if words >= 10 && has_number { "Information density meets target".to_string() } else { "Information density is low".to_string() },
        },
    ];

    Batch2LintOutcome { four_core_lints, qmn_check, issues }
}

#[cfg(test)]
mod batch2_tests {
    use super::*;

    #[test]
    fn four_core_lints_are_never_reduced_to_qmn_only() {
        let config = LintConfig::default();
        let outcome = run_batch2_lint("Save this tip: 3 steps to ship faster. Share it!", Platform::X, &config);
        assert!(outcome.has_all_four_core_lints());
        assert_eq!(outcome.four_core_lints.len(), 4);
    }

    #[test]
    fn qmn_has_five_items_each_with_pass_and_reason() {
        let config = LintConfig::default();
        let outcome = run_batch2_lint("Save this: 3 steps to ship faster, share it now", Platform::X, &config);
        assert!(outcome.has_all_qmn_items());
        assert_eq!(outcome.qmn_check.len(), 5);
        for item in &outcome.qmn_check {
            assert!(!item.reason.is_empty());
        }
        assert!(outcome.qmn_check.iter().any(|q| q.id == "concrete_benefit" && q.pass));
    }

    #[test]
    fn ai_flavor_term_is_flagged_without_removing_other_categories() {
        let config = LintConfig::default();
        let outcome = run_batch2_lint("This is a game-changer. Save and share it: 3 tips.", Platform::X, &config);
        assert!(outcome.four_core_lints.iter().any(|c| c.id == "ai_flavor" && c.issue_count > 0));
        assert!(outcome.has_all_four_core_lints());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn issue_rule_ids(issues: &[Issue]) -> Vec<&'static str> {
        issues.iter().map(|issue| issue.rule_id).collect()
    }

    #[test]
    fn platform_table_and_parsing() {
        assert_eq!(Platform::X.max_length(), 280);
        assert_eq!(Platform::Bluesky.max_length(), 300);
        assert_eq!(Platform::Threads.max_length(), 500);
        assert_eq!(Platform::Instagram.max_length(), 2200);
        assert_eq!(Platform::LinkedIn.max_length(), 3000);
        assert_eq!(Platform::parse("x"), Some(Platform::X));
        assert_eq!(Platform::parse(" Twitter "), Some(Platform::X));
        assert_eq!(Platform::parse("bsky"), Some(Platform::Bluesky));
        assert_eq!(Platform::parse("IG"), Some(Platform::Instagram));
        assert_eq!(Platform::parse("linkedin"), Some(Platform::LinkedIn));
        assert_eq!(Platform::parse("unknown"), None);
    }

    #[test]
    fn length_platform_boundaries() {
        for platform in [
            Platform::X,
            Platform::Bluesky,
            Platform::Threads,
            Platform::Instagram,
            Platform::LinkedIn,
        ] {
            let limit = platform.max_length();
            let at_limit = "a".repeat(limit);
            assert!(
                check_length(&at_limit, platform).is_empty(),
                "{platform:?} at limit"
            );
            let over = "a".repeat(limit + 1);
            let issues = check_length(&over, platform);
            assert_eq!(issues.len(), 1, "{platform:?} over limit");
            assert_eq!(issues[0].rule_id, RULE_LENGTH);
            assert_eq!(issues[0].severity, Severity::Error);
            assert_eq!(issues[0].char_offset, 0);
            assert!(issues[0].message.contains(&(limit + 1).to_string()));
            assert!(issues[0].message.contains(&limit.to_string()));
        }
    }

    #[test]
    fn length_x_weights_cjk_and_emoji_as_two() {
        let cjk_at_limit = "你".repeat(140);
        assert!(check_length(&cjk_at_limit, Platform::X).is_empty());
        let cjk_over = "你".repeat(141);
        assert_eq!(check_length(&cjk_over, Platform::X).len(), 1);

        let emoji_at_limit = "😀".repeat(140);
        assert!(check_length(&emoji_at_limit, Platform::X).is_empty());
        let emoji_over = "😀".repeat(141);
        assert_eq!(check_length(&emoji_over, Platform::X).len(), 1);

        let family_at_limit = "👨‍👩‍👧‍👦".repeat(140);
        assert!(check_length(&family_at_limit, Platform::X).is_empty());
        let family_over = "👨‍👩‍👧‍👦".repeat(141);
        assert_eq!(check_length(&family_over, Platform::X).len(), 1);

        // A combining mark joins its base into one grapheme cluster weighing 1.
        let combining_at_limit = "e\u{301}".repeat(280);
        assert!(check_length(&combining_at_limit, Platform::X).is_empty());
        let combining_over = "e\u{301}".repeat(281);
        assert_eq!(check_length(&combining_over, Platform::X).len(), 1);
    }

    #[test]
    fn length_counts_grapheme_clusters_not_scalars() {
        let combining_at_limit = "e\u{301}".repeat(300);
        assert!(check_length(&combining_at_limit, Platform::Bluesky).is_empty());
        let combining_over = "e\u{301}".repeat(301);
        assert_eq!(check_length(&combining_over, Platform::Bluesky).len(), 1);

        let flags_at_limit = "🇺🇸".repeat(300);
        assert!(check_length(&flags_at_limit, Platform::Bluesky).is_empty());
        let flags_over = "🇺🇸".repeat(301);
        assert_eq!(check_length(&flags_over, Platform::Bluesky).len(), 1);

        // Each "a\r\n" is two clusters: 'a' and the CRLF pair.
        let crlf_at_limit = "a\r\n".repeat(150);
        assert!(check_length(&crlf_at_limit, Platform::Bluesky).is_empty());
        let crlf_over = "a\r\n".repeat(151);
        assert_eq!(check_length(&crlf_over, Platform::Bluesky).len(), 1);

        // Hangul Jamo L+V joins into one grapheme cluster.
        let jamo_at_limit = "\u{1100}\u{1161}".repeat(300);
        assert!(check_length(&jamo_at_limit, Platform::Bluesky).is_empty());
        let jamo_over = "\u{1100}\u{1161}".repeat(301);
        assert_eq!(check_length(&jamo_over, Platform::Bluesky).len(), 1);

        // Skin tone modifiers stay in the same cluster as their base emoji.
        let skin_at_limit = "👍🏽".repeat(300);
        assert!(check_length(&skin_at_limit, Platform::Bluesky).is_empty());
        let skin_over = "👍🏽".repeat(301);
        assert_eq!(check_length(&skin_over, Platform::Bluesky).len(), 1);
        let family_skin = "👨‍👩‍👧‍👦🏽";
        let family_at_limit = family_skin.repeat(300);
        assert!(check_length(&family_at_limit, Platform::Bluesky).is_empty());
        let family_over = family_skin.repeat(301);
        assert_eq!(check_length(&family_over, Platform::Bluesky).len(), 1);
    }

    #[test]
    fn length_x_counts_valid_link_as_fixed_23() {
        let long_url = format!("https://example.com/{}", "x".repeat(80));
        let at_limit = format!("{} {}", "a".repeat(256), long_url);
        assert!(check_length(&at_limit, Platform::X).is_empty());
        let over = format!("{} {}", "a".repeat(257), long_url);
        let issues = check_length(&over, Platform::X);
        assert_eq!(issues.len(), 1);
        assert!(issues[0].message.contains("281"));

        // Only a valid link gets the flat 23; a broken token is counted literally.
        let broken = format!("{} https://", "a".repeat(257));
        assert!(check_length(&broken, Platform::X).is_empty());

        // Other platforms count the link literally.
        let huge_url = format!("https://example.com/{}", "x".repeat(380));
        let text = format!("{} {}", "a".repeat(100), huge_url);
        assert!(check_length(&text, Platform::X).is_empty());
        assert_eq!(check_length(&text, Platform::Bluesky).len(), 1);
        assert_eq!(check_length(&text, Platform::Threads).len(), 1);

        // Multiple valid links each weigh 23, even when glued to leading letters.
        let two_links = "https://a.co https://b.co";
        let at_limit = format!("{}{}", "a".repeat(280 - 47), two_links);
        assert!(check_length(&at_limit, Platform::X).is_empty());
        let over = format!("{}{}", "a".repeat(280 - 47 + 1), two_links);
        let issues = check_length(&over, Platform::X);
        assert_eq!(issues.len(), 1);
        assert!(issues[0].message.contains("281"));
    }

    #[test]
    fn hashtag_format_positive_negative_boundary() {
        assert!(check_hashtag_format("hello #Rust #rust_2026 #1st").is_empty());
        assert!(check_hashtag_format("#a").is_empty());
        assert!(check_hashtag_format("#标签").is_empty());
        assert!(check_hashtag_format("今天#打卡").is_empty());
        assert!(check_hashtag_format("C# is a language").is_empty());
        assert!(check_hashtag_format("see https://example.com/#section").is_empty());

        let emoji_prefix = check_hashtag_format("😀😀#123");
        assert_eq!(emoji_prefix.len(), 1);
        assert_eq!(emoji_prefix[0].char_offset, 2);

        let empty = check_hashtag_format("# hello");
        assert_eq!(empty.len(), 1);
        assert_eq!(empty[0].rule_id, RULE_HASHTAG_FORMAT);
        assert_eq!(empty[0].severity, Severity::Warn);
        assert_eq!(empty[0].char_offset, 0);

        let digits = check_hashtag_format("tag #123 end");
        assert_eq!(digits.len(), 1);
        assert_eq!(digits[0].char_offset, 4);

        let bare = check_hashtag_format("ends with #");
        assert_eq!(bare.len(), 1);
        assert_eq!(bare[0].char_offset, 10);

        let underscore = check_hashtag_format("#_");
        assert_eq!(underscore.len(), 1);
    }

    #[test]
    fn hashtag_count_platform_limits() {
        let x_two = "#a #b";
        assert!(check_hashtag_count(x_two, Platform::X).is_empty());
        let x_three = check_hashtag_count("#a #b #c", Platform::X);
        assert_eq!(x_three.len(), 1);
        assert_eq!(x_three[0].rule_id, RULE_HASHTAG_COUNT);
        assert_eq!(x_three[0].severity, Severity::Warn);
        assert_eq!(x_three[0].char_offset, 6);
        assert!(x_three[0].message.contains('3'));

        let three_tags = "#a #b #c";
        assert!(check_hashtag_count(three_tags, Platform::Bluesky).is_empty());
        let four_tags = "#a #b #c #d";
        let bs_over = check_hashtag_count(four_tags, Platform::Bluesky);
        assert_eq!(bs_over.len(), 1);
        assert_eq!(bs_over[0].severity, Severity::Warn);
        assert_eq!(bs_over[0].char_offset, 9);

        assert!(check_hashtag_count("#a", Platform::Threads).is_empty());
        let threads_over = check_hashtag_count("#a #b", Platform::Threads);
        assert_eq!(threads_over.len(), 1);
        assert_eq!(threads_over[0].severity, Severity::Error);
        assert_eq!(threads_over[0].char_offset, 3);

        let ig_30 = (0..30)
            .map(|i| format!("#t{i}"))
            .collect::<Vec<_>>()
            .join(" ");
        assert!(check_hashtag_count(&ig_30, Platform::Instagram).is_empty());
        let ig_31 = format!("{ig_30} #t30");
        let ig_over = check_hashtag_count(&ig_31, Platform::Instagram);
        assert_eq!(ig_over.len(), 1);
        assert_eq!(ig_over[0].severity, Severity::Error);

        let li_5 = "#a #b #c #d #e";
        assert!(check_hashtag_count(li_5, Platform::LinkedIn).is_empty());
        let li_over = check_hashtag_count("#a #b #c #d #e #f", Platform::LinkedIn);
        assert_eq!(li_over.len(), 1);
        assert_eq!(li_over[0].severity, Severity::Warn);

        // Fragments inside links do not count as hashtags.
        assert!(check_hashtag_count("https://example.com/#a #b", Platform::Threads).is_empty());
    }

    #[test]
    fn link_format_positive_negative_boundary() {
        assert!(check_link_format("see https://example.com/path?q=1#frag").is_empty());
        assert!(check_link_format("www.example.com").is_empty());
        assert!(check_link_format("http://127.0.0.1:8080/x").is_empty());
        assert!(check_link_format("see https://example.com.").is_empty());
        assert!(check_link_format("(see https://example.com)").is_empty());
        assert!(check_link_format("https://a.co").is_empty());
        assert!(check_link_format("https://example.com:65535").is_empty());
        assert!(
            check_link_format("https://en.wikipedia.org/wiki/Rust_(programming_language)")
                .is_empty()
        );
        assert!(check_link_format("no link here: a.b.c").is_empty());
        assert!(check_link_format("seehttps://a.co").is_empty());

        let missing_host = check_link_format("https://");
        assert_eq!(missing_host.len(), 1);
        assert_eq!(missing_host[0].rule_id, RULE_LINK_FORMAT);
        assert_eq!(missing_host[0].severity, Severity::Error);
        assert_eq!(missing_host[0].char_offset, 0);

        let bad_scheme = check_link_format("visit htp://example.com");
        assert_eq!(bad_scheme.len(), 1);
        assert_eq!(bad_scheme[0].char_offset, 6);

        let ftp = check_link_format("ftp://example.com");
        assert_eq!(ftp.len(), 1);

        assert_eq!(check_link_format("http:/example.com").len(), 1);
        assert_eq!(check_link_format("https:example.com").len(), 1);
        assert!(check_link_format("HTTP: a protocol").is_empty());

        let space = check_link_format("https://exa mple.com");
        assert_eq!(space.len(), 1);
        assert_eq!(space[0].char_offset, 0);

        assert_eq!(check_link_format("https://-bad.com").len(), 1);
        assert_eq!(check_link_format("https://example..com").len(), 1);
        assert_eq!(check_link_format("https://example.com/%ZZ").len(), 1);
        assert_eq!(check_link_format("https://a.c").len(), 1);
        assert_eq!(check_link_format("https://example.com:0").len(), 1);
        assert_eq!(check_link_format("https://example.com:65536").len(), 1);
    }

    #[test]
    fn banned_word_positive_negative_boundary() {
        let config = LintConfig {
            banned_words: vec!["spam".to_string(), "绝对化".to_string()],
        };
        let hit = check_banned_word("hello spam world", &config);
        assert_eq!(hit.len(), 1);
        assert_eq!(hit[0].rule_id, RULE_BANNED_WORD);
        assert_eq!(hit[0].severity, Severity::Error);
        assert_eq!(hit[0].char_offset, 6);
        assert!(hit[0].message.contains("spam"));

        let upper = check_banned_word("SPAM", &config);
        assert_eq!(upper.len(), 1);
        assert_eq!(upper[0].char_offset, 0);

        let repeated = check_banned_word("Spam and spam", &config);
        assert_eq!(repeated.len(), 2);
        assert_eq!(repeated[0].char_offset, 0);
        assert_eq!(repeated[1].char_offset, 9);

        let cjk = check_banned_word("这是绝对化用语", &config);
        assert_eq!(cjk.len(), 1);
        assert_eq!(cjk[0].char_offset, 2);

        assert!(check_banned_word("hello world", &config).is_empty());
        assert!(check_banned_word("anything", &LintConfig::default()).is_empty());
        let blank_config = LintConfig {
            banned_words: vec!["  ".to_string(), String::new()],
        };
        assert!(check_banned_word("anything", &blank_config).is_empty());
    }

    #[test]
    fn config_loading_missing_valid_and_damaged() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(config_path(dir.path()), dir.path().join(CONFIG_FILE));

        // Missing file is an empty config, not an error.
        let missing = load_config(dir.path()).unwrap();
        assert!(missing.banned_words.is_empty());

        fs::write(
            config_path(dir.path()),
            r#"{"banned_words":["bad","坏词"]}"#,
        )
        .unwrap();
        let loaded = load_config(dir.path()).unwrap();
        assert_eq!(loaded.banned_words, vec!["bad", "坏词"]);

        let outcome = lint_with_config_dir("bad text", Platform::X, dir.path());
        assert!(outcome.config_error.is_none());
        assert_eq!(issue_rule_ids(&outcome.issues), vec![RULE_BANNED_WORD]);

        // Damaged config reports the error and skips only the banned-word rule.
        fs::write(config_path(dir.path()), "{not json").unwrap();
        assert!(load_config(dir.path()).is_err());
        let outcome = lint_with_config_dir("bad !!", Platform::X, dir.path());
        assert!(outcome.config_error.is_some());
        assert!(outcome
            .config_error
            .as_deref()
            .unwrap()
            .contains(CONFIG_FILE));
        assert_eq!(issue_rule_ids(&outcome.issues), vec![RULE_REPEAT_PUNCT]);
    }

    #[test]
    fn blank_lines_positive_negative_boundary() {
        assert!(check_blank_lines("line1\nline2").is_empty());
        assert!(check_blank_lines("a\n\nb").is_empty());

        let two = check_blank_lines("a\n\n\nb");
        assert_eq!(two.len(), 1);
        assert_eq!(two[0].rule_id, RULE_BLANK_LINES);
        assert_eq!(two[0].severity, Severity::Warn);
        assert_eq!(two[0].char_offset, 2);

        let whitespace = check_blank_lines("a\n  \n\t\nb");
        assert_eq!(whitespace.len(), 1);
        assert_eq!(whitespace[0].char_offset, 2);

        let four = check_blank_lines("a\n\n\n\n\nb");
        assert_eq!(four.len(), 1);
        assert!(four[0].message.contains('4'));

        let leading = check_blank_lines("\n\na");
        assert_eq!(leading.len(), 1);
        assert_eq!(leading[0].char_offset, 0);

        let crlf = check_blank_lines("a\r\n\r\n\r\nb");
        assert_eq!(crlf.len(), 1);
        assert_eq!(crlf[0].char_offset, 3);
    }

    #[test]
    fn repeat_punct_positive_negative_boundary() {
        assert!(check_repeat_punct("hello!").is_empty());
        assert!(check_repeat_punct("wait...").is_empty());
        assert!(check_repeat_punct("!?").is_empty());

        let bang = check_repeat_punct("hello!!");
        assert_eq!(bang.len(), 1);
        assert_eq!(bang[0].rule_id, RULE_REPEAT_PUNCT);
        assert_eq!(bang[0].severity, Severity::Warn);
        assert_eq!(bang[0].char_offset, 5);

        let question = check_repeat_punct("what??");
        assert_eq!(question.len(), 1);
        assert_eq!(question[0].char_offset, 4);

        let dots = check_repeat_punct("a..b");
        assert_eq!(dots.len(), 1);
        assert_eq!(dots[0].char_offset, 1);

        let four_dots = check_repeat_punct("wait....");
        assert_eq!(four_dots.len(), 1);
        assert_eq!(four_dots[0].char_offset, 4);

        let cjk = check_repeat_punct("真的？？");
        assert_eq!(cjk.len(), 1);
        assert_eq!(cjk[0].char_offset, 2);
    }

    #[test]
    fn mention_format_positive_negative_boundary() {
        assert!(check_mention_format("hi @alice and @bob_123").is_empty());
        assert!(check_mention_format("ping @user.bsky.social").is_empty());
        assert!(check_mention_format("a@b.com").is_empty());
        assert!(check_mention_format("see https://example.com/@user").is_empty());
        assert!(check_mention_format("(@alice)").is_empty());
        assert!(check_mention_format("哈哈@alice").is_empty());
        assert!(check_mention_format("@a").is_empty());
        assert!(check_mention_format("@foo.").is_empty());

        let cjk_prefix = check_mention_format("哈哈@");
        assert_eq!(cjk_prefix.len(), 1);
        assert_eq!(cjk_prefix[0].char_offset, 2);
        let emoji_prefix = check_mention_format("😀😀@");
        assert_eq!(emoji_prefix.len(), 1);
        assert_eq!(emoji_prefix[0].char_offset, 2);

        let thirty = format!("@{}", "a".repeat(30));
        assert!(check_mention_format(&thirty).is_empty());
        let thirty_one = format!("@{}", "a".repeat(31));
        assert_eq!(check_mention_format(&thirty_one).len(), 1);

        let bare = check_mention_format("hi @");
        assert_eq!(bare.len(), 1);
        assert_eq!(bare[0].rule_id, RULE_MENTION_FORMAT);
        assert_eq!(bare[0].severity, Severity::Warn);
        assert_eq!(bare[0].char_offset, 3);

        let spaced = check_mention_format("@ hello");
        assert_eq!(spaced.len(), 1);
        assert_eq!(spaced[0].char_offset, 0);

        let digits = check_mention_format("@123");
        assert_eq!(digits.len(), 1);

        let double_dot = check_mention_format("@a..b");
        assert_eq!(double_dot.len(), 1);

        let leading_dot = check_mention_format("@.foo");
        assert_eq!(leading_dot.len(), 1);
    }

    #[test]
    fn lint_aggregate_reports_every_rule_and_sorts_by_offset() {
        let config = LintConfig {
            banned_words: vec!["badword".to_string()],
        };
        let text = format!(
            "badword #123 #a #b #c @ !! https://\n\n\n{}",
            "x".repeat(300)
        );
        let issues = lint(&text, Platform::X, &config);
        for rule in [
            RULE_LENGTH,
            RULE_HASHTAG_COUNT,
            RULE_HASHTAG_FORMAT,
            RULE_LINK_FORMAT,
            RULE_BANNED_WORD,
            RULE_BLANK_LINES,
            RULE_REPEAT_PUNCT,
            RULE_MENTION_FORMAT,
        ] {
            assert!(
                issues.iter().any(|issue| issue.rule_id == rule),
                "missing rule {rule}"
            );
        }
        assert!(issues
            .windows(2)
            .all(|pair| pair[0].char_offset <= pair[1].char_offset));
    }

    #[test]
    fn issue_serializes_to_documented_shape() {
        let issue = Issue {
            rule_id: RULE_LENGTH,
            severity: Severity::Error,
            char_offset: 3,
            message: "m".to_string(),
        };
        let value = serde_json::to_value(&issue).unwrap();
        assert_eq!(
            value,
            serde_json::json!({
                "rule_id": "length",
                "severity": "error",
                "char_offset": 3,
                "message": "m"
            })
        );
        let warn = Issue {
            severity: Severity::Warn,
            ..issue
        };
        assert_eq!(serde_json::to_value(&warn).unwrap()["severity"], "warn");
    }
}
