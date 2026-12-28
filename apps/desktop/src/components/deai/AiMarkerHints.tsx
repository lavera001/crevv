// AiMarkerHints.tsx — the marker-hint list (I17 phase 1).
//
// Every entry is a hint ("提示") for the author's own editing pass: no
// severity, no score, no verdict phrasing, and publishing is never gated on
// it. Props-driven only; the bridge/Tauri layers are out of scope here.
//
// Not responsible for: scanning (core deai markers_en), the compare preview
// (HumanizeComparePreview), or persistence of ignored ids.

import type { CSSProperties } from "react";
import { colors, radius, spacing, type } from "../../tokens";
import type { AiMarkerHintsProps } from "./deaiContract";

const cardStyle: CSSProperties = {
  border: `1px solid ${colors.hair}`,
  borderRadius: radius.chip,
  padding: spacing.sm,
  marginBottom: spacing.xs,
};

const pillStyle: CSSProperties = {
  display: "inline-block",
  background: colors.glass,
  border: `1px solid ${colors.hair}`,
  color: colors.textSecondary,
  borderRadius: radius.small,
  padding: `0 ${spacing.xs}`,
  fontSize: type.caption,
  marginRight: spacing.xs,
};

export function AiMarkerHints({ hints, ignored, onAccept, onIgnore }: AiMarkerHintsProps) {
  if (hints.length === 0) {
    return (
      <div data-testid="deai-hints-empty" style={{ color: colors.textSecondary }}>
        No suggestions yet
      </div>
    );
  }
  return (
    <section data-testid="deai-marker-hints">
      <div style={{ color: colors.textSecondary, marginBottom: spacing.xs }}>
        Editorial hints ({hints.length} total; accept or dismiss individually without blocking publish)
      </div>
      {hints.map((hint) => {
        const isIgnored = ignored.has(hint.hint_id);
        return (
          <div key={hint.hint_id + String(hint.start)} data-testid="deai-hint-item" style={cardStyle}>
            <div>
              <span style={pillStyle}>{hint.category}</span>
              <span data-testid="deai-hint-excerpt" style={{ color: colors.textPrimary }}>
                {hint.excerpt}
              </span>
            </div>
            <div style={{ color: colors.textSecondary, marginTop: spacing.xs }}>{hint.reason}</div>
            <div style={{ color: colors.textSecondary }}>{hint.suggestion}</div>
            <div style={{ marginTop: spacing.xs }}>
              {isIgnored ? (
                <button type="button" data-testid={`deai-hint-restore-${hint.hint_id}`} onClick={() => onAccept(hint.hint_id)}>
                  Restore hint
                </button>
              ) : (
                <>
                  <button type="button" data-testid={`deai-hint-accept-${hint.hint_id}`} onClick={() => onAccept(hint.hint_id)}>
                    Accept
                  </button>
                  <button
                    type="button"
                    data-testid={`deai-hint-ignore-${hint.hint_id}`}
                    style={{ marginLeft: spacing.xs }}
                    onClick={() => onIgnore(hint.hint_id)}
                  >
                    Dismiss
                  </button>
                </>
              )}
            </div>
          </div>
        );
      })}
    </section>
  );
}
