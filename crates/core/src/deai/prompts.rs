//! Built-in rewrite prompt templates for the three humanize levels
//! (I17 phase 1).
//!
//! Three level templates + a shared constraints block + an optional style
//! anchoring block. Compliance red lines are hard requirements on this file's
//! content — see `super::guard`, which statically asserts them in CI.
//!
//! Not responsible for: running the rewrite (`super::humanize`), lexicon
//! scanning (`super::markers_en`), or UI strings (desktop components).

/// Rewrite strength levels. Default is [`HumanizeLevel::Standard`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum HumanizeLevel {
    /// Replace stock phrases and template openers/closers only; keep the
    /// original sentence structure and order.
    Light,
    /// Light, plus sentence-rhythm and connector cleanup; keeps meaning and
    /// facts.
    #[default]
    Standard,
    /// Full rewrite of the expression while preserving every fact and the
    /// author's stance; may re-order paragraphs, adds/removes no facts.
    Strong,
}

impl HumanizeLevel {
    /// Stable lowercase key (used in request payloads and logs).
    pub fn as_str(&self) -> &'static str {
        match self {
            HumanizeLevel::Light => "light",
            HumanizeLevel::Standard => "standard",
            HumanizeLevel::Strong => "strong",
        }
    }
}

/// Optional style-anchoring inputs the author can attach.
#[derive(Debug, Clone, Default)]
pub struct StyleAnchors<'a> {
    /// The persona's tone/voice description, if any.
    pub persona_voice: Option<&'a str>,
    /// Words the persona never uses.
    pub persona_banned: &'a [String],
    /// Short samples of the author's own past writing (length-capped).
    pub style_samples: &'a [String],
}

/// Shared constraints appended to every level's template. Red lines: facts
/// stay, nothing invented, no detection-tool framing.
const SHARED_CONSTRAINTS: &str = "\
Constraints (must all hold):
- Preserve every fact, number, name, date/time, and the author's own viewpoint exactly as stated. Do not invent experiences, cases, numbers, or conclusions the original does not contain.
- Follow the persona's tone description and the wording habits of the author's samples, and never use the persona's banned words.
- The aim is text that reads like this particular author and stays concrete; the goal of this rewrite is not defined by any external tool's opinion of the text.
- Output only the rewritten body text, with no explanations before or after.";

/// Per-level instruction blocks.
const LIGHT_BODY: &str = "\
Task: light touch-up.
- Replace only stock filler phrases and template openers/closers with plain, specific wording.
- Keep each sentence's structure and the original sentence order.
- Change nothing else.";

const STANDARD_BODY: &str = "\
Task: standard rewrite.
- Do everything the light touch-up does, plus adjust sentence rhythm and remove redundant connectors.
- Keep the original meaning, every fact, and the author's viewpoint unchanged.
- Reordering sentences is allowed only when the meaning is untouched.";

const STRONG_BODY: &str = "\
Task: strong rewrite.
- Rewrite the expression throughout while preserving every fact and the author's viewpoint.
- Paragraphs may be reorganized; facts may not be added, dropped, or altered.
- Every claim in the original must remain attributable to the original.";

/// The full template for one level: level body + shared constraints.
pub fn level_template(level: HumanizeLevel) -> &'static str {
    match level {
        HumanizeLevel::Light => LIGHT_BODY,
        HumanizeLevel::Standard => STANDARD_BODY,
        HumanizeLevel::Strong => STRONG_BODY,
    }
}

/// The shared constraints block (appended to every level's prompt).
pub fn shared_constraints() -> &'static str {
    SHARED_CONSTRAINTS
}

/// Cap for style samples and persona voice so the prompt stays bounded.
const MAX_ANCHOR_CHARS: usize = 1200;

fn truncate(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        text.to_string()
    } else {
        let mut out: String = text.chars().take(max).collect();
        out.push('…');
        out
    }
}

/// Build the full humanize prompt for `level`.
///
/// Layout: level task → style anchoring (optional) → shared constraints →
/// original text.
pub fn build_humanize_prompt(
    original: &str,
    level: HumanizeLevel,
    anchors: &StyleAnchors<'_>,
) -> String {
    let mut prompt = String::new();
    prompt.push_str(level_template(level));
    prompt.push_str("\n\n");

    let mut anchor = String::new();
    if let Some(voice) = anchors.persona_voice {
        if !voice.trim().is_empty() {
            anchor.push_str(&format!(
                "Persona voice (tone reference):\n{}\n\n",
                truncate(voice, MAX_ANCHOR_CHARS)
            ));
        }
    }
    if !anchors.persona_banned.is_empty() {
        anchor.push_str("Persona banned words (never use): ");
        anchor.push_str(&anchors.persona_banned.join(", "));
        anchor.push_str("\n\n");
    }
    if !anchors.style_samples.is_empty() {
        anchor.push_str("Author's own past writing (style samples):\n");
        for sample in anchors.style_samples {
            anchor.push_str("---\n");
            anchor.push_str(&truncate(sample, MAX_ANCHOR_CHARS));
            anchor.push('\n');
        }
        anchor.push('\n');
    }
    if !anchor.is_empty() {
        prompt.push_str("Style anchoring:\n");
        prompt.push_str(&anchor);
    }

    prompt.push_str(SHARED_CONSTRAINTS);
    prompt.push_str("\n\nOriginal text:\n");
    prompt.push_str(original);
    prompt
}
