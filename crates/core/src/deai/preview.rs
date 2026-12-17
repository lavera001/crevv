//! Humanize preview model (I17 phase 1).
//!
//! Sentence-level diff between the original and the rewrite, plus flags for
//! numbers, proper names, and claim sentences the rewrite added, so the
//! author can verify facts at a glance. `apply_decision` is the only way to
//! get a final text: Discard and any unconfirmed state return the original.
//!
//! Not responsible for: running the rewrite (`super::humanize`), hint
//! scanning (`super::markers_en`), or UI rendering (desktop components).

/// Diff op for one segment.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DiffOp {
    /// Same sentence in both texts.
    Equal,
    /// Present in the original, absent from the rewrite.
    Delete,
    /// Present in the rewrite, absent from the original.
    Insert,
}

/// One diff segment.
#[derive(Debug, Clone, PartialEq)]
pub struct DiffSegment {
    pub op: DiffOp,
    pub text: String,
}

/// The author's explicit decision on a preview.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PreviewDecision {
    /// The author explicitly confirmed the rewrite.
    Accept,
    /// The author explicitly kept the original.
    Discard,
}

/// A number/proper-name/claim flag on the rewrite side.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct AddedFlag {
    /// `number` | `name` | `claim`
    pub kind: String,
    /// The flagged span.
    pub excerpt: String,
    /// Char offsets in the rewrite text (chars, not bytes).
    pub start: usize,
    /// Char offset one past the end.
    pub end: usize,
}

/// Full preview payload for the desktop compare preview.
#[derive(Debug, Clone)]
pub struct HumanizePreview {
    /// The untouched original.
    pub original: String,
    /// The engine's rewrite.
    pub rewritten: String,
    /// Sentence-level diff segments.
    pub segments: Vec<DiffSegment>,
    /// Numbers present in the rewrite but not in the original.
    pub added_numbers: Vec<AddedFlag>,
    /// Proper-name tokens in the rewrite but not in the original.
    pub added_names: Vec<AddedFlag>,
    /// Claim-style sentences in the rewrite that the original did not contain.
    pub added_claims: Vec<AddedFlag>,
    /// Marker hints on the original.
    pub markers_before: Vec<super::markers_en::MarkerHint>,
    /// Marker hints on the rewrite.
    pub markers_after: Vec<super::markers_en::MarkerHint>,
}

/// Split text into sentence strings (trimmed, non-empty).
fn sentences(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = String::new();
    for c in text.chars() {
        current.push(c);
        if matches!(c, '.' | '!' | '?' | '\n') {
            let trimmed = current.trim().to_string();
            if !trimmed.is_empty() {
                out.push(trimmed);
            }
            current.clear();
        }
    }
    let trimmed = current.trim().to_string();
    if !trimmed.is_empty() {
        out.push(trimmed);
    }
    out
}

/// Longest common subsequence over sentence lists (item indices).
fn lcs_pairs(a: &[String], b: &[String]) -> Vec<(usize, usize)> {
    let n = a.len();
    let m = b.len();
    let mut table = vec![vec![0usize; m + 1]; n + 1];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            table[i][j] = if a[i] == b[j] {
                table[i + 1][j + 1] + 1
            } else {
                table[i + 1][j].max(table[i][j + 1])
            };
        }
    }
    let mut pairs = Vec::new();
    let (mut i, mut j) = (0usize, 0usize);
    while i < n && j < m {
        if a[i] == b[j] {
            pairs.push((i, j));
            i += 1;
            j += 1;
        } else if table[i + 1][j] >= table[i][j + 1] {
            i += 1;
        } else {
            j += 1;
        }
    }
    pairs
}

/// Sentence-level diff: Equal runs merged per side, Deletes and Inserts
/// emitted in aligned order.
pub fn diff_sentences(original: &str, rewritten: &str) -> Vec<DiffSegment> {
    let a = sentences(original);
    let b = sentences(rewritten);
    let pairs = lcs_pairs(&a, &b);
    let mut segments: Vec<DiffSegment> = Vec::new();
    let mut push_run = |op: DiffOp, items: &[String], start: usize, end: usize| {
        if end > start {
            let text = items[start..end].join(" ");
            if let Some(last) = segments.last_mut() {
                if last.op == op {
                    last.text.push(' ');
                    last.text.push_str(&text);
                    return;
                }
            }
            segments.push(DiffSegment { op, text });
        }
    };
    let mut ai = 0usize;
    let mut bi = 0usize;
    for (pa, pb) in &pairs {
        push_run(DiffOp::Delete, &a, ai, *pa);
        push_run(DiffOp::Insert, &b, bi, *pb);
        push_run(DiffOp::Equal, &a, *pa, *pa + 1);
        ai = pa + 1;
        bi = pb + 1;
    }
    push_run(DiffOp::Delete, &a, ai, a.len());
    push_run(DiffOp::Insert, &b, bi, b.len());
    segments
}

/// Numeric token spans (multi-digit runs, optionally with separators) in
/// `text`, as char offsets.
fn number_spans(text: &str) -> Vec<(usize, usize)> {
    let chars: Vec<char> = text.chars().collect();
    let mut spans = Vec::new();
    let mut i = 0usize;
    while i < chars.len() {
        if chars[i].is_ascii_digit() {
            let start = i;
            while i < chars.len()
                && (chars[i].is_ascii_digit()
                    || chars[i] == '.'
                    || chars[i] == ','
                    || chars[i] == '%')
            {
                i += 1;
            }
            // Trim trailing separators.
            let mut end = i;
            while end > start && matches!(chars[end - 1], '.' | ',' | '%') {
                end -= 1;
            }
            if end > start {
                spans.push((start, end));
            }
        } else {
            i += 1;
        }
    }
    spans
}

/// Proper-name token spans: capitalized words not at sentence start, or
/// all-caps tokens of 2+ letters, as char offsets.
fn name_spans(text: &str) -> Vec<(usize, usize)> {
    let chars: Vec<char> = text.chars().collect();
    let mut spans = Vec::new();
    let mut at_sentence_start = true;
    let mut i = 0usize;
    while i < chars.len() {
        let c = chars[i];
        if c.is_whitespace() || matches!(c, '.' | '!' | '?' | ',' | ';' | ':' | '"' | '(' | ')') {
            if matches!(c, '.' | '!' | '?') {
                at_sentence_start = true;
            } else if !c.is_whitespace() {
                at_sentence_start = false;
            }
            i += 1;
            continue;
        }
        if c.is_alphabetic() {
            let start = i;
            while i < chars.len()
                && (chars[i].is_alphanumeric() || chars[i] == '-' || chars[i] == '\'')
            {
                i += 1;
            }
            let word: Vec<char> = chars[start..i].to_vec();
            let all_caps = word.len() >= 2 && word.iter().all(|ch| !ch.is_lowercase());
            let cap_initial = word[0].is_uppercase();
            if (all_caps && word.len() >= 2) || (cap_initial && !at_sentence_start) {
                spans.push((start, i));
            }
            at_sentence_start = false;
        } else {
            at_sentence_start = false;
            i += 1;
        }
    }
    spans
}

/// True when the sentence reads as a claim-style conclusion (superlative or
/// verdict-adjacent phrasing kept deliberately mild and descriptive).
fn is_claim_sentence(sentence: &str) -> bool {
    let lower = sentence.to_lowercase();
    const STARTERS: &[&str] = &[
        "in conclusion",
        "the key takeaway",
        "the most important",
        "this proves",
        "this shows that",
        "always",
        "never",
        "everyone",
        "no one",
        "the best",
        "the worst",
    ];
    STARTERS
        .iter()
        .any(|s| lower.starts_with(s) || lower.contains(&format!(". {s}")))
}

/// Flags on `rewritten` for number/name tokens absent from `original`, and
/// claim sentences absent from the original.
pub fn added_flags(
    original: &str,
    rewritten: &str,
) -> (Vec<AddedFlag>, Vec<AddedFlag>, Vec<AddedFlag>) {
    let orig_chars: Vec<char> = original.chars().collect();
    let orig_lower: String = orig_chars.iter().collect::<String>().to_lowercase();

    let mut numbers = Vec::new();
    for (start, end) in number_spans(rewritten) {
        let excerpt: String = rewritten.chars().skip(start).take(end - start).collect();
        if !orig_lower.contains(&excerpt.to_lowercase()) {
            numbers.push(AddedFlag {
                kind: "number".into(),
                excerpt: excerpt.clone(),
                start,
                end,
            });
        }
    }

    let mut names = Vec::new();
    for (start, end) in name_spans(rewritten) {
        let excerpt: String = rewritten.chars().skip(start).take(end - start).collect();
        if !orig_lower.contains(&excerpt.to_lowercase()) {
            names.push(AddedFlag {
                kind: "name".into(),
                excerpt: excerpt.clone(),
                start,
                end,
            });
        }
    }

    let orig_sentences = sentences(original);
    let mut claims = Vec::new();
    let mut offset = 0usize;
    for sentence in sentences(rewritten) {
        let start = rewritten[offset..]
            .find(&sentence)
            .map(|p| offset + p)
            .unwrap_or(offset);
        let end = start + sentence.chars().count();
        offset = end;
        let is_new = !orig_sentences
            .iter()
            .any(|s| s.to_lowercase() == sentence.to_lowercase());
        if is_new && is_claim_sentence(&sentence) {
            claims.push(AddedFlag {
                kind: "claim".into(),
                excerpt: sentence.clone(),
                start,
                end,
            });
        }
    }

    (numbers, names, claims)
}

/// Build the full preview payload (diff + flags + marker hints before/after).
pub fn build_preview(original: &str, rewritten: &str) -> HumanizePreview {
    let (added_numbers, added_names, added_claims) = added_flags(original, rewritten);
    HumanizePreview {
        original: original.to_string(),
        rewritten: rewritten.to_string(),
        segments: diff_sentences(original, rewritten),
        added_numbers,
        added_names,
        added_claims,
        markers_before: super::markers_en::scan_markers(original),
        markers_after: super::markers_en::scan_markers(rewritten),
    }
}

/// Apply the author's decision. Only an explicit `Accept` yields the rewrite;
/// `Discard` — and any unconfirmed call path, since the caller must construct
/// a decision to get the rewrite at all — returns the original.
pub fn apply_decision(preview: &HumanizePreview, decision: PreviewDecision) -> String {
    match decision {
        PreviewDecision::Accept => preview.rewritten.clone(),
        PreviewDecision::Discard => preview.original.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diff_marks_delete_insert_equal() {
        let segments = diff_sentences("A. B.", "A. C.");
        assert!(segments.contains(&DiffSegment {
            op: DiffOp::Equal,
            text: "A.".into()
        }));
        assert!(segments.contains(&DiffSegment {
            op: DiffOp::Delete,
            text: "B.".into()
        }));
        assert!(segments.contains(&DiffSegment {
            op: DiffOp::Insert,
            text: "C.".into()
        }));
    }

    #[test]
    fn added_numbers_and_names_are_flagged() {
        let (numbers, names, _) = added_flags(
            "We shipped in May.",
            "We shipped 3 versions in May for NASA.",
        );
        assert!(numbers.iter().any(|f| f.excerpt == "3"));
        assert!(names.iter().any(|f| f.excerpt == "NASA"));
    }

    #[test]
    fn numbers_in_original_are_not_flagged() {
        let (numbers, _, _) = added_flags("We shipped 3 versions.", "We shipped 3 versions.");
        assert!(numbers.is_empty());
    }

    #[test]
    fn apply_decision_discard_returns_original() {
        let preview = build_preview("A.", "B.");
        assert_eq!(apply_decision(&preview, PreviewDecision::Discard), "A.");
        assert_eq!(apply_decision(&preview, PreviewDecision::Accept), "B.");
    }

    #[test]
    fn claim_flag_only_on_new_claim_sentences() {
        let (_, _, claims) = added_flags(
            "The most important thing is shipping.",
            "The most important thing is shipping. In conclusion, this proves our point.",
        );
        assert_eq!(claims.len(), 1);
        assert!(claims[0].excerpt.starts_with("In conclusion"));
    }
}
