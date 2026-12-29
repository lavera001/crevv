//! Markdown-to-HTML rendering and strict allowlist HTML sanitization for
//! long-form publishing targets (WordPress REST API, Ghost Admin API `?source=html`).
//!
//! Uses `pulldown-cmark` to convert Markdown, then strips unsafe tags
//! (`<script>`, `<iframe>`, `<object>`, `<embed>`, `<style>`, `<svg>`, `<math>`,
//! `<form>`, `<input>`, `<meta>`, `<link>`, `<base>`), strips inline event
//! handler attributes (`on*`), and rejects dangerous URI schemes
//! (`javascript:`, `vbscript:`, `data:`).

use pulldown_cmark::{html, Options, Parser};

/// Render Markdown into sanitized HTML suitable for WordPress or Ghost.
pub fn markdown_to_safe_html(markdown: &str) -> String {
    let mut options = Options::empty();
    options.insert(Options::ENABLE_STRIKETHROUGH);
    options.insert(Options::ENABLE_TABLES);
    options.insert(Options::ENABLE_TASKLISTS);
    let parser = Parser::new_ext(markdown, options);
    let mut raw_html = String::new();
    html::push_html(&mut raw_html, parser);
    sanitize_html(&raw_html)
}

/// Returns true if the raw input contains dangerous HTML constructs such as
/// `<script`, inline `on*=` handlers, or `javascript:` URLs.
pub fn has_dangerous_html(input: &str) -> bool {
    let lower = input.to_ascii_lowercase();
    const BAD_TAGS: &[&str] = &[
        "<script", "<iframe", "<object", "<embed", "<style", "<form", "<meta", "<link", "<base",
        "<svg", "<math",
    ];
    if BAD_TAGS.iter().any(|t| lower.contains(t)) {
        return true;
    }
    if lower.contains("javascript:") || lower.contains("vbscript:") || lower.contains("data:text/html") {
        return true;
    }
    // Check for inline event attributes inside tags (`onerror=`, `onclick=`, etc.).
    let mut in_tag = false;
    let bytes = lower.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'<' => in_tag = true,
            b'>' => in_tag = false,
            b'o' if in_tag && i + 3 < bytes.len() && bytes[i + 1] == b'n' => {
                let prev_ok = i == 0 || bytes[i - 1].is_ascii_whitespace() || bytes[i - 1] == b'<';
                if prev_ok {
                    let mut j = i + 2;
                    while j < bytes.len() && bytes[j].is_ascii_alphabetic() {
                        j += 1;
                    }
                    if j > i + 2 && j < bytes.len() {
                        let mut k = j;
                        while k < bytes.len() && bytes[k].is_ascii_whitespace() {
                            k += 1;
                        }
                        if k < bytes.len() && bytes[k] == b'=' {
                            return true;
                        }
                    }
                }
            }
            _ => {}
        }
        i += 1;
    }
    false
}

/// Returns true when Markdown contains a top-level `# Heading` (H1) or raw `<h1>`.
pub fn has_h1_heading(input: &str) -> bool {
    let lower = input.to_ascii_lowercase();
    if lower.contains("<h1") {
        return true;
    }
    let mut in_code = false;
    for line in input.lines() {
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            in_code = !in_code;
            continue;
        }
        if in_code {
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("# ") {
            if !rest.trim().is_empty() {
                return true;
            }
        }
    }
    false
}

const ALLOWED_TAGS: &[&str] = &[
    "p", "br", "hr", "h1", "h2", "h3", "h4", "h5", "h6", "strong", "b", "em", "i", "u", "s",
    "del", "code", "pre", "blockquote", "ul", "ol", "li", "a", "img", "table", "thead", "tbody",
    "tr", "th", "td", "span", "input",
];

const DROP_WITH_CONTENT: &[&str] = &["script", "style", "iframe", "object", "embed", "svg", "math"];

/// Strict allowlist HTML sanitizer. Drops dangerous tags (and their inner
/// contents for script/style/iframe/etc.), strips disallowed attributes, removes
/// `on*` handlers, and enforces safe URL schemes on `href` / `src`.
pub fn sanitize_html(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let chars: Vec<char> = html.chars().collect();
    let mut i = 0;
    let mut drop_depth: Option<String> = None;

    while i < chars.len() {
        if chars[i] != '<' {
            if drop_depth.is_none() {
                out.push(chars[i]);
            }
            i += 1;
            continue;
        }

        // Find matching '>'
        let Some(end_rel) = chars[i + 1..].iter().position(|&c| c == '>') else {
            if drop_depth.is_none() {
                out.push_str("&lt;");
            }
            i += 1;
            continue;
        };
        let end = i + 1 + end_rel;
        let inner: String = chars[i + 1..end].iter().collect();
        let trimmed = inner.trim();

        // Skip HTML comments entirely.
        if trimmed.starts_with("!--") {
            let byte_pos: usize = chars[..i].iter().map(|c| c.len_utf8()).sum();
            if let Some(comment_end) = html[byte_pos..].find("-->") {
                let skipped_bytes = comment_end + 3;
                let mut acc = 0;
                while i < chars.len() && acc < skipped_bytes {
                    acc += chars[i].len_utf8();
                    i += 1;
                }
                continue;
            }
            i = end + 1;
            continue;
        }

        let is_closing = trimmed.starts_with('/');
        let body = if is_closing {
            trimmed[1..].trim()
        } else {
            trimmed
        };
        let is_self_closing = !is_closing && body.ends_with('/');
        let body = body.trim_end_matches('/').trim();

        let tag_end = body
            .find(|c: char| c.is_ascii_whitespace())
            .unwrap_or(body.len());
        let tag_name = body[..tag_end].to_ascii_lowercase();
        let attr_str = if tag_end < body.len() {
            &body[tag_end..]
        } else {
            ""
        };

        if let Some(ref dropping) = drop_depth {
            if is_closing && tag_name == *dropping {
                drop_depth = None;
            }
            i = end + 1;
            continue;
        }

        if !is_closing && DROP_WITH_CONTENT.contains(&tag_name.as_str()) {
            if !is_self_closing {
                drop_depth = Some(tag_name);
            }
            i = end + 1;
            continue;
        }

        if !ALLOWED_TAGS.contains(&tag_name.as_str()) {
            i = end + 1;
            continue;
        }

        if is_closing {
            out.push_str("</");
            out.push_str(&tag_name);
            out.push('>');
        } else {
            let safe_attrs = sanitize_attrs(&tag_name, attr_str);
            out.push('<');
            out.push_str(&tag_name);
            out.push_str(&safe_attrs);
            if is_self_closing || matches!(tag_name.as_str(), "br" | "hr" | "img" | "input") {
                out.push_str(" />");
            } else {
                out.push('>');
            }
        }
        i = end + 1;
    }

    out
}

fn sanitize_attrs(tag: &str, raw: &str) -> String {
    let mut out = String::new();
    let chars: Vec<char> = raw.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        while i < chars.len() && chars[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= chars.len() {
            break;
        }
        let name_start = i;
        while i < chars.len()
            && !chars[i].is_ascii_whitespace()
            && chars[i] != '='
            && chars[i] != '/'
        {
            i += 1;
        }
        let name: String = chars[name_start..i].iter().collect::<String>().to_ascii_lowercase();
        while i < chars.len() && chars[i].is_ascii_whitespace() {
            i += 1;
        }
        let mut value = None;
        if i < chars.len() && chars[i] == '=' {
            i += 1;
            while i < chars.len() && chars[i].is_ascii_whitespace() {
                i += 1;
            }
            if i < chars.len() && (chars[i] == '"' || chars[i] == '\'') {
                let quote = chars[i];
                i += 1;
                let vstart = i;
                while i < chars.len() && chars[i] != quote {
                    i += 1;
                }
                value = Some(chars[vstart..i].iter().collect::<String>());
                if i < chars.len() {
                    i += 1;
                }
            } else {
                let vstart = i;
                while i < chars.len() && !chars[i].is_ascii_whitespace() {
                    i += 1;
                }
                value = Some(chars[vstart..i].iter().collect::<String>());
            }
        }

        if name.is_empty() || name.starts_with("on") {
            continue;
        }

        let allowed = match (tag, name.as_str()) {
            ("a", "href" | "title" | "rel") => true,
            ("img", "src" | "alt" | "title") => true,
            ("code", "class") => true,
            ("input", "type" | "checked" | "disabled") => true,
            ("ol", "start") => true,
            _ => false,
        };
        if !allowed {
            continue;
        }

        match name.as_str() {
            "href" | "src" => {
                if let Some(v) = value {
                    if is_safe_url_attr(&v) {
                        out.push(' ');
                        out.push_str(&name);
                        out.push_str("=\"");
                        out.push_str(&escape_attr(&v));
                        out.push('"');
                    }
                }
            }
            "checked" | "disabled" => {
                out.push(' ');
                out.push_str(&name);
            }
            "type" if tag == "input" => {
                if value.as_deref() == Some("checkbox") {
                    out.push_str(" type=\"checkbox\"");
                }
            }
            "class" if tag == "code" => {
                if let Some(v) = value {
                    if v.starts_with("language-")
                        && v.bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'+')
                    {
                        out.push_str(" class=\"");
                        out.push_str(&v);
                        out.push('"');
                    }
                }
            }
            _ => {
                if let Some(v) = value {
                    out.push(' ');
                    out.push_str(&name);
                    out.push_str("=\"");
                    out.push_str(&escape_attr(&v));
                    out.push('"');
                }
            }
        }
    }
    out
}

fn is_safe_url_attr(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return false;
    }
    // Strip control chars/whitespace when checking scheme obfuscation.
    let compact: String = trimmed
        .chars()
        .filter(|c| !c.is_control() && !c.is_whitespace())
        .collect::<String>()
        .to_ascii_lowercase();
    if compact.starts_with("javascript:")
        || compact.starts_with("vbscript:")
        || compact.starts_with("data:")
    {
        return false;
    }
    compact.starts_with("https://")
        || compact.starts_with("http://")
        || compact.starts_with("mailto:")
        || compact.starts_with('#')
        || compact.starts_with('/')
}

fn escape_attr(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('"', "&quot;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_markdown_and_strips_dangerous_html() {
        let md = "## Hello\n\nSafe [link](https://example.com) and <script>alert(1)</script>\n\n<img src=x onerror=\"alert(2)\"> <a href=\"javascript:alert(3)\">bad</a>";
        let html = markdown_to_safe_html(md);
        assert!(html.contains("<h2>Hello</h2>"));
        assert!(html.contains("href=\"https://example.com\""));
        assert!(!html.to_ascii_lowercase().contains("<script"));
        assert!(!html.to_ascii_lowercase().contains("alert(1)"));
        assert!(!html.to_ascii_lowercase().contains("onerror"));
        assert!(!html.to_ascii_lowercase().contains("javascript:"));
    }

    #[test]
    fn detects_dangerous_html_and_h1() {
        assert!(has_dangerous_html("hello <script>x()</script>"));
        assert!(has_dangerous_html("<img src=\"https://a.com/x.png\" onclick=\"x()\">"));
        assert!(has_dangerous_html("[x](javascript:alert(1))"));
        assert!(!has_dangerous_html("## Subheading\n\nNormal prose."));
        assert!(has_h1_heading("# Title\n\nBody"));
        assert!(has_h1_heading("<h1>Title</h1>"));
        assert!(!has_h1_heading("```md\n# comment in code\n```\n## Subheading"));
    }
}
