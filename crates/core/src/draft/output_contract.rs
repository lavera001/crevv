//! CV-133: generation output contract, sunk into core.
//!
//! Single point of truth for "publishable copy only": every text entrance
//! (Home / Studio / Project / Canvas / Workflow / direct RPC) funnels through
//! `draft.generate` -> worker settle, so the contract is enforced here, not
//! in any frontend strip helper.
//!
//! Two halves:
//! 1. [`output_contract_prompt`] — always appended to the text-form prompt
//!    (even with empty persona/context): no title, no narration preamble, no
//!    character-count annotation, no code fences; platform + limit when known.
//! 2. [`clean_generated_output`] — deterministic clean applied once at settle
//!    before the terminal is published and the draft row is finalized, so
//!    terminal text == stored text == UI final text. Conservative: legitimate
//!    prose, in-sentence numbers, a lone heading, and mid-body count-like
//!    lines are preserved. Over-limit text is never silently truncated
//!    (truncation corrupts copy); the limit lives in the prompt contract and
//!    the UI-only character count / publish preflight.

use crate::draft::DraftError;
use crate::draft_lint::Platform;

/// Validated platform/limit target for one generation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutputTarget {
    /// Display label for the prompt ("Bluesky", "X", or the caller's label).
    pub platform_label: Option<String>,
    /// Effective character limit, if known.
    pub char_limit: Option<usize>,
}

/// Validate the optional `platform` / `char_limit` RPC params.
///
/// - `char_limit` must be in `1..=100_000`, else `-32602` shape error.
/// - `platform` is trimmed, max 64 chars, charset `[A-Za-z0-9._- ]`.
/// - Effective limit = explicit `char_limit`, else the known platform limit
///   from [`Platform::max_length`]; unknown labels keep no invented limit.
pub fn validate_output_target(
    platform: Option<&str>,
    char_limit: Option<u64>,
) -> Result<OutputTarget, DraftError> {
    if let Some(limit) = char_limit {
        if limit == 0 || limit > 100_000 {
            return Err(DraftError::InvalidParam(format!(
                "char_limit must be between 1 and 100000, got {limit}"
            )));
        }
    }
    let mut label = None;
    let mut derived_limit = None;
    if let Some(raw) = platform {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            if trimmed.chars().count() > 64
                || !trimmed
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | ' '))
            {
                return Err(DraftError::InvalidParam(
                    "platform must be at most 64 characters of [A-Za-z0-9._- ]".into(),
                ));
            }
            match Platform::parse(trimmed) {
                Some(known) => {
                    label = Some(known.name().to_string());
                    // Long-form platforms report huge caps; only surface a
                    // limit in the prompt when it actually constrains a post.
                    let max = known.max_length();
                    if max <= 10_000 {
                        derived_limit = Some(max);
                    }
                }
                None => label = Some(trimmed.to_string()),
            }
        }
    }
    Ok(OutputTarget {
        platform_label: label,
        char_limit: char_limit.map(|n| n as usize).or(derived_limit),
    })
}

/// The output-contract block appended to every text-form prompt.
pub fn output_contract_prompt(target: &OutputTarget) -> String {
    let mut block = String::from(
        "Output contract: reply with the publishable copy only. \
         No title or heading. No preamble, narration, or explanation \
         (never start with \"Here is\", \"Here's\", or \"I drafted\"). \
         No character-count or word-count annotation. \
         No markdown code fences around the copy.",
    );
    if let Some(label) = &target.platform_label {
        block.push_str(&format!(" Write for {label}."));
    }
    if let Some(limit) = target.char_limit {
        block.push_str(&format!(
            " Stay within {limit} characters; the character count is shown by the UI and must never appear in the copy."
        ));
    }
    block
}

/// Append the output contract to a composed text-form prompt.
pub fn append_output_contract(prompt: &str, target: &OutputTarget) -> String {
    format!(
        "{}\n\n{}",
        prompt.trim_end(),
        output_contract_prompt(target)
    )
}

fn strip_ansi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            match chars.peek() {
                Some('[') => {
                    chars.next();
                    for n in chars.by_ref() {
                        if ('\u{40}'..='\u{7e}').contains(&n) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    chars.next();
                    for n in chars.by_ref() {
                        if n == '\u{07}' {
                            break;
                        }
                    }
                }
                _ => {}
            }
        } else {
            out.push(c);
        }
    }
    out
}

/// True when the whole output is wrapped in one markdown code fence.
fn unwrap_fence(text: &str) -> &str {
    let trimmed = text.trim();
    let Some(rest) = trimmed.strip_prefix("```") else {
        return text;
    };
    let Some(first_nl) = rest.find('\n') else {
        return text;
    };
    let inner = &rest[first_nl + 1..];
    let Some(end) = inner.rfind("```") else {
        return text;
    };
    // Only unwrap when the closing fence is the last non-space content and
    // there is no other fence inside (a post about code keeps its fences).
    if !inner[end + 3..].trim().is_empty() || inner[..end].contains("```") {
        return text;
    }
    inner[..end].trim_end_matches('\n')
}

fn is_narration_preamble(line: &str) -> bool {
    let t = line.trim().trim_matches('*').trim();
    let lower = t.to_ascii_lowercase();
    const PREFIXES: &[&str] = &[
        "here's",
        "here is",
        "here you go",
        "sure!",
        "sure,",
        "sure thing",
        "of course",
        "certainly",
        "i drafted",
        "i wrote",
        "i've drafted",
        "i've written",
        "i created",
        "i've created",
        "below is",
        "the following is",
    ];
    if PREFIXES.iter().any(|p| lower.starts_with(p)) {
        // Narration announces the copy; require an announcing shape so a
        // post genuinely starting "Here is the thing..." with a full
        // sentence and no colon is preserved unless it mentions drafting.
        return lower.ends_with(':')
            || lower.contains("draft")
            || lower.contains("post for you")
            || lower.contains("copy for you")
            || lower.len() <= 40;
    }
    // CJK narration: announcing lines ending in colon.
    (t.starts_with("这是") || t.starts_with("以下是") || t.starts_with("下面是"))
        && (t.ends_with('：') || t.ends_with(':'))
}

fn is_title_line(line: &str) -> bool {
    let t = line.trim();
    if t.starts_with('#') {
        let hashes = t.chars().take_while(|c| *c == '#').count();
        return hashes <= 6 && t[hashes..].starts_with(' ') && t.len() > hashes + 1;
    }
    let lower = t.to_ascii_lowercase();
    lower.starts_with("title:") || lower.starts_with("标题：") || lower.starts_with("标题:")
}

/// A trailing count annotation line, e.g. `*(283 / 300 characters)*`,
/// `(283/300)`, `Character count: 283`, `（共283字）`, `字数：283`.
fn is_count_annotation(line: &str) -> bool {
    let t = line
        .trim()
        .trim_matches(|c| matches!(c, '*' | '_' | '-' | '—'))
        .trim();
    if t.is_empty() {
        return false;
    }
    let lower = t.to_ascii_lowercase();
    if lower.starts_with("character count")
        || lower.starts_with("word count")
        || lower.starts_with("chars:")
        || t.starts_with("字数")
        || t.starts_with("字符数")
    {
        return t.chars().any(|c| c.is_ascii_digit());
    }
    // Bracketed count forms: (283 / 300 characters), [283/300], （共283字）, 【283字】
    let inner = t
        .strip_prefix('(')
        .and_then(|s| s.strip_suffix(')'))
        .or_else(|| t.strip_prefix('[').and_then(|s| s.strip_suffix(']')))
        .or_else(|| t.strip_prefix('（').and_then(|s| s.strip_suffix('）')))
        .or_else(|| t.strip_prefix('【').and_then(|s| s.strip_suffix('】')));
    if let Some(inner) = inner {
        return is_count_body(inner.trim());
    }
    is_count_body(t)
}

fn is_count_body(s: &str) -> bool {
    let lower = s.to_ascii_lowercase();
    let stripped = lower
        .trim()
        .trim_start_matches("共")
        .trim()
        .trim_end_matches("characters")
        .trim_end_matches("character")
        .trim_end_matches("chars")
        .trim_end_matches("words")
        .trim_end_matches('字')
        .trim();
    // "283" alone is a number, not an annotation; require a unit or a ratio.
    let has_unit = lower.contains("character")
        || lower.contains("chars")
        || lower.contains("words")
        || s.contains('字');
    let mut parts = stripped.split('/');
    let first = parts.next().unwrap_or("").trim();
    let second = parts.next().map(|p| p.trim());
    let numeric = |v: &str| !v.is_empty() && v.chars().all(|c| c.is_ascii_digit() || c == ',');
    match second {
        Some(second) => numeric(first) && numeric(second) && parts.next().is_none(),
        None => has_unit && numeric(first),
    }
}

/// Strip an inline trailing count annotation from the last body line, e.g.
/// `...no shortcuts. *(283 / 300 characters)*`. Only bracketed/starred forms
/// at the very end are removed; in-sentence numbers stay.
fn strip_inline_count(line: &str) -> &str {
    let t = line.trim_end();
    for (open, close) in [('(', ')'), ('（', '）'), ('【', '】'), ('[', ']')] {
        if t.ends_with(close) || t.ends_with(&format!("{close}*")) {
            let core = t.trim_end_matches('*');
            if let Some(start) = core.rfind(open) {
                let inner = &core[start + open.len_utf8()..core.len() - close.len_utf8()];
                if start > 0 && is_count_body(inner.trim()) {
                    return core[..start].trim_end().trim_end_matches('*').trim_end();
                }
            }
        }
    }
    line
}

/// Deterministic single-point clean of generated text copy. See module docs.
pub fn clean_generated_output(raw: &str) -> String {
    let no_ansi = strip_ansi(raw);
    let unwrapped = unwrap_fence(&no_ansi);
    let mut lines: Vec<&str> = unwrapped.lines().collect();

    // Leading narration preamble lines (possibly several), then blank lines.
    loop {
        while lines.first().map(|l| l.trim().is_empty()).unwrap_or(false) {
            lines.remove(0);
        }
        match lines.first() {
            Some(first) if lines.len() > 1 && is_narration_preamble(first) => {
                lines.remove(0);
            }
            _ => break,
        }
    }
    // Leading title/heading line when a body follows (lone heading kept).
    while lines.first().map(|l| l.trim().is_empty()).unwrap_or(false) {
        lines.remove(0);
    }
    if lines.len() > 1 {
        let has_body = lines[1..].iter().any(|l| !l.trim().is_empty());
        if has_body && is_title_line(lines[0]) {
            lines.remove(0);
        }
    }

    // Trailing count annotations and separators left behind by them.
    let mut removed_count = false;
    loop {
        while lines.last().map(|l| l.trim().is_empty()).unwrap_or(false) {
            lines.pop();
        }
        match lines.last() {
            Some(last) if lines.len() > 1 && is_count_annotation(last) => {
                lines.pop();
                removed_count = true;
            }
            Some(last)
                if removed_count
                    && lines.len() > 1
                    && matches!(last.trim(), "---" | "***" | "___" | "—" | "-") =>
            {
                lines.pop();
            }
            _ => break,
        }
    }

    let mut text = lines.join("\n").trim().to_string();
    // Inline trailing count on the final line.
    if let Some(nl) = text.rfind('\n') {
        let (head, last) = text.split_at(nl + 1);
        let cleaned_last = strip_inline_count(last);
        if cleaned_last.len() != last.len() {
            text = format!("{head}{cleaned_last}").trim_end().to_string();
        }
    } else {
        let cleaned = strip_inline_count(&text).to_string();
        if !cleaned.is_empty() {
            text = cleaned;
        }
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn combined_day1_leak_is_cleaned() {
        let raw = "```text\nHere's a draft for you:\n\n# Day 1: Building in public\n\nShipped the first small thing today and it felt real. Small steps, honest notes, no shortcuts.\n\n*(283 / 300 characters)*\n```";
        assert_eq!(
            clean_generated_output(raw),
            "Shipped the first small thing today and it felt real. Small steps, honest notes, no shortcuts."
        );
    }

    #[test]
    fn title_and_count_suffix_without_fence() {
        let raw = "Title: Day 1\n\nBody copy here.\n\n(283 / 300 characters)";
        assert_eq!(clean_generated_output(raw), "Body copy here.");
    }

    #[test]
    fn narration_preamble_variants() {
        for raw in [
            "Here is your post:\n\nReal copy.",
            "I drafted this for you:\n\nReal copy.",
            "Sure! Here's a draft:\n\nReal copy.",
            "以下是为您准备的文案：\n\n真正的文案。",
        ] {
            let cleaned = clean_generated_output(raw);
            assert!(
                cleaned == "Real copy." || cleaned == "真正的文案。",
                "{raw:?} -> {cleaned:?}"
            );
        }
    }

    #[test]
    fn inline_trailing_count_removed() {
        assert_eq!(
            clean_generated_output("Body copy. *(283 / 300 characters)*"),
            "Body copy."
        );
        assert_eq!(
            clean_generated_output("正文内容。（共283字）"),
            "正文内容。"
        );
    }

    #[test]
    fn legit_prose_preserved() {
        // Numbers inside sentences, mid-body count-like line, lone heading.
        let prose = "We shipped 3 things in 300 days and grew 283%.\n\n283 / 300 characters is the limit I keep hitting.\n\nStill writing.";
        assert_eq!(clean_generated_output(prose), prose);
        assert_eq!(
            clean_generated_output("# Just a heading"),
            "# Just a heading"
        );
        let opener = "Here is the thing nobody tells you about building in public: it is mostly showing up on the boring days, again and again, until the work compounds.";
        assert_eq!(clean_generated_output(opener), opener);
        let code_post = "Use it like this:\n\n```rust\nfn main() {}\n```\n\nThat is all.";
        assert_eq!(clean_generated_output(code_post), code_post);
    }

    #[test]
    fn ansi_stripped() {
        assert_eq!(clean_generated_output("\u{1b}[32mCopy\u{1b}[0m"), "Copy");
    }

    #[test]
    fn target_validation_and_limits() {
        let bsky = validate_output_target(Some("bluesky"), None).unwrap();
        assert_eq!(bsky.platform_label.as_deref(), Some("Bluesky"));
        assert_eq!(bsky.char_limit, Some(300));
        let x = validate_output_target(Some("x"), Some(280)).unwrap();
        assert_eq!(x.char_limit, Some(280));
        let unknown = validate_output_target(Some("somewhere"), None).unwrap();
        assert_eq!(unknown.char_limit, None);
        assert!(validate_output_target(Some("x"), Some(0)).is_err());
        assert!(validate_output_target(Some("x"), Some(100_001)).is_err());
        assert!(validate_output_target(Some("bad;platform"), None).is_err());
        assert!(validate_output_target(None, None).is_ok());
    }

    #[test]
    fn prompt_contract_always_present() {
        let none =
            append_output_contract("Write a post", &validate_output_target(None, None).unwrap());
        assert!(none.to_lowercase().contains("no title"));
        let bsky = append_output_contract(
            "Write a post",
            &validate_output_target(Some("bluesky"), None).unwrap(),
        );
        assert!(bsky.contains("Bluesky") && bsky.contains("300"));
    }
}
