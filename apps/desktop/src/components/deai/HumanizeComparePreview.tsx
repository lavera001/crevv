// HumanizeComparePreview.tsx — side-by-side compare of the original draft and
// the humanize rewrite (I17 phase 1).
//
// Props-driven only: the caller supplies the DeaiPreview payload plus the two
// decision buttons. Nothing here touches the bridge, Tauri, or storage, and
// nothing here rewrites the draft on its own — only the author's explicit
// click calls onAccept / onDiscard.
//
// Not responsible for: producing the rewrite, the marker-hint list (see
// AiMarkerHints), or where the preview is mounted (phase 1: no mounting).

import type { CSSProperties } from "react";
import { colors, radius, spacing, type } from "../../tokens";
import type { HumanizeComparePreviewProps } from "./deaiContract";

const insertStyle: CSSProperties = {
  background: "rgba(195, 254, 19, 0.12)",
  color: colors.textPrimary,
  borderRadius: radius.small,
  padding: `0 ${spacing.xs}`,
};

const deleteStyle: CSSProperties = {
  color: colors.textFaint,
  textDecoration: "line-through",
};

const flagPillStyle: CSSProperties = {
  display: "inline-block",
  background: colors.amberBg,
  border: `1px solid ${colors.amberBorder}`,
  color: colors.amber,
  borderRadius: radius.small,
  padding: `0 ${spacing.xs}`,
  fontSize: type.caption,
  marginRight: spacing.xs,
};

function DiffBlock({
  title,
  testId,
  segments,
  showDiffStyles,
}: {
  title: string;
  testId: string;
  segments: { op: string; text: string }[];
  showDiffStyles: boolean;
}) {
  return (
    <div data-testid={testId}>
      <div style={{ color: colors.textSecondary, marginBottom: spacing.xs }}>{title}</div>
      <div style={{ whiteSpace: "pre-wrap", lineHeight: 1.6 }}>
        {segments.map((segment, index) => {
          if (segment.op === "Equal") {
            return <span key={index}>{segment.text}</span>;
          }
          if (segment.op === "Insert") {
            return showDiffStyles ? (
              <span key={index} style={insertStyle}>
                {segment.text}
              </span>
            ) : (
              <span key={index} style={deleteStyle}>
                {segment.text}
              </span>
            );
          }
          return showDiffStyles ? (
            <span key={index} style={deleteStyle}>
              {segment.text}
            </span>
          ) : null;
        })}
      </div>
    </div>
  );
}

function FlagList({
  title,
  testId,
  flags,
}: {
  title: string;
  testId: string;
  flags: { excerpt: string }[];
}) {
  if (flags.length === 0) return null;
  return (
    <div data-testid={testId}>
      <span style={{ color: colors.textSecondary, marginRight: spacing.xs }}>{title}</span>
      {flags.map((flag, index) => (
        <span key={index} style={flagPillStyle}>
          {flag.excerpt}
        </span>
      ))}
    </div>
  );
}

export function HumanizeComparePreview({ preview, onAccept, onDiscard }: HumanizeComparePreviewProps) {
  return (
    <section data-testid="deai-compare-preview">
      <DiffBlock
        title="Original"
        testId="deai-original"
        segments={[{ op: "Equal", text: preview.original }]}
        showDiffStyles={false}
      />
      <DiffBlock
        title="Rewrite"
        testId="deai-rewritten"
        segments={preview.segments}
        showDiffStyles
      />
      <div style={{ marginTop: spacing.sm }}>
        <FlagList title="Numbers added in rewrite (please verify):" testId="deai-added-numbers" flags={preview.added_numbers} />
        <FlagList title="Names added in rewrite (please verify):" testId="deai-added-names" flags={preview.added_names} />
        <FlagList title="Claims added in rewrite (please verify):" testId="deai-added-claims" flags={preview.added_claims} />
      </div>
      <div style={{ marginTop: spacing.sm, display: "flex", gap: spacing.sm }}>
        <button type="button" data-testid="deai-accept" onClick={onAccept}>
          Use rewrite
        </button>
        <button type="button" data-testid="deai-discard" onClick={onDiscard}>
          Discard, keep original
        </button>
      </div>
    </section>
  );
}
