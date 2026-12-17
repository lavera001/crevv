//! English AI-flavor marker hints (I17 phase 1).
//!
//! Deterministic scan over a fixed built-in lexicon
//! (`data/ai-markers-en.json`, compiled in via `include_str!`). Output is a
//! sorted list of [`MarkerHint`] — editorial "hints" only: no severity, no
//! score, no claim about who or what wrote the text, and nothing that blocks
//! publishing.
//!
//! Not responsible for: prompt building (`super::prompts`), the rewrite
//! (`super::humanize`), or the preview/diff model (`super::preview`).

use serde::Deserialize;

/// One editorial hint about a spot that may read as templated or vague.
///
/// Deliberately has no severity field and no score: output is a hint for the
/// author's own editing pass, never a verdict and never a publish gate.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct MarkerHint {
    /// Stable id in the deai namespace, e.g. `en.phrase.delve`. Independent
    /// from the draft-lint `rule_id` space.
    pub hint_id: String,
    /// `phrase` | `opener` | `closer` | `structure` | `sentence_rhythm`.
    pub category: String,
    /// Char offset of the matched span (chars, not bytes).
    pub start: usize,
    /// Char offset one past the end of the matched span.
    pub end: usize,
    /// The matched text.
    pub excerpt: String,
    /// Why this spot may read as templated or vague.
    pub reason: String,
    /// An editing suggestion, phrased as a question to the author.
    pub suggestion: String,
    /// Version of the lexicon this hint came from.
    pub lexicon_version: String,
}

/// Shape of one lexicon entry (phrase / opener / closer). All bundled
/// entries match case-insensitively; the `match` / `case_sensitive` JSON
/// keys are recorded in the lexicon for authors but resolved by the
/// pattern-keyed matchers here.
#[derive(Debug, Deserialize)]
struct LexiconEntry {
    hint_id: String,
    category: String,
    pattern: String,
    reason: String,
    suggestion: String,
}

/// Structure entries use the same shape; `match_kind` selects the matcher.
type StructureEntry = LexiconEntry;

#[derive(Debug, Deserialize)]
struct SentenceRhythm {
    min_run: usize,
    max_len_delta_ratio: f64,
}

#[derive(Debug, Deserialize)]
struct Lexicon {
    lexicon_version: String,
    entries: Vec<LexiconEntry>,
    openers: Vec<LexiconEntry>,
    closers: Vec<LexiconEntry>,
    structures: Vec<StructureEntry>,
    sentence_rhythm: SentenceRhythm,
}

/// Case-insensitive equality over two char slices (ASCII letters only).
fn chars_eq_ignore_case(a: &[char], b: &[char]) -> bool {
    a.len() == b.len()
        && a.iter()
            .zip(b.iter())
            .all(|(x, y)| x.eq_ignore_ascii_case(y))
}

/// Character offsets of every lowercase hit of `needle` in `text_chars`.
fn find_all(text_chars: &[char], needle: &[char]) -> Vec<usize> {
    if needle.is_empty() || text_chars.len() < needle.len() {
        return Vec::new();
    }
    let mut hits = Vec::new();
    for start in 0..=(text_chars.len() - needle.len()) {
        if chars_eq_ignore_case(&text_chars[start..start + needle.len()], needle) {
            hits.push(start);
        }
    }
    hits
}

fn is_word_char(c: char) -> bool {
    c.is_alphanumeric()
}

/// True when the span `start..start+len` sits on word boundaries.
fn at_word_boundary(text_chars: &[char], start: usize, len: usize) -> bool {
    let before_ok = start == 0 || !is_word_char(text_chars[start - 1]);
    let after_ok = start + len >= text_chars.len() || !is_word_char(text_chars[start + len]);
    before_ok && after_ok
}

/// Case-insensitive literal search, optionally word-boundary guarded.
fn find_literal(text_chars: &[char], pattern: &str, word_boundary: bool) -> Vec<(usize, usize)> {
    let needle: Vec<char> = pattern.chars().collect();
    find_all(text_chars, &needle)
        .into_iter()
        .filter(|&start| !word_boundary || at_word_boundary(text_chars, start, needle.len()))
        .map(|start| (start, start + needle.len()))
        .collect()
}

/// Find `first`, then `second` within `gap` chars after it (same line).
/// Returns the span covering both literals.
fn find_pair(text_chars: &[char], first: &str, second: &str, gap: usize) -> Option<(usize, usize)> {
    let first_chars: Vec<char> = first.chars().collect();
    let second_chars: Vec<char> = second.chars().collect();
    for f_start in find_all(text_chars, &first_chars) {
        let f_end = f_start + first_chars.len();
        let search_limit = (f_end + gap).min(text_chars.len());
        let window = &text_chars[f_end..search_limit];
        if let Some(s_rel) = find_all(window, &second_chars).first() {
            let s_end = f_end + s_rel + second_chars.len();
            // Keep the pair inside one sentence: no sentence terminator
            // between the two halves.
            let between = &text_chars[f_end..f_end + s_rel];
            if !between.iter().any(|c| matches!(c, '.' | '!' | '?')) {
                return Some((f_start, s_end));
            }
        }
    }
    None
}

/// Match `X, Y, and Z` where each item is a run of 1..=`max_item` non-separator
/// chars. Returns the span of the whole list.
fn find_triple_list(text_chars: &[char], max_item: usize) -> Option<(usize, usize)> {
    let n = text_chars.len();
    for comma1 in 1..n {
        if text_chars[comma1] != ',' {
            continue;
        }
        // item1 = text up to comma1, must be a single word-ish run.
        let item1_start = match last_word_start(text_chars, comma1) {
            Some(s) => s,
            None => continue,
        };
        if comma1 - item1_start > max_item {
            continue;
        }
        // item2 starts after ", " and runs to the next comma.
        let mut i = comma1 + 1;
        while i < n && text_chars[i] == ' ' {
            i += 1;
        }
        let item2_start = i;
        while i < n && text_chars[i] != ',' && text_chars[i] != '.' && text_chars[i] != '\n' {
            i += 1;
        }
        if i >= n || text_chars[i] != ',' || i == item2_start || i - item2_start > max_item {
            continue;
        }
        // ", and " after item2.
        let after = &text_chars[i..(i + 6).min(n)];
        let and_prefix: Vec<char> = ", and ".chars().collect();
        let has_and = after.len() >= and_prefix.len()
            && after[..and_prefix.len()]
                .iter()
                .zip(and_prefix.iter())
                .all(|(a, b)| a.eq_ignore_ascii_case(b));
        if !has_and {
            continue;
        }
        let item3_start = i + and_prefix.len();
        let mut j = item3_start;
        while j < n && text_chars[j] != ',' && text_chars[j] != '.' && text_chars[j] != '\n' {
            j += 1;
        }
        if j == item3_start || j - item3_start > max_item {
            continue;
        }
        return Some((item1_start, j));
    }
    None
}

/// Start index of the last word-ish run ending at `end` (exclusive).
fn last_word_start(text_chars: &[char], end: usize) -> Option<usize> {
    let mut s = end;
    while s > 0 && is_word_char(text_chars[s - 1]) {
        s -= 1;
    }
    if s == end {
        None
    } else {
        Some(s)
    }
}

/// Interpret one structure entry. The bundled lexicon's structure patterns are
/// matched by dedicated deterministic matchers keyed on the pattern text; an
/// unknown pattern is skipped rather than approximated.
fn match_structure(text_chars: &[char], entry: &StructureEntry) -> Option<(usize, usize)> {
    match entry.pattern.as_str() {
        r"\bnot only\b[^.!?]{0,80}?\bbut also\b" => {
            find_pair(text_chars, "not only", "but also", 80)
        }
        r"\bit'?s not just\b[^.!?]{0,80}?\b(it'?s|it is)\b" => {
            find_pair(text_chars, "not just", "it's", 80)
                .or_else(|| find_pair(text_chars, "not just", "it is", 80))
        }
        r"\bwhether you are\b[^.!?]{0,100}?\bor\b" => {
            find_pair(text_chars, "whether you are", "or", 100)
        }
        r"\b\w+[^,;.]{0,40}, \w+[^,;.]{0,40}, and \w+" => find_triple_list(text_chars, 41),
        _ => None,
    }
}

/// Sentence-split a text into (start, end) char ranges. Sentences end at
/// `.`, `!`, `?` or `\n`; the terminator stays inside the sentence.
fn split_sentences(text_chars: &[char]) -> Vec<(usize, usize)> {
    let mut sentences = Vec::new();
    let mut start = 0usize;
    for (i, c) in text_chars.iter().enumerate() {
        if matches!(c, '.' | '!' | '?' | '\n') {
            if i > start {
                sentences.push((start, i + 1));
            }
            start = i + 1;
        }
    }
    if start < text_chars.len() {
        sentences.push((start, text_chars.len()));
    }
    sentences
}

/// Lexicon loaded from the compiled-in JSON.
pub struct MarkerScanner {
    lexicon: Lexicon,
}

impl MarkerScanner {
    /// Load the built-in English lexicon.
    ///
    /// # Panics
    /// Panics if the compiled-in lexicon is invalid JSON — a build-time
    /// invariant, tested in CI.
    pub fn built_in() -> Self {
        Self::parse(include_str!("data/ai-markers-en.json"))
    }

    /// Parse a lexicon from a JSON string (visible for tests).
    pub fn parse(json: &str) -> Self {
        Self {
            lexicon: serde_json::from_str(json).expect("bundled ai-markers-en.json is valid"),
        }
    }

    /// The lexicon version string, e.g. `en-1.0.0`.
    pub fn lexicon_version(&self) -> &str {
        &self.lexicon.lexicon_version
    }

    /// Deterministic scan: hints sorted by `start`, ties by `hint_id`.
    pub fn scan(&self, text: &str) -> Vec<MarkerHint> {
        let chars: Vec<char> = text.chars().collect();
        let mut hints: Vec<MarkerHint> = Vec::new();

        let literal_groups = [
            ("phrase", &self.lexicon.entries),
            ("opener", &self.lexicon.openers),
            ("closer", &self.lexicon.closers),
        ];
        for (fallback_category, group) in literal_groups {
            for entry in group {
                let hits = find_literal(&chars, &entry.pattern, true);
                for (start, end) in hits {
                    hints.push(self.hint(entry, fallback_category, &chars, start, end));
                }
            }
        }

        for entry in &self.lexicon.structures {
            if let Some((start, end)) = match_structure(&chars, entry) {
                hints.push(self.hint(entry, "structure", &chars, start, end));
            }
        }

        hints.extend(self.rhythm_hints(&chars));
        hints.sort_by(|a, b| a.start.cmp(&b.start).then(a.hint_id.cmp(&b.hint_id)));
        hints
    }

    fn hint(
        &self,
        entry: &LexiconEntry,
        fallback_category: &str,
        chars: &[char],
        start: usize,
        end: usize,
    ) -> MarkerHint {
        let category = if entry.category.is_empty() {
            fallback_category.to_string()
        } else {
            entry.category.clone()
        };
        MarkerHint {
            hint_id: entry.hint_id.clone(),
            category,
            start,
            end,
            excerpt: chars[start..end].iter().collect(),
            reason: entry.reason.clone(),
            suggestion: entry.suggestion.clone(),
            lexicon_version: self.lexicon.lexicon_version.clone(),
        }
    }

    /// Sentence-rhythm hints: a run of ≥ `min_run` consecutive sentences whose
    /// lengths stay within `max_len_delta_ratio` of each other. One hint per
    /// run, anchored at the run's first sentence.
    fn rhythm_hints(&self, chars: &[char]) -> Vec<MarkerHint> {
        let rhythm = &self.lexicon.sentence_rhythm;
        let sentences = split_sentences(chars);
        let mut hints = Vec::new();
        let mut i = 0usize;
        while i < sentences.len() {
            let mut run_end = i;
            while run_end + 1 < sentences.len() {
                let a = sentences[run_end].1 - sentences[run_end].0;
                let b = sentences[run_end + 1].1 - sentences[run_end + 1].0;
                let lo = a.min(b) as f64;
                let hi = a.max(b) as f64;
                if lo > 0.0 && (hi - lo) / lo <= rhythm.max_len_delta_ratio {
                    run_end += 1;
                } else {
                    break;
                }
            }
            let run_len = run_end - i + 1;
            if run_len >= rhythm.min_run {
                let (start, end) = (sentences[i].0, sentences[run_end].1);
                hints.push(MarkerHint {
                    hint_id: "en.rhythm.uniform-sentence-lengths".into(),
                    category: "sentence_rhythm".into(),
                    start,
                    end,
                    excerpt: chars[start..end.min(chars.len())].iter().collect(),
                    reason: format!(
                        "{run_len} consecutive sentences are nearly the same length, which can read as a steady template rhythm"
                    ),
                    suggestion: "Consider varying the rhythm: one short sentence among longer ones often reads more natural".into(),
                    lexicon_version: self.lexicon.lexicon_version.clone(),
                });
                i = run_end + 1;
            } else {
                i += 1;
            }
        }
        hints
    }
}

/// Convenience wrapper: scan with the built-in lexicon.
pub fn scan_markers(text: &str) -> Vec<MarkerHint> {
    MarkerScanner::built_in().scan(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn literal_word_match_respects_boundaries() {
        let hits = find_literal(&"they delved".chars().collect::<Vec<_>>(), "delve", true);
        assert!(hits.is_empty(), "substring of another word must not match");
        let hits = find_literal(&"Delve in.".chars().collect::<Vec<_>>(), "delve", true);
        assert_eq!(hits, vec![(0, 5)]);
    }

    #[test]
    fn scan_is_sorted_and_deterministic() {
        let scanner = MarkerScanner::built_in();
        let text =
            "In today's world, we delve into the landscape. It's a testament to robust design.";
        let first = scanner.scan(text);
        let second = scanner.scan(text);
        assert_eq!(first, second);
        let mut starts: Vec<usize> = first.iter().map(|h| h.start).collect();
        assert!(starts.windows(2).all(|w| w[0] <= w[1]), "sorted by start");
        starts.clear();
        assert!(first.iter().all(|h| h.lexicon_version == "en-1.0.0"));
    }

    #[test]
    fn structure_not_only_but_also_is_found() {
        let scanner = MarkerScanner::built_in();
        let text = "It is not only fast but also reliable.";
        let hints = scanner.scan(text);
        assert!(hints
            .iter()
            .any(|h| h.hint_id == "en.structure.not-only-but-also"));
    }

    #[test]
    fn rhythm_run_of_uniform_sentences_gets_one_hint() {
        let scanner = MarkerScanner::built_in();
        // 4 sentences, each 20 chars incl. terminator.
        let text = "The cat sat on mats.\nThe dog napped today.\nThe bird sang along.\nThe fish swam around.";
        let hints = scanner.scan(text);
        let rhythm: Vec<_> = hints
            .iter()
            .filter(|h| h.category == "sentence_rhythm")
            .collect();
        assert_eq!(rhythm.len(), 1);
    }
}
