/**
 * charLimit.ts — Shared platform length counting & thread splitting helper for Studio.
 *
 * Reuses PLATFORM_CHAR_LIMITS / tightestPlatformTarget from draftSession.ts and
 * countGraphemes / utf8Bytes from workflowRunner.ts so the main Draft area and
 * dry-run preflight share one counting/limit source of truth.
 */

import { PLATFORM_CHAR_LIMITS } from "./draftSession";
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

const cachedSegmenter: { segment: (s: string) => Iterable<{ segment: string }> } | null = (() => {
  const segCtor = (
    Intl as unknown as {
      Segmenter?: new (
        loc: string,
        opts: { granularity: string },
      ) => { segment: (s: string) => Iterable<{ segment: string }> };
    }
  ).Segmenter;
  return typeof segCtor === "function" ? new segCtor("en", { granularity: "grapheme" }) : null;
})();

function splitGraphemes(text: string): string[] {
  if (cachedSegmenter) {
    return Array.from(cachedSegmenter.segment(text), (p) => p.segment);
  }
  return Array.from(text);
}

function isUrlTerminator(ch: string): boolean {
  return /\s/.test(ch) || ch === "<" || ch === ">" || ch === '"' || ch === "'" || ch === "`";
}

function countCharInRange(chars: string[], start: number, end: number, target: string): number {
  let count = 0;
  for (let i = start; i < end; i += 1) {
    if (chars[i] === target) count += 1;
  }
  return count;
}

const TRAILING_PUNCT = new Set([
  ".", ",", ";", ":", "!", "?",
  "\u3002", "\uFF0C", "\uFF1B", "\uFF1A", "\uFF01", "\uFF1F", "\u3001",
]);

function trimTrailingPunct(chars: string[], start: number, end: number): number {
  let e = end;
  while (e > start) {
    const c = chars[e - 1];
    let trim = TRAILING_PUNCT.has(c);
    if (!trim && c === ")") trim = countCharInRange(chars, start, e, "(") < countCharInRange(chars, start, e, ")");
    if (!trim && c === "]") trim = countCharInRange(chars, start, e, "[") < countCharInRange(chars, start, e, "]");
    if (!trim && c === "}") trim = countCharInRange(chars, start, e, "{") < countCharInRange(chars, start, e, "}");
    if (!trim) break;
    e -= 1;
  }
  return e;
}

function isValidXUrl(token: string, implicitScheme: boolean): boolean {
  const rest = implicitScheme ? token : (() => {
    const pos = token.indexOf("://");
    return pos === -1 ? "" : token.slice(pos + 3);
  })();
  if (!rest || /[\s\u0000-\u001F\u007F]/.test(rest)) return false;
  const authEnd = rest.search(/[/?#]/);
  const authority = authEnd === -1 ? rest : rest.slice(0, authEnd);
  if (!authority) return false;
  const atIdx = authority.lastIndexOf("@");
  let hostPort = authority;
  if (atIdx !== -1) {
    const userinfo = authority.slice(0, atIdx);
    if (!userinfo || userinfo.includes("@")) return false;
    hostPort = authority.slice(atIdx + 1);
  }
  if (!hostPort) return false;
  let host = hostPort;
  if (hostPort.startsWith("[")) {
    const close = hostPort.indexOf("]");
    if (close === -1) return false;
    const ip = hostPort.slice(1, close);
    const after = hostPort.slice(close + 1);
    if (!ip || !ip.includes(":") || !/^[0-9a-fA-F:.%]+$/.test(ip)) return false;
    if (after) {
      if (!after.startsWith(":")) return false;
      const port = Number(after.slice(1));
      if (!/^\d+$/.test(after.slice(1)) || port < 1 || port > 65535) return false;
    }
    return true;
  }
  const colonIdx = hostPort.indexOf(":");
  if (colonIdx !== -1) {
    const portStr = hostPort.slice(colonIdx + 1);
    if (!/^\d+$/.test(portStr)) return false;
    const port = Number(portStr);
    if (port < 1 || port > 65535) return false;
    host = hostPort.slice(0, colonIdx);
  }
  if (!host.includes(".") || host.startsWith(".") || host.endsWith(".") || host.includes("..")) return false;
  const labels = host.split(".");
  if (labels.some((l) => !l || l.length > 63 || l.startsWith("-") || l.endsWith("-") || !/^[a-zA-Z0-9-]+$/.test(l))) {
    return false;
  }
  const tld = labels[labels.length - 1];
  return tld.length >= 2 && /[a-zA-Z]/.test(tld);
}

function isWwwBoundary(prev: string): boolean {
  return !/[\p{L}\p{N}_./@]/u.test(prev);
}

function findValidLinkSpans(text: string): Array<{ start: number; end: number }> {
  const chars = Array.from(text);
  const n = chars.length;
  const spans: Array<{ start: number; end: number }> = [];
  let i = 0;

  while (i < n) {
    const slice = chars.slice(i, i + 8).join("").toLowerCase();
    const scheme = slice.startsWith("https://") ? "https" : slice.startsWith("http://") ? "http" : null;
    if (scheme) {
      const from = i + scheme.length + 3;
      let end = from;
      while (end < n && !isUrlTerminator(chars[end])) end += 1;
      end = trimTrailingPunct(chars, i, end);
      const token = chars.slice(i, end).join("");
      if (isValidXUrl(token, false)) {
        spans.push({ start: i, end });
      }
      i = Math.max(end, i + 1);
      continue;
    }
    if (
      i + 3 < n &&
      slice.startsWith("www.") &&
      (i === 0 || isWwwBoundary(chars[i - 1]))
    ) {
      let end = i + 4;
      while (end < n && !isUrlTerminator(chars[end])) end += 1;
      end = trimTrailingPunct(chars, i, end);
      const token = chars.slice(i, end).join("");
      if (isValidXUrl(token, true)) {
        spans.push({ start: i, end });
        i = end;
        continue;
      }
    }
    i += 1;
  }
  return spans;
}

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
 * (valid http/https or bare www. URL = 23, CJK/emoji grapheme cluster = 2, rest = 1).
 */
export function countXWeighted(text: string): number {
  if (!text) return 0;
  const chars = Array.from(text);
  const spans = findValidLinkSpans(text);
  let total = 0;
  let cursor = 0;
  for (const span of spans) {
    if (span.start > cursor) {
      const before = chars.slice(cursor, span.start).join("");
      for (const g of splitGraphemes(before)) total += clusterWeight(g);
    }
    total += 23;
    cursor = span.end;
  }
  if (cursor < chars.length) {
    const rest = chars.slice(cursor).join("");
    for (const g of splitGraphemes(rest)) total += clusterWeight(g);
  }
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
  const ids = (selectedPlatforms ?? []).map((p) => p.trim().toLowerCase()).filter(Boolean);
  let best: PlatformMeasurement | null = null;
  for (const pid of ids) {
    const m = measureForPlatform(text, pid);
    if (m.limit === undefined || m.remaining === undefined) continue;
    if (!best || m.remaining < (best.remaining ?? Infinity)) {
      best = m;
    }
  }
  if (best) return best;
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
