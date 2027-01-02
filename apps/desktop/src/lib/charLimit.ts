/**
 * charLimit.ts — Shared platform length counting & thread splitting helper for Studio.
 *
 * Reuses PLATFORM_CHAR_LIMITS / tightestPlatformTarget from draftSession.ts and
 * countGraphemes / utf8Bytes from workflowRunner.ts so the main Draft area and
 * dry-run preflight share one counting/limit source of truth.
 */

import { PLATFORM_CHAR_LIMITS, tightestPlatformTarget } from "./draftSession";
import { countGraphemes, utf8Bytes } from "./workflowRunner";

export type PlatformLengthUnit = "graphemes" | "weighted" | "bytes";

export interface PlatformMeasurement {
  platform?: string;
  count: number;
  limit?: number;
  unit: PlatformLengthUnit;
  remaining?: number;
  over: boolean;
  overBy: number;
}

const BYTE_LIMIT_PLATFORMS = new Set(["farcaster", "nostr", "tumblr"]);

/** Matches core crates/core/src/draft_lint.rs:is_cjk (lines 684-708). */
function isCjkCodePoint(u: number): boolean {
  return (
    (u >= 0x1100 && u <= 0x11ff) ||
    (u >= 0x2e80 && u <= 0x2fff) ||
    (u >= 0x3000 && u <= 0x303f) ||
    (u >= 0x3040 && u <= 0x30ff) ||
    (u >= 0x3100 && u <= 0x312f) ||
    (u >= 0x3130 && u <= 0x318f) ||
    (u >= 0x3190 && u <= 0x31ff) ||
    (u >= 0x3200 && u <= 0x33ff) ||
    (u >= 0x3400 && u <= 0x4dbf) ||
    (u >= 0x4e00 && u <= 0x9fff) ||
    (u >= 0xa000 && u <= 0xa4cf) ||
    (u >= 0xa960 && u <= 0xa97f) ||
    (u >= 0xac00 && u <= 0xd7af) ||
    (u >= 0xf900 && u <= 0xfaff) ||
    (u >= 0xfe30 && u <= 0xfe4f) ||
    (u >= 0xff00 && u <= 0xffef) ||
    (u >= 0x20000 && u <= 0x3ffff)
  );
}

/** Matches core crates/core/src/draft_lint.rs:is_emoji (lines 710-730). */
function isEmojiCodePoint(u: number): boolean {
  return (
    u === 0x00a9 ||
    u === 0x00ae ||
    u === 0x203c ||
    u === 0x2049 ||
    u === 0x2122 ||
    u === 0x2139 ||
    (u >= 0x2300 && u <= 0x23ff) ||
    (u >= 0x2600 && u <= 0x27bf) ||
    u === 0x2934 ||
    u === 0x2935 ||
    (u >= 0x2b00 && u <= 0x2bff) ||
    u === 0x3030 ||
    u === 0x303d ||
    u === 0x3297 ||
    u === 0x3299 ||
    (u >= 0x1f000 && u <= 0x1faff) ||
    u === 0xfe0f ||
    u === 0x20e3
  );
}

function splitGraphemes(text: string): string[] {
  const segCtor = (
    Intl as unknown as {
      Segmenter?: new (
        loc: string,
        opts: { granularity: string },
      ) => { segment: (s: string) => Iterable<{ segment: string }> };
    }
  ).Segmenter;
  if (typeof segCtor === "function") {
    const seg = new segCtor("en", { granularity: "grapheme" });
    return Array.from(seg.segment(text), (p) => p.segment);
  }
  return Array.from(text);
}

const URL_PATTERN = /https?:\/\/[^\s<>"')\]}]+/gi;

function clusterWeight(cluster: string): number {
  for (const ch of cluster) {
    const u = ch.codePointAt(0);
    if (u !== undefined && (isCjkCodePoint(u) || isEmojiCodePoint(u))) {
      return 2;
    }
  }
  return 1;
}

/**
 * Compute X weighted character length matching crates/core/src/draft_lint.rs:732-769
 * (valid http/https URL = 23, CJK/emoji grapheme cluster = 2, rest = 1).
 */
export function countXWeighted(text: string): number {
  if (!text) return 0;
  let total = 0;
  let cursor = 0;
  URL_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_PATTERN.exec(text)) !== null) {
    const before = text.slice(cursor, match.index);
    for (const g of splitGraphemes(before)) total += clusterWeight(g);
    total += 23;
    cursor = match.index + match[0].length;
  }
  const rest = text.slice(cursor);
  for (const g of splitGraphemes(rest)) total += clusterWeight(g);
  return total;
}

export function lengthUnitForPlatform(platformId?: string): PlatformLengthUnit {
  const pid = (platformId ?? "").trim().toLowerCase();
  if (pid === "x") return "weighted";
  if (BYTE_LIMIT_PLATFORMS.has(pid)) return "bytes";
  return "graphemes";
}

export function measureUnitCount(text: string, unit: PlatformLengthUnit): number {
  if (unit === "weighted") return countXWeighted(text);
  if (unit === "bytes") return utf8Bytes(text);
  return countGraphemes(text);
}

export function measureForPlatform(text: string, platformId?: string): PlatformMeasurement {
  const pid = platformId?.trim().toLowerCase() || undefined;
  const limit = pid ? PLATFORM_CHAR_LIMITS[pid] : undefined;
  const unit = lengthUnitForPlatform(pid);
  const count = measureUnitCount(text, unit);
  const over = limit !== undefined && count > limit;
  return {
    platform: pid,
    count,
    limit,
    unit,
    remaining: limit !== undefined ? limit - count : undefined,
    over,
    overBy: over && limit !== undefined ? count - limit : 0,
  };
}

export function measureTightestTarget(
  text: string,
  selectedPlatforms: readonly string[] | undefined,
): PlatformMeasurement {
  const target = tightestPlatformTarget(selectedPlatforms);
  if (target.platform) {
    return measureForPlatform(text, target.platform);
  }
  const count = countGraphemes(text);
  return {
    count,
    unit: "graphemes",
    over: false,
    overBy: 0,
  };
}

export function formatUnitLabel(unit: PlatformLengthUnit): string {
  if (unit === "weighted") return "weighted";
  if (unit === "bytes") return "bytes";
  return "chars";
}

/**
 * Split text into numbered-ready thread segments that each fit within the
 * target platform limit, strictly on grapheme cluster boundaries and
 * preferring paragraph, sentence, or whitespace breaks.
 */
export function splitIntoThread(text: string, platformId?: string, overrideLimit?: number): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const pid = platformId?.trim().toLowerCase() || undefined;
  const limit = overrideLimit ?? (pid ? PLATFORM_CHAR_LIMITS[pid] : undefined);
  const unit = lengthUnitForPlatform(pid);
  if (limit === undefined || limit <= 0) return [trimmed];
  if (measureUnitCount(trimmed, unit) <= limit) return [trimmed];

  const clusters = splitGraphemes(trimmed);
  const segments: string[] = [];
  let start = 0;

  while (start < clusters.length) {
    let end = start;
    let lastSpace = -1;
    let lastSentenceEnd = -1;

    while (end < clusters.length) {
      const candidate = clusters.slice(start, end + 1).join("");
      if (measureUnitCount(candidate, unit) > limit) break;
      const g = clusters[end];
      if (/\s/.test(g)) lastSpace = end;
      if ((g === "." || g === "!" || g === "?" || g === "\u3002" || g === "\uFF01" || g === "\uFF1F") && end > start) {
        lastSentenceEnd = end;
      }
      end += 1;
    }

    if (end === start) {
      // Single cluster exceeds limit (e.g. tiny synthetic limit); advance one whole cluster safely.
      end = start + 1;
    } else if (end < clusters.length) {
      const minBreak = start + Math.floor((end - start) * 0.4);
      if (lastSentenceEnd >= minBreak) {
        end = lastSentenceEnd + 1;
      } else if (lastSpace >= minBreak) {
        end = lastSpace + 1;
      }
    }

    const piece = clusters.slice(start, end).join("").trim();
    if (piece) segments.push(piece);
    start = end;
    while (start < clusters.length && /\s/.test(clusters[start])) {
      start += 1;
    }
  }

  return segments;
}
