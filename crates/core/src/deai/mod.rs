//! deai module (I17 phase 1): AI-flavor "humanize" rewrite, explicit
//! compare-preview with author confirmation, and English marker hints.
//!
//! Public surface (phase-1 scope):
//! - [`humanize`]: 3-level rewrite through the author's BYOK engine.
//! - [`preview`]: sentence diff + added number/name/claim flags +
//!   Accept/Discard (unconfirmed always yields the original).
//! - [`markers_en`]: deterministic English marker hints, hint-only contract
//!   (no severity, no score, never a publish gate).
//! - [`guard`]: red-line static assertions, enforced in CI.
//!
//! Not responsible for: JSON-RPC wiring (dispatch), the Tauri bridge, or
//! Studio integration — phase 1 is core + props-driven desktop components
//! only.

pub mod guard;
pub mod humanize;
pub mod markers_en;
pub mod preview;
pub mod prompts;

pub use humanize::{build_prompt_for, run_humanize, HumanizeOutput, HumanizeRequest};
pub use markers_en::{scan_markers, MarkerHint, MarkerScanner};
pub use preview::{
    apply_decision, build_preview, diff_sentences, AddedFlag, DiffOp, DiffSegment, PreviewDecision,
};
pub use prompts::HumanizeLevel;
