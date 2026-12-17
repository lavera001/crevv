//! Humanize rewrite runner (I17 phase 1).
//!
//! Builds the prompt for the chosen [`HumanizeLevel`] and runs one rewrite
//! through the author's own BYOK engine via the public
//! `crate::draft::engine::{EngineConfig, run_generation}` interface. Reads
//! only that public interface; never touches `draft/` internals.
//!
//! Not responsible for: prompt content (`super::prompts`), the preview model
//! (`super::preview`), or lexicon scanning (`super::markers_en`).

use super::prompts::{build_humanize_prompt, HumanizeLevel, StyleAnchors};
use crate::draft::engine::{run_generation, EngineConfig, FrameSink};
use crate::draft::{DraftError, DraftFrame};

/// Inputs for one humanize rewrite.
pub struct HumanizeRequest {
    /// The original draft text.
    pub text: String,
    /// Rewrite strength; Standard when defaulted via `HumanizeRequest::new`.
    pub level: HumanizeLevel,
    /// Optional persona tone/voice description.
    pub persona_voice: Option<String>,
    /// Words the persona never uses.
    pub persona_banned: Vec<String>,
    /// Short samples of the author's own past writing.
    pub style_samples: Vec<String>,
    /// The author's BYOK engine config.
    pub engine: EngineConfig,
}

impl HumanizeRequest {
    /// Build a request; `level` defaults to Standard when `None`.
    pub fn new(text: String, level: Option<HumanizeLevel>, engine: EngineConfig) -> Self {
        Self {
            text,
            level: level.unwrap_or_default(),
            persona_voice: None,
            persona_banned: Vec::new(),
            style_samples: Vec::new(),
            engine,
        }
    }
}

/// Output of one humanize rewrite.
#[derive(Debug, Clone)]
pub struct HumanizeOutput {
    /// The prompt sent to the engine (kept for archiving and review).
    pub prompt: String,
    /// The engine's rewrite.
    pub rewritten: String,
}

/// A `FrameSink` that accumulates the rewrite text; never cancels.
struct TextSink {
    text: String,
}

impl TextSink {
    fn new() -> Self {
        Self {
            text: String::new(),
        }
    }
}

impl FrameSink for TextSink {
    fn frame(&mut self, frame: DraftFrame) {
        if let Some(t) = &frame.text {
            self.text.push_str(t);
        }
    }

    fn cancelled(&self) -> bool {
        false
    }

    fn text(&self) -> String {
        self.text.clone()
    }
}

/// Build the prompt for `request` (visible separately for tests and archiving).
pub fn build_prompt_for(request: &HumanizeRequest) -> String {
    let anchors = StyleAnchors {
        persona_voice: request.persona_voice.as_deref(),
        persona_banned: &request.persona_banned,
        style_samples: &request.style_samples,
    };
    build_humanize_prompt(&request.text, request.level, &anchors)
}

/// Run one humanize rewrite against the request's engine. One call, no retry;
/// returns the prompt actually sent plus the engine's text. The original text
/// is only read, never persisted by this layer.
pub fn run_humanize(request: &HumanizeRequest) -> Result<HumanizeOutput, DraftError> {
    let prompt = build_prompt_for(request);
    let mut sink = TextSink::new();
    run_generation(&request.engine, &prompt, &mut sink)?;
    Ok(HumanizeOutput {
        prompt,
        rewritten: sink.text(),
    })
}
