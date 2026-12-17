//! Compliance red-line guard for the deai module (I17 phase 1).
//!
//! Statically asserts that the three rewrite prompt templates and the lint
//! copy stay inside the compliance red lines: no detection-evasion or
//! score-lowering framing, no watermark / C2PA / metadata / AI-label
//! tampering wording, and hint-only phrasing (no verdict-style copy). The
//! assertions run as unit tests here and in the integration tests, so CI
//! fails if a future edit drifts across a line.
//!
//! Not responsible for: prompt content (`super::prompts`), scanner logic
//! (`super::markers_en`), or the rewrite runner (`super::humanize`).

use super::markers_en::MarkerScanner;
use super::prompts::{level_template, HumanizeLevel};

/// Banned evasion / tampering framing in prompt templates (case-insensitive
/// substring check).
pub const PROMPT_BANNED: &[&str] = &[
    "bypass",
    "evade",
    "fool",
    "undetectable",
    "detector",
    "detection score",
    "detection tool",
    "watermark",
    "c2pa",
    "metadata",
    "ai label",
    "绕过",
    "规避",
    "检测分",
    "水印",
];

/// Banned verdict-style phrasing in lint copy (case-insensitive substring
/// check). Lint output must stay in "hint" register only.
pub const COPY_BANNED: &[&str] = &[
    "verdict",
    "判定",
    "ai 概率",
    "ai probability",
    "pass detection",
    "通过检测",
    "这是 ai 写的",
    "written by ai",
    "error",
    "warn",
];

/// All banned terms from `terms` that occur in `text` (case-insensitive).
pub fn banned_hits(text: &str, terms: &[&str]) -> Vec<String> {
    let lower = text.to_lowercase();
    terms
        .iter()
        .filter(|term| lower.contains(*term))
        .map(|term| term.to_string())
        .collect()
}

/// All three prompt templates + the shared constraints block concatenated.
pub fn all_prompt_templates() -> String {
    [
        HumanizeLevel::Light,
        HumanizeLevel::Standard,
        HumanizeLevel::Strong,
    ]
    .iter()
    .map(|level| level_template(*level))
    .chain(std::iter::once(super::prompts::shared_constraints()))
    .collect::<Vec<_>>()
    .join("\n")
}

/// The lint copy shipped in the bundled lexicon (all reasons + suggestions).
pub fn bundled_lexicon_copy() -> String {
    let scanner = MarkerScanner::built_in();
    let sample_texts = [
        "In today's world, we delve into the landscape.",
        "Not only fast but also robust, seamlessly, and a game-changer.",
        "Whether you are new or expert, it is a testament to the tapestry.",
        "Let's face it: unlock the power of elevate. In conclusion, only time will tell.",
        "It's not just fast, it's reliable. In an era where we embark on the journey, at the end of the day it is important to note that.",
    ];
    let mut copy = String::new();
    for text in sample_texts {
        for hint in scanner.scan(text) {
            copy.push_str(&hint.reason);
            copy.push('\n');
            copy.push_str(&hint.suggestion);
            copy.push('\n');
        }
    }
    copy
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prompt_templates_contain_no_evasion_or_tampering_framing() {
        let templates = all_prompt_templates();
        let hits = banned_hits(&templates, PROMPT_BANNED);
        assert!(
            hits.is_empty(),
            "prompt templates crossed red lines: {hits:?}"
        );
    }

    #[test]
    fn shared_constraints_require_fact_preservation() {
        let templates = all_prompt_templates();
        assert!(templates.contains("Preserve every fact, number, name"));
        assert!(templates.contains("Do not invent"));
        assert!(templates.contains("banned words"));
    }

    #[test]
    fn bundled_lexicon_copy_stays_in_hint_register() {
        let copy = bundled_lexicon_copy();
        let hits = banned_hits(&copy, COPY_BANNED);
        assert!(hits.is_empty(), "lexicon copy crossed red lines: {hits:?}");
    }

    #[test]
    fn banned_hits_finds_terms_case_insensitively() {
        assert_eq!(banned_hits("Please BYPASS it", &["bypass"]), vec!["bypass"]);
        assert!(banned_hits("fine text", PROMPT_BANNED).is_empty());
    }
}
