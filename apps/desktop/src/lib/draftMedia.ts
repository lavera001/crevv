/**
 * draftMedia.ts — Shared pure helpers for draft content forms, artifacts,
 * graph ordering/cycles, node placement, and session-only focus targeting.
 */

import type { CanvasNode, CanvasWire } from "../bridge-contract.draft";

export type DraftForm = "text" | "image" | "video" | "audio" | "music";
export type MediaForm = Exclude<DraftForm, "text">;
export type HomeFormChoice = DraftForm | "auto";

export const ALL_DRAFT_FORMS: readonly DraftForm[] = ["text", "image", "video", "audio", "music"];
export const MEDIA_FORMS: readonly MediaForm[] = ["image", "video", "audio", "music"];

export interface DraftArtifactWire {
  artifact_id: string;
  form: DraftForm;
  mime: string;
  file_ref: string;
  bytes: number;
  width?: number;
  height?: number;
  duration_ms?: number;
  provider: string;
  model: string;
  created_at: string;
}

export interface UpstreamRefWire {
  source_type: "text" | "artifact";
  source_node_id?: string;
  text?: string;
  artifact_id?: string;
  form?: DraftForm;
  mime?: string;
}

export interface MediaProviderConfigEntry {
  provider_id: string;
  form: MediaForm;
  name?: string;
  configured: boolean;
  key_mask: string;
  base_url: string;
  model: string;
  allow_private?: boolean;
  price_per_call_usd?: number;
}

export function isMediaForm(form: string | undefined | null): form is MediaForm {
  return form === "image" || form === "video" || form === "audio" || form === "music";
}

export function normalizeDraftForm(form: string | undefined | null): DraftForm {
  return isMediaForm(form) ? form : "text";
}

export function defaultFormForNodeKind(kind: string): DraftForm {
  switch (kind) {
    case "picture":
      return "image";
    case "video":
      return "video";
    case "audio":
      return "audio";
    case "music":
      return "music";
    default:
      return "text";
  }
}

export function nodeKindForForm(form: DraftForm | undefined | null): "write" | "picture" | "video" | "audio" | "music" {
  switch (form) {
    case "image":
      return "picture";
    case "video":
      return "video";
    case "audio":
      return "audio";
    case "music":
      return "music";
    default:
      return "write";
  }
}

export function canSwitchNodeForm(kind: string): boolean {
  return kind !== "memory" && kind !== "compliance";
}

export function effectiveNodeForm(node: { kind: string; targetForm?: DraftForm }): DraftForm {
  if (node.targetForm && ALL_DRAFT_FORMS.includes(node.targetForm)) {
    return node.targetForm;
  }
  return defaultFormForNodeKind(node.kind);
}

export function effectiveStepForm(step: { form?: DraftForm }): DraftForm {
  return normalizeDraftForm(step.form);
}

export function formLabel(form: DraftForm | "check"): string {
  switch (form) {
    case "image":
      return "Image";
    case "video":
      return "Video";
    case "audio":
      return "Audio";
    case "music":
      return "Music";
    case "check":
      return "Check";
    default:
      return "Text";
  }
}

export function formLabelEn(form: DraftForm | "auto" | "check"): string {
  switch (form) {
    case "image":
      return "Image";
    case "video":
      return "Video";
    case "audio":
      return "Audio";
    case "music":
      return "Music";
    case "auto":
      return "Auto";
    case "check":
      return "Check";
    default:
      return "Text";
  }
}

export function unconfiguredMediaMessage(form: MediaForm): string {
  return `Configure a ${formLabel(form)} provider in Settings`;
}

/** Validate an artifact id and resolve the restricted custom protocol URL. */
export function resolveArtifactUrl(artifact: Pick<DraftArtifactWire, "artifact_id" | "file_ref"> | undefined | null): string {
  if (!artifact) return "";
  const id = (artifact.artifact_id ?? "").trim();
  if (!id || id.includes("/") || id.includes("\\") || id.includes("..") || id.includes("\0") || id.includes(":")) {
    return "";
  }
  return `crevv-artifact://localhost/${encodeURIComponent(id)}`;
}

/** Format byte count cleanly for UI badges. */
export function formatBytes(bytes: number | undefined): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// ---------------------------------------------------------------------------
// Shared node dimensions and non-overlapping placement (Home + Canvas).
// ---------------------------------------------------------------------------

export function sharedNodeWidth(node: Pick<CanvasNode, "kind" | "w">): number {
  return node.w || (node.kind === "write" || node.kind === "video" ? 280 : 260);
}

export function defaultWidthForKind(kind: CanvasNode["kind"]): number {
  return kind === "write" || kind === "video" ? 280 : 260;
}

export function defaultHeightForKind(kind: CanvasNode["kind"]): number {
  if (kind === "picture") return 236;
  if (kind === "video") return 232;
  return 176;
}

export function sharedNodeHeight(
  node: Pick<CanvasNode, "id" | "kind">,
  measured?: Record<string, number>,
): number {
  const m = measured?.[node.id];
  if (m && Number.isFinite(m) && m > 0) return m;
  return defaultHeightForKind(node.kind);
}

function rectsOverlap(
  ax: number,
  ay: number,
  aw: number,
  ah: number,
  bx: number,
  by: number,
  bw: number,
  bh: number,
  gap: number,
): boolean {
  return ax < bx + bw + gap && ax + aw + gap > bx && ay < by + bh + gap && ay + ah + gap > by;
}

/**
 * Find a non-overlapping position starting at (startX, startY), scanning right
 * then down with spacing. Never covers existing node fallback rectangles.
 */
export function findNonOverlappingPosition(
  existingNodes: ReadonlyArray<Pick<CanvasNode, "id" | "kind" | "x" | "y" | "w">>,
  width: number,
  height: number,
  startX = 120,
  startY = 120,
  gap = 24,
  stepX = 40,
  stepY = 40,
  maxCols = 24,
  maxRows = 24,
): { x: number; y: number } {
  const rects = existingNodes.map((n) => ({
    x: n.x,
    y: n.y,
    w: sharedNodeWidth(n),
    h: defaultHeightForKind(n.kind),
  }));
  for (let row = 0; row < maxRows; row += 1) {
    for (let col = 0; col < maxCols; col += 1) {
      const cx = startX + col * stepX;
      const cy = startY + row * stepY;
      const collides = rects.some((r) => rectsOverlap(cx, cy, width, height, r.x, r.y, r.w, r.h, gap));
      if (!collides) return { x: cx, y: cy };
    }
  }
  const maxRight = rects.reduce((acc, r) => Math.max(acc, r.x + r.w), startX);
  return { x: maxRight + gap, y: startY };
}

let nodeIdSeq = 0;
/** Opaque unique node id generator guaranteed not to collide with `existingIds`. */
export function makeUniqueNodeId(existingIds: ReadonlySet<string>): string {
  const cryptoObj = typeof globalThis !== "undefined" ? (globalThis as { crypto?: Crypto }).crypto : undefined;
  for (let attempt = 0; attempt < 32; attempt += 1) {
    nodeIdSeq += 1;
    const rand =
      cryptoObj && typeof cryptoObj.randomUUID === "function"
        ? cryptoObj.randomUUID().slice(0, 8)
        : Math.random().toString(36).slice(2, 10);
    const candidate = `cn-${Date.now().toString(36)}-${nodeIdSeq.toString(36)}-${rand}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `cn-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
}

// ---------------------------------------------------------------------------
// Cycle detection & topological sort for Canvas wires and Workflow steps.
// ---------------------------------------------------------------------------

/** Returns true if adding edge `from -> to` introduces a cycle (or self-loop). */
export function wouldCreateCycle(
  wires: ReadonlyArray<Pick<CanvasWire, "from" | "to">>,
  from: string,
  to: string,
): boolean {
  if (!from || !to) return false;
  if (from === to) return true;
  // Adding from->to creates a cycle iff `from` is already reachable from `to`.
  const adj = new Map<string, string[]>();
  for (const w of wires) {
    const list = adj.get(w.from) ?? [];
    list.push(w.to);
    adj.set(w.from, list);
  }
  const visited = new Set<string>();
  const stack = [to];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur === from) return true;
    if (visited.has(cur)) continue;
    visited.add(cur);
    for (const nxt of adj.get(cur) ?? []) {
      if (!visited.has(nxt)) stack.push(nxt);
    }
  }
  return false;
}

/** Detect nodes participating in any cycle. Returns empty array if DAG. */
export function findCycleNodes(
  nodeIds: ReadonlyArray<string>,
  edges: ReadonlyArray<{ from: string; to: string }>,
): string[] {
  const idSet = new Set(nodeIds);
  const indeg = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const id of nodeIds) {
    indeg.set(id, 0);
    adj.set(id, []);
  }
  for (const e of edges) {
    if (!idSet.has(e.from) || !idSet.has(e.to)) continue;
    adj.get(e.from)!.push(e.to);
    indeg.set(e.to, (indeg.get(e.to) ?? 0) + 1);
  }
  const queue = nodeIds.filter((id) => (indeg.get(id) ?? 0) === 0);
  const visited = new Set<string>();
  while (queue.length > 0) {
    const cur = queue.shift()!;
    visited.add(cur);
    for (const nxt of adj.get(cur) ?? []) {
      const nextDeg = (indeg.get(nxt) ?? 0) - 1;
      indeg.set(nxt, nextDeg);
      if (nextDeg === 0) queue.push(nxt);
    }
  }
  return nodeIds.filter((id) => !visited.has(id));
}

/**
 * Deterministic topological ordering of workflow steps using `upstreamStepIds`.
 * Preserves declaration order among independent nodes in the same layer.
 */
export function topoSortSteps<T extends { id: string; upstreamStepIds?: string[] }>(
  steps: ReadonlyArray<T>,
): { ok: true; ordered: T[] } | { ok: false; cycleStepIds: string[] } {
  const byId = new Map<string, T>();
  const orderIdx = new Map<string, number>();
  steps.forEach((s, i) => {
    byId.set(s.id, s);
    orderIdx.set(s.id, i);
  });
  const indeg = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const s of steps) {
    indeg.set(s.id, 0);
    adj.set(s.id, []);
  }
  for (const s of steps) {
    const ups = new Set((s.upstreamStepIds ?? []).filter((id) => id !== s.id && byId.has(id)));
    if ((s.upstreamStepIds ?? []).includes(s.id)) {
      return { ok: false, cycleStepIds: [s.id] };
    }
    for (const up of ups) {
      adj.get(up)!.push(s.id);
      indeg.set(s.id, (indeg.get(s.id) ?? 0) + 1);
    }
  }
  const ready = steps.filter((s) => (indeg.get(s.id) ?? 0) === 0).map((s) => s.id);
  const ordered: T[] = [];
  while (ready.length > 0) {
    ready.sort((a, b) => (orderIdx.get(a) ?? 0) - (orderIdx.get(b) ?? 0));
    const curId = ready.shift()!;
    ordered.push(byId.get(curId)!);
    for (const nxt of adj.get(curId) ?? []) {
      const nextDeg = (indeg.get(nxt) ?? 0) - 1;
      indeg.set(nxt, nextDeg);
      if (nextDeg === 0) ready.push(nxt);
    }
  }
  if (ordered.length !== steps.length) {
    const done = new Set(ordered.map((s) => s.id));
    return { ok: false, cycleStepIds: steps.filter((s) => !done.has(s.id)).map((s) => s.id) };
  }
  return { ok: true, ordered };
}

// ---------------------------------------------------------------------------
// Home `auto` form deterministic local resolver (zero model call).
// ---------------------------------------------------------------------------

export function resolveAutoForm(input: string, referencedForms: ReadonlyArray<DraftForm> = []): DraftForm {
  const lower = (input ?? "").toLowerCase();
  const hits = new Set<MediaForm>();

  if (/(\bimage\b|\bphoto\b|\bposter\b|\bcover\b|\billustration\b|\bthumbnail\b|\bpicture\b|图片|海报|封面|插画|缩略图|生图|画一张)/.test(lower)) {
    hits.add("image");
  }
  if (/(\bvideo\b|\bclip\b|\bstoryboard\b|\breel\b|\bmovie\b|\bfilm\b|视频|短片|分镜|动画)/.test(lower)) {
    hits.add("video");
  }
  if (/(\bmusic\b|\bsong\b|\bscore\b|\bbgm\b|\bmelody\b|\bsoundtrack\b|\bcompose\b|音乐|配乐|歌曲|作曲|旋律)/.test(lower)) {
    hits.add("music");
  }
  if (/(\bvoiceover\b|\bnarration\b|\bpodcast\b|\btts\b|\bspeech\b|\baudio\b|语音|旁白|配音|朗读|播客)/.test(lower)) {
    hits.add("audio");
  }

  // If explicit text request matches no media keyword, check single referenced media form.
  if (hits.size === 1) {
    return [...hits][0];
  }
  if (hits.size > 1) {
    // Ambiguous multi-form prompt falls back to text per spec.
    return "text";
  }
  const refMedia = new Set(referencedForms.filter(isMediaForm));
  if (refMedia.size === 1 && /\b(refine|redo|edit|remix)\b|重做|改一下|优化/.test(lower)) {
    return [...refMedia][0];
  }
  return "text";
}

// ---------------------------------------------------------------------------
// Session-only pending focus node (shared by Home Send to Canvas & Source Canvas).
// Never persisted; never enters undo stack.
// ---------------------------------------------------------------------------

let pendingFocus: { boardId: string; nodeId: string } | null = null;

export function setPendingFocusNode(boardId: string, nodeId: string): void {
  if (!boardId || !nodeId) {
    pendingFocus = null;
    return;
  }
  pendingFocus = { boardId, nodeId };
}

export function peekPendingFocusNode(): { boardId: string; nodeId: string } | null {
  return pendingFocus;
}

export function consumePendingFocusNode(boardId: string): string | null {
  if (!pendingFocus || pendingFocus.boardId !== boardId) return null;
  const nodeId = pendingFocus.nodeId;
  pendingFocus = null;
  return nodeId;
}

export function clearPendingFocusNodeForTests(): void {
  pendingFocus = null;
}
