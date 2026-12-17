// deaiContract.ts — frontend types for the deai phase-1 components.
//
// Mirrors the core deai output shapes one-to-one (crate crevv-core,
// crates/core/src/deai). Props-driven only: nothing here talks to the bridge
// or Tauri. Field names match the core's serde JSON exactly.

/// One editorial marker hint. Hint-only contract: no severity, no score.
export interface DeaiMarkerHint {
  hint_id: string;
  category: string;
  start: number;
  end: number;
  excerpt: string;
  reason: string;
  suggestion: string;
  lexicon_version: string;
}

/// One diff segment op.
export type DeaiDiffOp = "Equal" | "Delete" | "Insert";

/// One sentence-level diff segment.
export interface DeaiDiffSegment {
  op: DeaiDiffOp;
  text: string;
}

/// One added number/name/claim flag on the rewrite side.
export interface DeaiAddedFlag {
  kind: string;
  excerpt: string;
  start: number;
  end: number;
}

/// Full compare-preview payload (matches core HumanizePreview).
export interface DeaiPreview {
  original: string;
  rewritten: string;
  segments: DeaiDiffSegment[];
  added_numbers: DeaiAddedFlag[];
  added_names: DeaiAddedFlag[];
  added_claims: DeaiAddedFlag[];
  markers_before: DeaiMarkerHint[];
  markers_after: DeaiMarkerHint[];
}

/// The author's explicit decision. Unconfirmed means no call happens: the
/// caller only invokes onAccept / onDiscard from explicit clicks.
export type DeaiDecision = "accept" | "discard";

/// Props for HumanizeComparePreview.
export interface HumanizeComparePreviewProps {
  preview: DeaiPreview;
  onAccept: () => void;
  onDiscard: () => void;
}

/// Props for AiMarkerHints.
export interface AiMarkerHintsProps {
  hints: DeaiMarkerHint[];
  /** Which hint ids the author chose to ignore. */
  ignored: ReadonlySet<string>;
  onAccept: (hintId: string) => void;
  onIgnore: (hintId: string) => void;
}
