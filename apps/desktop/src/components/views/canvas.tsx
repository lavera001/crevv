/**
 * canvas.tsx — Spatial board view.
 *
 * Manages the interactive canvas stage (dot grid, top HUD, tool rail, minimap,
 * bottom hint), world layer (frames, SVG bezier wires with selection/hit layer,
 * nodes, ports, floating toolbar, attached node composer), context menu, empty
 * board starter overlay, drag-and-drop import, keyboard shortcuts, and the
 * right-hand Inspector panel.
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type CSSProperties,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import {
  useWorkbenchDataOptional,
  useWorkbenchDispatchOptional,
  useWorkbenchUiOptional,
} from "../state/WorkbenchProvider";
import { createInitialWorkbenchData } from "../state/initial";
import {
  type CanvasBoard,
  type CanvasFrame,
  type CanvasNode,
  type CanvasNodeKind,
  type CanvasWire,
  type LibraryAsset,
} from "../../bridge-contract.draft";
import { engineList } from "../../bridge";
import {
  createDraftSession,
  type DraftPhase,
  type DraftSessionController,
} from "../../lib/draftSession";
import {
  buildGenerationContext,
  stripCharCountAnnotations,
  thinkingStatusLabel,
} from "../../lib/generationContext";
import { engineDisplayName, engineKindLabel, selectActiveEngine, useAvailableEngines } from "../../lib/engines";
import {
  defaultTitleFromText,
  isDraftConflictError,
  overwriteSyncedDraft,
  readSyncedDraft,
  saveSyncedDraft,
  setDraftGenerating,
  useDraftDeletion,
  useDraftSyncReset,
  useSyncedDraft,
} from "../../lib/draftSync";
import type { CanvasBoardWithFrame, CanvasNodeWithDraft } from "../state/types";
import { PLUGIN_DEFINITIONS } from "../../lib/plugins";
import { runCanvasPlugin, type CanvasPluginOutcome } from "../../lib/pluginCanvas";
import { evaluateVideoGenState, type EngineView, type VideoGenAspect } from "../../lib/videoGen";
import {
  ALL_DRAFT_FORMS,
  canSwitchNodeForm,
  consumePendingFocusNode,
  effectiveNodeForm,
  formLabel,
  isMediaForm,
  resolveArtifactUrl,
  sharedNodeHeight,
  sharedNodeWidth,
  unconfiguredMediaMessage,
  type DraftArtifactWire,
  type DraftForm,
  type UpstreamRefWire,
} from "../../lib/draftMedia";
import { PageStates } from "../ui/PageStates";
import { SecretUnlockModal } from "../ui/SecretUnlockModal";
import { DarkSelect } from "../ui/DarkSelect";
import { RailGrip, UiIcon, type UiIconName } from "../icons";
import { navigateTo } from "../navigate";
import { Block, PageFrame, stateFlags, type ViewState } from "./shared";

const ERROR = "Failed to load canvas: retry or restart the core";

// CV-146: Session-scoped dismissed Studio draftIds keyed by boardId so deleting
// an auto-synced node does not resurrect it across view switches.
const dismissedStudioDrafts = new Map<string, Set<string>>();

function isStudioDraftDismissed(boardId: string, draftId: string): boolean {
  if (!boardId || !draftId) return false;
  return dismissedStudioDrafts.get(boardId)?.has(draftId) ?? false;
}

function dismissStudioDraft(boardId: string, draftId: string): void {
  if (!boardId || !draftId) return;
  let set = dismissedStudioDrafts.get(boardId);
  if (!set) {
    set = new Set<string>();
    dismissedStudioDrafts.set(boardId, set);
  }
  set.add(draftId);
}

function undismissStudioDraft(boardId: string, draftId: string): void {
  if (!boardId || !draftId) return;
  dismissedStudioDrafts.get(boardId)?.delete(draftId);
}

export function clearDismissedStudioDrafts(): void {
  dismissedStudioDrafts.clear();
}

export function resetDismissedStudioDraftsForTests(): void {
  dismissedStudioDrafts.clear();
}

let idSeq = 0;
function uid(prefix: string): string {
  idSeq += 1;
  return `${prefix}-${Date.now()}-${idSeq}-${Math.random().toString(36).slice(2, 6)}`;
}

// ── Gesture math helpers ──

export function gestureZoom(oldZ: number, deltaY: number): number {
  const factor = Math.exp(-deltaY * 0.0085);
  return Math.max(0.15, Math.min(2.5, Number((oldZ * factor).toFixed(3))));
}

export function gestureZoomPan(
  mx: number,
  my: number,
  panX: number,
  panY: number,
  newZ: number,
  oldZ: number,
): { panX: number; panY: number } {
  return {
    panX: mx - (mx - panX) * (newZ / oldZ),
    panY: my - (my - panY) * (newZ / oldZ),
  };
}

export function hudZoom(zoom: number, delta: number): number {
  const z = Number((zoom + delta).toFixed(2));
  return delta >= 0 ? Math.min(2.5, z) : Math.max(0.15, z);
}

export function fitViewport(
  nodes: Array<{ x: number; y: number; w?: number; kind?: string }>,
  stageWidth: number,
  stageHeight: number,
  nodeDims: (n: { x: number; y: number; w?: number; kind?: string }) => { w: number; h: number },
): { zoom: number; panX: number; panY: number } {
  if (!nodes.length) return { zoom: 1, panX: 40, panY: 40 };
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  nodes.forEach((n) => {
    const { w, h } = nodeDims(n);
    minX = Math.min(minX, n.x); minY = Math.min(minY, n.y);
    maxX = Math.max(maxX, n.x + w); maxY = Math.max(maxY, n.y + h);
  });
  const cw = stageWidth - 110, ch = stageHeight - 130;
  const spanX = maxX - minX, spanY = maxY - minY;
  const raw = Math.min(cw / Math.max(300, spanX), ch / Math.max(220, spanY));
  const zoom = Number(Math.max(0.3, Math.min(1.25, raw)).toFixed(2));
  return {
    zoom,
    panX: Math.round((stageWidth - spanX * zoom) / 2 - minX * zoom),
    panY: Math.round((stageHeight - spanY * zoom) / 2 - minY * zoom + 16),
  };
}

export function frameContainsOrigin(
  n: { x: number; y: number },
  fr: { x: number; y: number; w: number; h: number },
): boolean {
  return n.x >= fr.x && n.x <= fr.x + fr.w && n.y >= fr.y && n.y <= fr.y + fr.h;
}

export function newNodeAt(
  screenX: number,
  screenY: number,
  rectLeft: number,
  rectTop: number,
  panX: number,
  panY: number,
  zoom: number,
  snap: boolean,
): { rawX: number; rawY: number; x: number; y: number } {
  const rawX = (screenX - rectLeft - panX) / zoom - 130;
  const rawY = (screenY - rectTop - panY) / zoom - 70;
  const round = (v: number) => (snap ? Math.round(v / 20) * 20 : Math.round(v));
  return { rawX, rawY, x: round(rawX), y: round(rawY) };
}

export function resizedFrameSize(
  w0: number,
  h0: number,
  dx: number,
  dy: number,
  zoom: number,
): { w: number; h: number } {
  return {
    w: Math.max(280, Math.round(w0 + dx / zoom)),
    h: Math.max(180, Math.round(h0 + dy / zoom)),
  };
}

type CanvasDragOp =
  | { type: "pan"; startX: number; startY: number; origPanX: number; origPanY: number }
  | { type: "nodes"; startX: number; startY: number; starts: Record<string, { x: number; y: number }>; ids: string[]; moved: boolean }
  | { type: "marquee"; startX: number; startY: number; left: number; top: number; moved: boolean }
  | { type: "wire"; fromId: string }
  | { type: "frame"; frameId: string; startX: number; startY: number; starts: Record<string, { x: number; y: number }>; insideIds: string[] }
  | { type: "frame-resize"; frameId: string; startX: number; startY: number; origW: number; origH: number };

interface CanvasContextMenuState {
  x: number;
  y: number;
  nodeId: string;
  worldX: number;
  worldY: number;
}

function nodeHeight(node: CanvasNode, measured: Record<string, number>): number {
  return sharedNodeHeight(node, measured);
}
function nodeWidth(node: CanvasNode): number {
  return sharedNodeWidth(node);
}

function typeLabel(kind: string): string {
  const labels: Record<string, string> = {
    write: "Draft",
    picture: "Image",
    video: "Video",
    audio: "Audio",
    music: "Music",
    memory: "Memory Bible",
    compliance: "Compliance Gate",
  };
  return labels[kind] ?? kind;
}

const DEFAULT_NODE_TITLES: Record<CanvasNodeKind, string> = {
  memory: "Memory / Character Bible",
  write: "Draft v1",
  picture: "Image frame",
  video: "Video Storyboard",
  audio: "Audio Voiceover",
  music: "Music Underscore",
  compliance: "Compliance & Drift Gate",
};

const DEFAULT_NODE_BODIES: Record<CanvasNodeKind, string> = {
  memory: "Locked persona tone, wardrobe, and platform guardrails.",
  write: "Draft hook, storyline beats, and concrete sensory details.",
  picture: "4:5 visual framing, lighting reference, and subject consistency.",
  video: "3-shot storyboard with outfit & face lock across cuts.",
  audio: "Warm host narration normalized to -16 LUFS.",
  music: "88 BPM ambient underscore with -12 dB vocal ducking.",
  compliance: "Scans wired nodes for flagged claims & Persona drift.",
};

function buildDefaultNode(kind: CanvasNodeKind, id: string, x: number, y: number): CanvasNodeWithDraft {
  const node: CanvasNodeWithDraft = {
    id,
    kind,
    title: DEFAULT_NODE_TITLES[kind] ?? typeLabel(kind),
    x,
    y,
    w: kind === "write" || kind === "video" ? 280 : 260,
    locked: kind === "memory",
    version: kind === "memory" ? "Bible" : "v1",
    body: DEFAULT_NODE_BODIES[kind] ?? "",
    locks: kind === "memory" ? ["Character Bible"] : [],
  };
  if (kind === "video") {
    node.shots = [
      { id: "s1", time: "0:00", label: "Hook", stable: true },
      { id: "s2", time: "0:08", label: "Scene", stable: true },
      { id: "s3", time: "0:18", label: "Close", stable: false },
    ];
  }
  return node;
}

function cloneNodeWithoutDraft(
  src: CanvasNodeWithDraft,
  id: string,
  dx: number,
  dy: number,
  overrides?: Partial<CanvasNodeWithDraft>,
): CanvasNodeWithDraft {
  const { draftId: _dropDraft, ...rest } = src;
  return {
    ...rest,
    id,
    x: src.x + dx,
    y: src.y + dy,
    locked: false,
    version: "v1",
    locks: [...(src.locks ?? [])],
    ...(src.shots ? { shots: src.shots.map((sh) => ({ ...sh })) } : {}),
    ...overrides,
  };
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!target || !(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  const attr = target.getAttribute("contenteditable");
  if (attr !== null && attr !== "false") return true;
  const ce = target.closest?.("[contenteditable]") as HTMLElement | null;
  if (ce) {
    const ceAttr = ce.getAttribute("contenteditable");
    if (ce.isContentEditable || (ceAttr !== null && ceAttr !== "false")) return true;
  }
  return false;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function readAndResizeImageFile(
  file: File,
  onDone: (dataUrl: string, w: number, h: number) => void,
): void {
  if (typeof FileReader === "undefined") return;
  const reader = new FileReader();
  reader.onload = () => {
    const dataUrl = String(reader.result || "");
    if (!dataUrl) return;
    if (!file.type.startsWith("image/") || file.size <= 240000 || typeof Image === "undefined") {
      onDone(dataUrl, 960, 720);
      return;
    }
    const img = new Image();
    img.onload = () => {
      const w0 = img.width || 960;
      const h0 = img.height || 720;
      const scale = Math.min(1, 960 / Math.max(w0, h0));
      const w = Math.max(1, Math.round(w0 * scale));
      const h = Math.max(1, Math.round(h0 * scale));
      try {
        const cvs = document.createElement("canvas");
        cvs.width = w;
        cvs.height = h;
        const ctx = cvs.getContext("2d");
        if (!ctx) {
          onDone(dataUrl, w0, h0);
          return;
        }
        ctx.drawImage(img, 0, 0, w, h);
        onDone(cvs.toDataURL("image/jpeg", 0.84), w, h);
      } catch {
        onDone(dataUrl, w0, h0);
      }
    };
    img.onerror = () => onDone(dataUrl, 960, 720);
    img.src = dataUrl;
  };
  reader.readAsDataURL(file);
}

function resolvePicturePreview(node: CanvasNodeWithDraft, library: LibraryAsset[]): string {
  if (node.localPreviewUrl) return node.localPreviewUrl;
  if (!node.assetId) return "";
  const asset = library.find((a) => a.id === node.assetId);
  const src = asset?.imageSrc ?? "";
  if (!src || src.startsWith("assets/stock/")) return "";
  return src;
}

function wirePillLabel(from?: CanvasNode, to?: CanvasNode): string {
  if (from?.kind === "memory") return "Bible Lock";
  if (from?.kind === "music" || from?.kind === "audio") return "Audio Sync";
  if (to?.kind === "compliance") return "Gate Check";
  return "Context";
}

const KIND_BADGE: Record<string, string> = {
  memory: "badge-active",
  picture: "badge-sky",
  video: "badge-amber",
};

const ADD_TOOLS: Array<{ kind: CanvasNodeKind; icon: UiIconName }> = [
  { kind: "memory", icon: "lock" },
  { kind: "write", icon: "edit" },
  { kind: "picture", icon: "image" },
  { kind: "video", icon: "film" },
  { kind: "music", icon: "music" },
  { kind: "compliance", icon: "shield" },
];

const STARTER_ITEMS: Array<{ label: string; kind: CanvasNodeKind }> = [
  { label: "Copy & Scripts", kind: "write" },
  { label: "Image Frames", kind: "picture" },
  { label: "Video Shots", kind: "video" },
  { label: "Audio & Music", kind: "music" },
];

const FRAME_TINTS = ["sky", "mint", "amber"] as const;

function upstreamContext(board: CanvasBoard, targetIds: string[]): CanvasNodeWithDraft[] {
  const visited = new Set(targetIds);
  const queue = [...targetIds];
  while (queue.length) {
    const cur = queue.shift();
    (board.wires ?? []).filter((w) => w.to === cur).forEach((w) => {
      if (!visited.has(w.from)) {
        visited.add(w.from);
        queue.push(w.from);
      }
    });
  }
  return ((board.nodes ?? []) as CanvasNodeWithDraft[]).filter((n) => visited.has(n.id));
}

function px(n: number): string {
  return `${Math.round(n * 10) / 10}px`;
}

const KIND_META: Record<string, { act: string; presets: string[]; ratios: string[] }> = {
  write: { act: "Check Drift", presets: ["Style & Tone", "Tighten Arc", "Safe hook"], ratios: ["Article", "Novel", "Script"] },
  picture: { act: "Relight / Reframe", presets: ["Warm Lighting", "4:5 Safe Crop", "Subject Lock"], ratios: ["1:1", "4:5", "16:9", "9:16"] },
  video: { act: "Split 3 Shots", presets: ["Outfit Lock", "Face Lock", "Smooth Cut"], ratios: ["9:16 Reel", "16:9 Wide", "1:1"] },
  audio: { act: "Match Pacing", presets: ["Warm Host", "Clean Room", "-16 LUFS"], ratios: ["-16 LUFS", "-14 LUFS"] },
  music: { act: "Duck -12 dB", presets: ["Lo-Fi Warmth", "88 BPM Sync", "Stem Balance"], ratios: ["88 BPM", "104 BPM", "120 BPM"] },
  memory: { act: "Sync Rules", presets: ["Tone Lock", "Wardrobe Lock", "Anti-Hype"], ratios: ["Global", "Project"] },
  compliance: { act: "Run Gate", presets: ["RedNote", "WeChat / Channels", "Global"], ratios: ["RedNote", "Global"] },
};
const FALLBACK_META = { act: "Refine", presets: ["Style", "Structure", "Safety"], ratios: ["Auto"] };

function NodeAudioPlayer({ node, artifact }: { node: CanvasNodeWithDraft; artifact?: DraftArtifactWire }) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const src = resolveArtifactUrl(artifact);
  return (
    <>
      <div className="od-row node-audio-row">
        <button
          type="button"
          className="pill-btn pill-dark pill-sm node-audio-play"
          aria-label="Play"
          data-testid={`node-audio-play-${node.id}`}
          onClick={(e) => {
            e.stopPropagation();
            const el = audioRef.current;
            if (!el || !src) return;
            if (el.paused) {
              void el.play().catch(() => {});
            } else {
              el.pause();
            }
          }}
        >
          <UiIcon name="play" size={11} />
        </button>
        <div className="node-waveform">
          {[28, 48, 72, 42, 86, 64, 52, 90, 62, 48, 76, 40].map((v, i) => (
            <span key={i} className="node-wave-bar" style={{ height: `${v}%` }}></span>
          ))}
        </div>
        <span className="node-wave-label">{artifact?.form === "music" ? "Music" : artifact?.form === "audio" ? "Voice" : "-16 LUFS"}</span>
      </div>
      {src ? (
        <audio ref={audioRef} src={src} preload="metadata" data-testid={`canvas-node-audio-${node.id}`} />
      ) : null}
      {node.body ? <div className="od-clamp-2 node-body-note">{node.body}</div> : null}
    </>
  );
}

function NodeBody({ node, previewSrc }: { node: CanvasNodeWithDraft; previewSrc?: string }) {
  const primaryArtifact = node.artifacts?.[0];
  const artifactUrl = resolveArtifactUrl(primaryArtifact);
  const artifactForm = primaryArtifact?.form;

  // Adaptive display: actual artifact wins over initial node kind.
  if (primaryArtifact && artifactForm === "image") {
    return (
      <>
        {artifactUrl ? (
          <img className="canvas-node-preview" src={artifactUrl} alt={node.title} data-testid={`canvas-node-preview-${node.id}`} />
        ) : (
          <span className="badge-pill badge-neutral">Artifact file missing</span>
        )}
        {node.body ? <div className="od-clamp-2 node-body-note">{node.body}</div> : null}
      </>
    );
  }
  if (primaryArtifact && artifactForm === "video") {
    return (
      <>
        {artifactUrl ? (
          <video className="canvas-node-preview" src={artifactUrl} controls preload="metadata" data-testid={`canvas-node-video-${node.id}`} />
        ) : (
          <span className="badge-pill badge-neutral">Artifact file missing</span>
        )}
        {node.body ? <div className="od-clamp-2 node-body-note">{node.body}</div> : null}
      </>
    );
  }
  if (primaryArtifact && (artifactForm === "audio" || artifactForm === "music")) {
    return <NodeAudioPlayer node={node} artifact={primaryArtifact} />;
  }

  if (node.kind === "picture") {
    return (
      <>
        {previewSrc ? (
          <img className="canvas-node-preview" src={previewSrc} alt={node.title} data-testid={`canvas-node-preview-${node.id}`} />
        ) : (
          <span className="sr-only" role="img" aria-label={`${node.title} (stock image placeholder)`}></span>
        )}
        <div className="od-clamp-2 node-body-note">{node.body}</div>
      </>
    );
  }
  if (node.kind === "video") {
    return (
      <>
        <div className="storyboard-strip">
          {(node.shots ?? []).map((sh) => (
            <button type="button" key={sh.id} className={`shot-thumb${sh.stable ? "" : " unstable"}`}>
              <div className="shot-thumb-time">{sh.time}</div>
              <div className="od-truncate shot-thumb-label">{sh.label}</div>
              <div className={`shot-thumb-state ${sh.stable ? "stable" : "unstable"}`}>{sh.stable ? "Stable" : "Re-roll"}</div>
            </button>
          ))}
        </div>
        <div className="od-clamp-2 node-body-note">{node.body}</div>
      </>
    );
  }
  if (node.kind === "audio" || node.kind === "music") {
    return <NodeAudioPlayer node={node} artifact={primaryArtifact} />;
  }
  if (node.kind === "compliance") {
    return (
      <>
        <div className="od-row node-gate-row">
          <span>Claim check</span>
          <button type="button" className="pill-btn pill-dark pill-sm node-gate-btn">Scan Now</button>
        </div>
        <div className="od-clamp-3 node-body-note">{node.body}</div>
      </>
    );
  }
  return <div className="node-body-text" title="Double-click to edit inline">{node.body}</div>;
}

function SkeletonCanvas() {
  return (
    <div className="canvas-shell">
      <div data-testid="canvas-skeleton" className="canvas-stage">
        <div className="canvas-hud-top">
          <div className="canvas-hud-pill"><Block w={160} h={24} /></div>
          <div className="canvas-hud-pill"><Block w={200} h={24} /></div>
        </div>
        <div className="sk-node-1"><Block w={220} h={92} /></div>
        <div className="sk-node-2"><Block w={220} h={92} /></div>
      </div>
    </div>
  );
}

export function CanvasView({ state = "populated" }: { state?: ViewState }) {
  const sharedData = useWorkbenchDataOptional();
  const sharedUi = useWorkbenchUiOptional();
  const dispatch = useWorkbenchDispatchOptional();
  const hasProvider = !!sharedData && !!dispatch;
  const emptyFallback = createInitialWorkbenchData();
  const canvas = sharedData?.canvas ?? emptyFallback.canvas;
  const activeWorkspaceId = sharedData?.activeWorkspaceId ?? emptyFallback.activeWorkspaceId;
  const activeProjectId = sharedData?.activeProjectId ?? emptyFallback.activeProjectId;
  const projects = sharedData?.projects ?? emptyFallback.projects;
  const library = sharedData?.library ?? emptyFallback.library;

  const wsBoards = canvas.boards.filter((b) => !b.workspaceId || b.workspaceId === activeWorkspaceId);
  const visibleBoards: CanvasBoardWithFrame[] = wsBoards.length ? wsBoards : canvas.boards;

  const emptyBoard: CanvasBoardWithFrame = {
    id: "",
    workspaceId: activeWorkspaceId,
    name: "Untitled board",
    panX: 36,
    panY: 36,
    zoom: 1,
    tool: "select",
    snapToGrid: true,
    nodes: [],
    wires: [],
    frames: [],
    selectedNodeIds: [],
  };

  const [localBoardId, setLocalBoardId] = useState(canvas.activeBoardId);
  const hasBoard = visibleBoards.length > 0;
  const storeBoard: CanvasBoardWithFrame =
    visibleBoards.find((b) => b.id === (hasProvider ? canvas.activeBoardId : localBoardId)) ?? visibleBoards[0] ?? emptyBoard;
  const [localBoard, setLocalBoard] = useState<CanvasBoardWithFrame>(storeBoard);
  const board = hasProvider ? storeBoard : localBoard;
  const boardId = board.id;

  const [localSelectedIds, setLocalSelectedIds] = useState<string[]>(storeBoard.selectedNodeIds ?? []);
  const [localSelectedFrameId, setLocalSelectedFrameId] = useState<string>(storeBoard.selectedFrameId ?? "");
  const [localSelectedWireId, setLocalSelectedWireId] = useState<string>("");
  const [localTool, setLocalTool] = useState<string>(storeBoard.tool);
  const [localSnapToGrid, setLocalSnapToGrid] = useState<boolean>(storeBoard.snapToGrid);

  const selectedIds = hasProvider ? (storeBoard.selectedNodeIds ?? []) : localSelectedIds;
  const selectedFrameId = hasProvider ? (storeBoard.selectedFrameId ?? "") : localSelectedFrameId;
  const selectedWireId = hasProvider ? (sharedUi?.selectedWireId ?? "") : localSelectedWireId;
  const tool = hasProvider ? storeBoard.tool : localTool;
  const snapToGrid = hasProvider ? storeBoard.snapToGrid : localSnapToGrid;

  const [inspectorOpen, setInspectorOpen] = useState(canvas.inspectorOpen);
  const [sideTab, setSideTab] = useState(canvas.sideTab);
  const [zoom, setZoom] = useState(board.zoom);
  const [pan, setPan] = useState({ x: board.panX, y: board.panY });
  const [query, setQuery] = useState(canvas.searchQuery);
  const [localSkillOpen, setLocalSkillOpen] = useState(false);
  const [localSkillQuery, setLocalSkillQuery] = useState("");
  const skillOpen = sharedUi ? Boolean(sharedUi.canvasSkillOpen) : localSkillOpen;
  const skillQuery = sharedUi ? (sharedUi.canvasSkillQuery ?? "") : localSkillQuery;

  const setSkillOpen = useCallback((open: boolean) => {
    if (sharedUi && dispatch) dispatch({ type: "canvas/setSkillOpen", open });
    else setLocalSkillOpen(open);
  }, [sharedUi, dispatch]);
  const setSkillQuery = useCallback((text: string) => {
    if (sharedUi && dispatch) dispatch({ type: "canvas/setSkillQuery", text });
    else setLocalSkillQuery(text);
  }, [sharedUi, dispatch]);

  const setTool = useCallback((nextTool: string) => {
    if (dispatchRef.current) dispatchRef.current({ type: "canvas/setTool", boardId: boardIdRef.current, tool: nextTool });
    else setLocalTool(nextTool);
  }, []);

  const toggleSnap = useCallback(() => {
    if (dispatchRef.current) dispatchRef.current({ type: "canvas/toggleSnap", boardId: boardIdRef.current });
    else setLocalSnapToGrid((v) => !v);
  }, []);

  const setSelectedWireId = useCallback((wireId: string) => {
    if (dispatchRef.current) dispatchRef.current({ type: "ui/selectWire", wireId });
    else setLocalSelectedWireId(wireId);
  }, []);

  const selectFrame = useCallback((frameId: string) => {
    if (dispatchRef.current) {
      dispatchRef.current({ type: "canvas/selectFrame", boardId: boardIdRef.current, frameId });
      if (frameId) dispatchRef.current({ type: "ui/selectWire", wireId: "" });
    } else {
      setLocalSelectedFrameId(frameId);
      if (frameId) {
        setLocalSelectedIds([]);
        setLocalSelectedWireId("");
      }
    }
  }, []);

  // Local high-frequency gesture preview overlays (never dispatched per frame).
  const [nodePreview, setNodePreview] = useState<Record<string, { x: number; y: number }> | null>(null);
  const [frameMovePreview, setFrameMovePreview] = useState<{ frameId: string; dx: number; dy: number } | null>(null);
  const [frameResizePreview, setFrameResizePreview] = useState<{ frameId: string; w: number; h: number } | null>(null);
  const [marquee, setMarquee] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  const [measured, setMeasured] = useState<Record<string, number>>({});
  const [preset, setPreset] = useState(canvas.nodeComposerPreset);

  // Board rename / delete arm state.
  const [renamingBoard, setRenamingBoard] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const [deleteBoardArmed, setDeleteBoardArmed] = useState(false);
  const renameInputRef = useRef<HTMLInputElement>(null);

  // Empty-board scaffold goal input.
  const [emptyGoal, setEmptyGoal] = useState("");

  // Inspector lock input.
  const [lockInput, setLockInput] = useState("");

  // Context menu & drag-and-drop state.
  const [ctxMenu, setCtxMenu] = useState<CanvasContextMenuState | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const dragDepthRef = useRef(0);

  // Plugin runner & video engine state.
  const [pluginId, setPluginId] = useState("card-quote");
  const [pluginKey, setPluginKey] = useState("");
  const [variants, setVariants] = useState(1);
  const [pluginOutcome, setPluginOutcome] = useState<CanvasPluginOutcome | null>(null);
  const [runningPlugin, setRunningPlugin] = useState(false);
  const [videoEngines, setVideoEngines] = useState<EngineView[]>([]);
  const [videoModelRef, setVideoModelRef] = useState("");
  const [videoAspect, setVideoAspect] = useState<VideoGenAspect>("9:16");
  const [videoDurationS, setVideoDurationS] = useState(5);
  const [videoCostCapUsd, setVideoCostCapUsd] = useState(5);
  const [videoConfirmUnknownPrice, setVideoConfirmUnknownPrice] = useState(false);
  const [videoIdemSeq, setVideoIdemSeq] = useState(0);

  // Node composer generation state.
  const [composerPrompt, setComposerPrompt] = useState("");
  const [genPhase, setGenPhase] = useState<DraftPhase>("idle");
  const [genTargetNodeId, setGenTargetNodeId] = useState<string>("");
  const [genStream, setGenStream] = useState("");
  const [genThinking, setGenThinking] = useState("");
  const [noEngineNotice, setNoEngineNotice] = useState(false);
  const [unlockTarget, setUnlockTarget] = useState<{ id: string; kind: "engine" | "media" } | null>(null);
  const [nodeDraftConflict, setNodeDraftConflict] = useState(false);
  const [nodeBodyDraft, setNodeBodyDraft] = useState("");
  const [nodeUpdatedAt, setNodeUpdatedAt] = useState<string | undefined>(undefined);
  const nodeDirtyRef = useRef(false);
  const editCheckpointRef = useRef(false);
  const pendingNodeGenRef = useRef<{
    action: "generate" | "refine";
    targetId: string;
    existingDraftId?: string;
    oneLiner: string;
    form: DraftForm;
    mediaParams?: Record<string, unknown>;
    upstreamRefs?: UpstreamRefWire[];
  } | null>(null);
  const { engines } = useAvailableEngines();
  const eng = selectActiveEngine(engines, sharedData?.homeEngineId ?? emptyFallback.homeEngineId);
  const genStreamRef = useRef("");
  const genSessionRef = useRef<DraftSessionController | null>(null);
  const composerPromptRef = useRef<HTMLTextAreaElement>(null);
  const composerFileRef = useRef<HTMLInputElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const worldRef = useRef<HTMLDivElement>(null);

  const baseNodes = (board.nodes ?? []) as CanvasNodeWithDraft[];
  const nodes: CanvasNodeWithDraft[] = useMemo(() => {
    if (!nodePreview) return baseNodes;
    return baseNodes.map((n) => {
      const pos = nodePreview[n.id];
      return pos ? { ...n, x: pos.x, y: pos.y } : n;
    });
  }, [baseNodes, nodePreview]);

  const baseFrames = board.frames ?? [];
  const frames: CanvasFrame[] = useMemo(() => {
    if (!frameMovePreview && !frameResizePreview) return baseFrames;
    return baseFrames.map((f) => {
      let next = f;
      if (frameMovePreview && f.id === frameMovePreview.frameId) {
        next = { ...next, x: next.x + frameMovePreview.dx, y: next.y + frameMovePreview.dy };
      }
      if (frameResizePreview && f.id === frameResizePreview.frameId) {
        next = { ...next, w: frameResizePreview.w, h: frameResizePreview.h };
      }
      return next;
    });
  }, [baseFrames, frameMovePreview, frameResizePreview]);

  const wires = board.wires ?? [];
  const activeWire = selectedWireId && wires.some((w) => w.id === selectedWireId) ? selectedWireId : "";
  const selNode = selectedIds.length === 1 ? nodes.find((n) => n.id === selectedIds[0]) ?? null : null;
  const selFrame = selectedFrameId ? frames.find((f) => f.id === selectedFrameId) ?? null : null;
  const selDraftId = selNode?.draftId;
  const studioDraftId = sharedData?.studio?.draftId?.trim() || "";
  const syncedStudioDraft = useSyncedDraft(studioDraftId || undefined);
  const syncedOtherSelDraft = useSyncedDraft(
    selDraftId && selDraftId !== studioDraftId ? selDraftId : undefined,
  );
  const syncedSelDraft =
    selDraftId && selDraftId === studioDraftId ? syncedStudioDraft : syncedOtherSelDraft;
  const autoCreatedKeyRef = useRef<string>("");
  useDraftSyncReset(clearDismissedStudioDrafts);
  const contextNodes = selectedIds.length ? upstreamContext({ ...board, nodes }, selectedIds) : [];

  // Refs synced each render for event listeners and async callbacks.
  const dragOp = useRef<CanvasDragOp | null>(null);
  const spaceHeld = useRef(false);
  const viewportRef = useRef({ zoom, panX: pan.x, panY: pan.y });
  viewportRef.current = { zoom, panX: pan.x, panY: pan.y };
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const boardIdRef = useRef(boardId);
  boardIdRef.current = boardId;
  const boardRef = useRef(board);
  boardRef.current = board;
  const boardsRef = useRef(canvas.boards);
  boardsRef.current = canvas.boards;
  const selectedIdsRef = useRef(selectedIds);
  selectedIdsRef.current = selectedIds;
  const selectedFrameIdRef = useRef(selectedFrameId);
  selectedFrameIdRef.current = selectedFrameId;
  const activeWireRef = useRef(activeWire);
  activeWireRef.current = activeWire;
  const snapToGridRef = useRef(snapToGrid);
  snapToGridRef.current = snapToGrid;
  const toolRef = useRef(tool);
  toolRef.current = tool;
  const dispatchRef = useRef(dispatch);
  dispatchRef.current = dispatch;
  const hasProviderRef = useRef(hasProvider);
  hasProviderRef.current = hasProvider;
  const activeNavRef = useRef(sharedData?.activeNav);
  activeNavRef.current = sharedData?.activeNav;
  const openDialogRef = useRef(sharedUi?.openDialog ?? null);
  openDialogRef.current = sharedUi?.openDialog ?? null;
  const accountFlyoutOpenRef = useRef(Boolean(sharedUi?.accountFlyoutOpen));
  accountFlyoutOpenRef.current = Boolean(sharedUi?.accountFlyoutOpen);
  const skillOpenRef = useRef(skillOpen);
  skillOpenRef.current = skillOpen;
  const ctxMenuRef = useRef(ctxMenu);
  ctxMenuRef.current = ctxMenu;
  const deleteBoardArmedRef = useRef(deleteBoardArmed);
  deleteBoardArmedRef.current = deleteBoardArmed;
  const frameDeltaRef = useRef({ dx: 0, dy: 0 });
  const frameResizeDeltaRef = useRef({ dx: 0, dy: 0 });

  const commitViewport = useCallback((vp: { zoom: number; panX: number; panY: number }) => {
    setZoom(vp.zoom);
    setPan({ x: vp.panX, y: vp.panY });
    viewportRef.current = vp;
    if (dispatchRef.current) {
      dispatchRef.current({ type: "canvas/setViewport", boardId: boardIdRef.current, ...vp });
    } else {
      setLocalBoard((b) => ({ ...b, ...vp }));
    }
  }, []);

  useEffect(() => {
    setPluginOutcome(null);
    setDeleteBoardArmed(false);
    setRenamingBoard(false);
    setCtxMenu(null);
    editCheckpointRef.current = false;
  }, [boardId]);

  useEffect(() => {
    if (renamingBoard) renameInputRef.current?.focus();
  }, [renamingBoard]);

  useEffect(() => {
    if (pluginId !== "ai-video-gen") return;
    let cancelled = false;
    void engineList()
      .then((value) => {
        if (cancelled) return;
        const rows = (value as { engines?: EngineView[] } | undefined)?.engines ?? [];
        const list = rows.filter((row) => row.engine_id);
        setVideoEngines(list);
        setVideoModelRef((prev) => prev || list[0]?.engine_id || "");
      })
      .catch(() => {
        if (!cancelled) setVideoEngines([]);
      });
    return () => { cancelled = true; };
  }, [pluginId]);

  // Sync viewport whenever store board changes (undo/redo/switch board).
  useEffect(() => {
    if (!hasProvider) return;
    setZoom(storeBoard.zoom);
    setPan({ x: storeBoard.panX, y: storeBoard.panY });
    viewportRef.current = { zoom: storeBoard.zoom, panX: storeBoard.panX, panY: storeBoard.panY };
  }, [hasProvider, storeBoard.id, storeBoard.zoom, storeBoard.panX, storeBoard.panY]);

  useLayoutEffect(() => {
    const root = worldRef.current;
    if (!root) return;
    const next: Record<string, number> = {};
    root.querySelectorAll<HTMLElement>(".canvas-node[data-node-id]").forEach((el) => {
      if (el.offsetHeight) next[el.dataset.nodeId ?? ""] = el.offsetHeight;
    });
    if (Object.keys(next).length) {
      setMeasured((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    }
  }, [boardId, selectedIds, nodes.length]);

  const patchNode = useCallback((nodeId: string, patch: Partial<CanvasNodeWithDraft>, targetBoardId?: string) => {
    const bid = targetBoardId ?? boardIdRef.current;
    if (dispatchRef.current) {
      dispatchRef.current({ type: "canvas/updateNode", boardId: bid, nodeId, patch });
    } else {
      setLocalBoard((b) => ({
        ...b,
        nodes: (b.nodes ?? []).map((n) => (n.id === nodeId ? { ...n, ...patch } : n)),
      }));
    }
  }, []);

  const ensureEditCheckpoint = useCallback(() => {
    if (editCheckpointRef.current) return;
    editCheckpointRef.current = true;
    dispatchRef.current?.({ type: "history/checkpoint", label: "Edit node content" });
  }, []);

  const selectNodes = useCallback((ids: string[]) => {
    if (dispatchRef.current) {
      dispatchRef.current({ type: "canvas/selectNodes", boardId: boardIdRef.current, nodeIds: ids });
      if (ids.length > 0) dispatchRef.current({ type: "ui/selectWire", wireId: "" });
    } else {
      setLocalSelectedIds(ids);
      if (ids.length > 0) {
        setLocalSelectedFrameId("");
        setLocalSelectedWireId("");
      }
    }
  }, []);

  const createCanvasNode = useCallback((node: CanvasNodeWithDraft, selectAfter = true) => {
    const d = dispatchRef.current;
    const bid = boardIdRef.current;
    if (d) {
      d({ type: "canvas/createNode", boardId: bid, node });
      if (selectAfter) {
        d({ type: "canvas/selectNodes", boardId: bid, nodeIds: [node.id] });
        d({ type: "ui/selectWire", wireId: "" });
      }
    } else {
      setLocalBoard((b) => ({ ...b, nodes: [...(b.nodes ?? []), node] }));
      if (selectAfter) {
        setLocalSelectedIds([node.id]);
        setLocalSelectedFrameId("");
        setLocalSelectedWireId("");
      }
    }
  }, []);

  const handleDraftDeleted = useCallback((deletedId: string) => {
    if (dispatchRef.current) {
      dispatchRef.current({ type: "draft/clearDeleted", draftId: deletedId });
    } else {
      setLocalBoard((b) => ({
        ...b,
        nodes: ((b.nodes ?? []) as CanvasNodeWithDraft[]).map((n) => {
          if (n.draftId !== deletedId) return n;
          const { draftId: _drop, ...rest } = n;
          return rest;
        }),
      }));
    }
    if (deletedId === selDraftId) {
      setNodeUpdatedAt(undefined);
      setNodeDraftConflict(false);
      nodeDirtyRef.current = false;
    }
  }, [selDraftId]);
  useDraftDeletion(handleDraftDeleted);

  useEffect(() => {
    if (eng) setNoEngineNotice(false);
  }, [eng]);

  useEffect(() => {
    nodeDirtyRef.current = false;
    editCheckpointRef.current = false;
    setNodeDraftConflict(false);
    setNodeBodyDraft(selNode?.body ?? "");
    setNodeUpdatedAt(syncedSelDraft.record?.updated_at);
    setLockInput("");
  }, [selNode?.id]);

  useEffect(() => {
    if (!selNode || !selDraftId || !syncedSelDraft.record || syncedSelDraft.generating) return;
    if (syncedSelDraft.record.draft_id !== selDraftId || typeof syncedSelDraft.record.text !== "string") return;
    if (syncedSelDraft.record.status === "running" || syncedSelDraft.record.status === "queued") return;
    // Never overwrite node body with a media draft's prompt text.
    const recForm = syncedSelDraft.record.form ?? effectiveNodeForm(selNode);
    if (isMediaForm(recForm) || isMediaForm(effectiveNodeForm(selNode))) return;
    if (nodeDirtyRef.current) return;
    setNodeBodyDraft(syncedSelDraft.record.text);
    setNodeUpdatedAt(syncedSelDraft.record.updated_at);
    if (selNode.body !== syncedSelDraft.record.text) {
      patchNode(selNode.id, { body: syncedSelDraft.record.text });
    }
  }, [
    selNode?.id,
    selDraftId,
    syncedSelDraft.record?.draft_id,
    syncedSelDraft.record?.status,
    syncedSelDraft.record?.updated_at,
    syncedSelDraft.record?.text,
    syncedSelDraft.generating,
    patchNode,
  ]);

  // CV-146 B3: Auto-materialize and synchronize a write node bound to the active Studio draftId.
  const studioBody = sharedData?.studio?.body ?? "";
  const studioTitle = sharedData?.studio?.title?.trim() ?? "";
  const studioRecord = syncedStudioDraft.record?.draft_id === studioDraftId ? syncedStudioDraft.record : null;
  const studioSettled =
    !syncedStudioDraft.deleted &&
    !syncedStudioDraft.generating &&
    studioRecord !== null &&
    studioRecord.status !== "running" &&
    studioRecord.status !== "queued" &&
    !isMediaForm(studioRecord.form);
  const canonicalStudioText = studioRecord ? studioRecord.text : studioBody;
  const canonicalStudioTitle = studioTitle || defaultTitleFromText(canonicalStudioText, "Draft v1");

  useEffect(() => {
    if (!hasProvider || !boardId || !studioDraftId || !studioSettled) return;
    const d = dispatchRef.current;
    if (!d) return;

    const existing = baseNodes.find((n) => n.draftId === studioDraftId);
    if (existing) {
      if (existing.kind !== "write" || isMediaForm(effectiveNodeForm(existing))) return;
      if (selNode?.id === existing.id && nodeDirtyRef.current) return;
      const patch: Partial<CanvasNodeWithDraft> = {};
      if (canonicalStudioText !== existing.body) patch.body = canonicalStudioText;
      if (existing.title === "Draft v1" && canonicalStudioTitle && canonicalStudioTitle !== existing.title) {
        patch.title = canonicalStudioTitle;
      }
      if (Object.keys(patch).length > 0) {
        d({ type: "canvas/updateNode", boardId, nodeId: existing.id, patch });
      }
      return;
    }

    if (isStudioDraftDismissed(boardId, studioDraftId)) return;
    if (canonicalStudioText.trim().length === 0) return;
    const createKey = `${boardId}::${studioDraftId}`;
    if (autoCreatedKeyRef.current === createKey) return;
    autoCreatedKeyRef.current = createKey;

    let x = 160;
    let y = 130;
    if (baseNodes.length > 0) {
      let maxX = -Infinity;
      let topY = Infinity;
      for (const n of baseNodes) {
        maxX = Math.max(maxX, n.x + nodeWidth(n));
        topY = Math.min(topY, n.y);
      }
      x = Math.round(maxX + 60);
      y = Math.round(topY);
    }

    const node: CanvasNodeWithDraft = {
      id: uid("cn"),
      kind: "write",
      title: canonicalStudioTitle,
      x,
      y,
      w: 280,
      locked: false,
      version: "v1",
      body: canonicalStudioText,
      locks: [],
      draftId: studioDraftId,
    };
    d({ type: "canvas/createNode", boardId, node });
  }, [
    hasProvider,
    boardId,
    studioDraftId,
    studioSettled,
    canonicalStudioText,
    canonicalStudioTitle,
    baseNodes,
    selNode?.id,
  ]);

  // Consume session-only pending focus node (from Home Send to Canvas or Workflow Source Canvas).
  useEffect(() => {
    if (!board?.id || !stageRef.current) return;
    const focusNodeId = consumePendingFocusNode(board.id);
    if (!focusNodeId) return;
    const target = (board.nodes ?? []).find((n) => n.id === focusNodeId);
    if (!target) return;
    const rect = stageRef.current.getBoundingClientRect();
    const viewW = rect.width || 960;
    const viewH = rect.height || 640;
    const z = board.zoom || 1;
    const cx = target.x + nodeWidth(target) / 2;
    const cy = target.y + nodeHeight(target, measured) / 2;
    const nextPanX = Math.round(viewW / 2 - cx * z);
    const nextPanY = Math.round(viewH / 2 - cy * z);
    dispatchRef.current?.({ type: "canvas/setViewport", boardId: board.id, zoom: z, panX: nextPanX, panY: nextPanY });
  }, [board?.id, board?.nodes?.length]);

  const genInFlight = genPhase === "queued" || genPhase === "waiting" || genPhase === "streaming";
  const nodeReadOnly = genInFlight || syncedSelDraft.generating;

  function startNodeGeneration(
    action: "generate" | "refine",
    targetId: string,
    engine: "cli" | "api",
    engineId: string,
    oneLiner: string,
    existingDraftId?: string,
    form: DraftForm = "text",
    mediaParams?: Record<string, unknown>,
    upstreamRefs?: UpstreamRefWire[],
  ): void {
    pendingNodeGenRef.current = { action, targetId, existingDraftId, oneLiner, form, mediaParams, upstreamRefs };
    setGenTargetNodeId(targetId);
    genStreamRef.current = "";
    setGenStream("");
    setGenThinking("");
    let thinkingAcc = "";
    const activePersona = sharedData?.personas?.find((p) => p.id === sharedData.activePersonaId) ?? sharedData?.personas?.[0];
    const activeProject = sharedData?.projects?.find((p) => p.id === sharedData.activeProjectId);
    const targetNodeForCtx = nodesRef.current.find((n) => n.id === targetId);
    const contextBlock =
      form === "text"
        ? buildGenerationContext({
            persona: activePersona,
            memoryEntries: sharedData?.settings?.memoryEnabled === false ? [] : sharedData?.settings?.memoryEntries,
            projectId: sharedData?.activeProjectId,
            projectBrief: activeProject?.brief,
            currentDraft: action === "refine" && targetNodeForCtx?.body?.trim() ? targetNodeForCtx.body : undefined,
          })
        : undefined;
    const session = createDraftSession({
      engine,
      engineId,
      oneLiner,
      ...(contextBlock ? { persona: contextBlock } : {}),
      personaId: activePersona?.id,
      projectId: sharedData?.activeProjectId,
      memoryEnabled: sharedData?.settings?.memoryEnabled !== false,
      form,
      sourceNodeId: targetId,
      mediaParams,
      upstreamRefs,
      pollIntervalMs: 120,
      onPhase: (p, snap) => {
        setGenPhase(p);
        const lockId = existingDraftId || snap.draftId;
        if (lockId) setDraftGenerating(lockId, p === "queued" || p === "waiting" || p === "streaming");
      },
      onFrame: (frame) => {
        if (frame.kind === "thinking" && typeof frame.text === "string" && frame.text.length) {
          thinkingAcc += frame.text;
          setGenThinking(thinkingAcc);
        }
        if (frame.kind === "token" && typeof frame.text === "string" && frame.text.length) {
          genStreamRef.current += frame.text;
          setGenStream(genStreamRef.current);
        }
      },
      onSecretLocked: (lockedId, info) => {
        setUnlockTarget({
          id: lockedId || engineId,
          kind: info?.isMedia || isMediaForm(form) ? "media" : "engine",
        });
      },
      onTerminal: (snap) => {
        const lockId = existingDraftId || snap.draftId;
        if (lockId) setDraftGenerating(lockId, false);
        setGenTargetNodeId("");
        if (snap.phase === "succeeded") {
          setGenStream("");
          setGenThinking("");
          genStreamRef.current = "";
          if (isMediaForm(form)) {
            const arts = snap.artifacts ?? [];
            if (arts.length === 0) {
              dispatch?.({ type: "ui/toast", text: "Media generation did not produce a valid file (previous content kept)" });
              return;
            }
            // Media success: attach artifact & draftId only; never overwrite node title or body.
            patchNode(targetId, {
              ...(snap.draftId ? { draftId: snap.draftId } : {}),
              form: snap.form ?? form,
              artifacts: arts,
            });
            dispatch?.({ type: "ui/toast", text: `${action === "refine" ? "Refined" : "Generated"} ${formLabel(form)} artifact` });
            return;
          }
          const nextText = stripCharCountAnnotations(snap.text || "");
          const targetNode = nodesRef.current.find((n) => n.id === targetId);
          const nextTitle = action === "generate"
            ? defaultTitleFromText(nextText, targetNode?.title ?? "Draft")
            : targetNode?.title;
          if (existingDraftId && !isMediaForm(targetNode?.form)) {
            void overwriteSyncedDraft(existingDraftId, nextText)
              .then((saved) => {
                nodeDirtyRef.current = false;
                setNodeBodyDraft(saved.text);
                setNodeUpdatedAt(saved.updated_at);
                patchNode(targetId, {
                  draftId: existingDraftId,
                  body: saved.text,
                  ...(nextTitle ? { title: nextTitle } : {}),
                });
                dispatch?.({ type: "ui/toast", text: `${action === "refine" ? "Refined" : "Generated"} node · ${snap.attemptId ?? ""}` });
              })
              .catch((err) => {
                dispatch?.({ type: "ui/toast", text: err instanceof Error ? err.message : "Failed to save node draft" });
              });
          } else {
            nodeDirtyRef.current = false;
            setNodeBodyDraft(nextText);
            patchNode(targetId, {
              ...(snap.draftId ? { draftId: snap.draftId } : {}),
              body: nextText || targetNode?.body || "",
              ...(nextTitle ? { title: nextTitle } : {}),
            });
            if (snap.draftId) {
              void readSyncedDraft(snap.draftId)
                .then((rec) => setNodeUpdatedAt(rec.updated_at))
                .catch(() => {});
            }
            dispatch?.({ type: "ui/toast", text: `${action === "refine" ? "Refined" : "Generated"} node · ${snap.attemptId ?? ""}` });
          }
        } else if (snap.phase === "cancelled") {
          dispatch?.({ type: "ui/toast", text: `Stopped; kept ${snap.keptChars} characters` });
        } else if (snap.phase === "failed") {
          dispatch?.({ type: "ui/toast", text: `${snap.error ?? "Generation failed. Retry or check engine settings."} (previous content kept)` });
        }
      },
    });
    genSessionRef.current = session;
    void session.start();
  }

  function ensureNodeVisible(node: CanvasNode): void {
    const stage = stageRef.current;
    if (!stage) return;
    const sw = stage.clientWidth || 960;
    const sh = stage.clientHeight || 620;
    const vp = viewportRef.current;
    const nw = Math.max(nodeWidth(node), 392);
    const nh = nodeHeight(node, measured) + 220;
    const sx = node.x * vp.zoom + vp.panX;
    const sy = node.y * vp.zoom + vp.panY;
    const ex = sx + nw * vp.zoom;
    const ey = sy + nh * vp.zoom;
    const pad = 48;
    let nextPanX = vp.panX;
    let nextPanY = vp.panY;
    if (sx < pad) nextPanX += pad - sx;
    else if (ex > sw - pad) nextPanX -= ex - (sw - pad);
    if (sy < pad + 44) nextPanY += pad + 44 - sy;
    else if (ey > sh - pad) nextPanY -= ey - (sh - pad);
    if (nextPanX !== vp.panX || nextPanY !== vp.panY) {
      commitViewport({ zoom: vp.zoom, panX: nextPanX, panY: nextPanY });
    }
  }

  function runNodeGeneration(action: "generate" | "refine"): void {
    if (!selNode || genInFlight) return;
    if (!canSwitchNodeForm(selNode.kind)) {
      dispatch?.({
        type: "ui/toast",
        text: `${typeLabel(selNode.kind)} nodes are read-only context and cannot be generated or refined.`,
      });
      return;
    }

    const form = effectiveNodeForm(selNode);
    const mediaConfigs = sharedData?.settings.mediaConfigs ?? {};

    // Check direct upstreams (from wires and @ references); compliance excluded, memory read-only.
    const upIds = new Set<string>();
    for (const w of wires) {
      if (w.to === selNode.id) upIds.add(w.from);
    }
    for (const rid of selNode.referencedNodeIds ?? []) {
      if (rid !== selNode.id) upIds.add(rid);
    }
    const upstreamRefs: UpstreamRefWire[] = [];
    for (const uid of upIds) {
      const up = nodes.find((n) => n.id === uid);
      if (!up || up.kind === "compliance") continue;
      if (up.kind === "memory") {
        if (up.body?.trim()) {
          upstreamRefs.push({ source_type: "text", source_node_id: up.id, text: up.body.trim(), form: "text" });
        }
        continue;
      }
      const upForm = effectiveNodeForm(up);
      if (isMediaForm(upForm)) {
        const art = up.artifacts?.[0];
        if (!art) {
          dispatch?.({ type: "ui/toast", text: `Upstream node "${up.title}" has not generated an artifact yet. Generate upstream first.` });
          return;
        }
        upstreamRefs.push({
          source_type: "artifact",
          source_node_id: up.id,
          artifact_id: art.artifact_id,
          form: art.form,
          mime: art.mime,
        });
      } else {
        if (!up.body?.trim() && !up.draftId) {
          dispatch?.({ type: "ui/toast", text: `Upstream node "${up.title}" is not ready yet. Generate upstream first.` });
          return;
        }
        if (up.body?.trim()) {
          upstreamRefs.push({ source_type: "text", source_node_id: up.id, text: up.body.trim(), form: "text" });
        }
      }
    }

    if (isMediaForm(form)) {
      const nodeProv = selNode.engineId ? mediaConfigs[selNode.engineId] : undefined;
      const match =
        nodeProv && nodeProv.form === form && nodeProv.configured && Boolean(nodeProv.key_mask)
          ? nodeProv
          : Object.values(mediaConfigs).find((c) => c.form === form && c.configured && Boolean(c.key_mask));
      if (!match) {
        const hint = unconfiguredMediaMessage(form);
        dispatch?.({ type: "ui/toast", text: hint });
        setNoEngineNotice(false);
        return;
      }
      setNoEngineNotice(false);
      // Media prompt priority: composer input -> node body -> title.
      const basePrompt = composerPrompt.trim() || selNode.body.trim() || selNode.title;
      const refId = selNode.artifacts?.[0]?.artifact_id;
      const oneLiner =
        action === "refine"
          ? `${basePrompt}${refId ? `\n\nRefine from existing artifact: ${refId}` : ""}`
          : basePrompt;
      startNodeGeneration(
        action,
        selNode.id,
        "api",
        match.provider_id,
        oneLiner,
        undefined, // Media regeneration always mints a new draft id.
        form,
        selNode.aspectRatio ? { aspect: selNode.aspectRatio } : undefined,
        upstreamRefs.length > 0 ? upstreamRefs : undefined,
      );
      return;
    }

    const nodeEng = selNode.engineId
      ? engines.find((e) => e.engine_id === selNode.engineId)
      : undefined;
    const chosenEng = nodeEng ?? eng;
    if (!chosenEng || !chosenEng.engine_id) {
      setNoEngineNotice(true);
      ensureNodeVisible(selNode);
      dispatch?.({
        type: "ui/toast",
        text: "No writing engine configured. Open Settings to connect a Local CLI or API provider.",
      });
      return;
    }
    setNoEngineNotice(false);
    const prompt = composerPrompt.trim() || selNode.title;
    const baseText = selNode.draftId && syncedSelDraft.record ? syncedSelDraft.record.text : selNode.body;
    const oneLiner = action === "refine"
      ? `Refine ${selNode.kind} node "${selNode.title}" (${preset}): ${prompt}${baseText ? `\n\nCurrent draft:\n${baseText}` : ""}`
      : `Generate ${selNode.kind} node from "${selNode.title}": ${prompt}`;
    startNodeGeneration(
      action,
      selNode.id,
      chosenEng.kind,
      chosenEng.engine_id,
      oneLiner,
      isMediaForm(selNode.form) ? undefined : selNode.draftId,
      "text",
      undefined,
      upstreamRefs.length > 0 ? upstreamRefs : undefined,
    );
  }

  async function saveNodeDraft(): Promise<void> {
    if (!selNode || !selDraftId || nodeReadOnly) return;
    setNodeDraftConflict(false);
    try {
      const saved = await saveSyncedDraft({
        draft_id: selDraftId,
        text: nodeBodyDraft,
        ...(nodeUpdatedAt ? { updated_at: nodeUpdatedAt } : {}),
      });
      nodeDirtyRef.current = false;
      setNodeUpdatedAt(saved.updated_at);
      patchNode(selNode.id, { body: saved.text });
      dispatch?.({ type: "ui/toast", text: "Node draft saved" });
    } catch (err) {
      if (isDraftConflictError(err)) {
        setNodeDraftConflict(true);
      } else {
        dispatch?.({ type: "ui/toast", text: err instanceof Error ? err.message : "Failed to save node draft" });
      }
    }
  }

  function forkNode(targetId?: string): void {
    const id = targetId ?? selNode?.id;
    const source = id ? nodesRef.current.find((n) => n.id === id) : undefined;
    if (!source) return;
    const copy = cloneNodeWithoutDraft(source, `${source.id}-fork-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`, 28, 28, {
      title: `${source.title} (fork)`,
      locks: [],
    });
    createCanvasNode(copy, true);
    dispatchRef.current?.({ type: "ui/toast", text: `Forked node · ${copy.id}` });
  }

  const duplicateSelectedNodes = useCallback(() => {
    const ids = selectedIdsRef.current;
    if (!ids.length) return;
    const curNodes = nodesRef.current;
    const copies = ids
      .map((id) => curNodes.find((n) => n.id === id))
      .filter((n): n is CanvasNodeWithDraft => Boolean(n))
      .map((n) => cloneNodeWithoutDraft(n, uid("cn-dup"), 36, 36));
    if (!copies.length) return;
    const d = dispatchRef.current;
    const bid = boardIdRef.current;
    if (d) {
      d({ type: "canvas/duplicateNodes", boardId: bid, nodes: copies });
      d({ type: "ui/selectWire", wireId: "" });
    } else {
      setLocalBoard((b) => ({ ...b, nodes: [...(b.nodes ?? []), ...copies] }));
      setLocalSelectedIds(copies.map((n) => n.id));
      setLocalSelectedFrameId("");
      setLocalSelectedWireId("");
    }
  }, []);

  function toggleNodeLock(nodeId: string): void {
    const target = nodesRef.current.find((n) => n.id === nodeId);
    if (!target) return;
    const nextLocked = !target.locked;
    if (dispatchRef.current) {
      dispatchRef.current({ type: "canvas/setNodeLocked", boardId: boardIdRef.current, nodeId, locked: nextLocked });
    } else {
      setLocalBoard((b) => ({
        ...b,
        nodes: (b.nodes ?? []).map((n) => (n.id === nodeId ? { ...n, locked: nextLocked } : n)),
      }));
    }
  }

  const deleteNodeIds = useCallback((ids: string[]) => {
    if (!ids.length) return;
    const drop = new Set(ids);
    const bid = boardIdRef.current;
    for (const n of nodesRef.current) {
      if (drop.has(n.id) && n.draftId) {
        dismissStudioDraft(bid, n.draftId);
      }
    }
    if (dispatchRef.current) {
      dispatchRef.current({ type: "canvas/removeNodes", boardId: bid, nodeIds: ids });
    } else {
      setLocalBoard((b) => ({
        ...b,
        nodes: (b.nodes ?? []).filter((n) => !drop.has(n.id)),
        wires: (b.wires ?? []).filter((w) => !drop.has(w.from) && !drop.has(w.to)),
      }));
      setLocalSelectedIds((prev) => prev.filter((id) => !drop.has(id)));
    }
  }, []);

  function deleteSelectedNodes(): void {
    deleteNodeIds([...selectedIds]);
  }

  const deleteWireById = useCallback((wireId: string) => {
    if (!wireId) return;
    if (dispatchRef.current) {
      dispatchRef.current({ type: "canvas/deleteWire", boardId: boardIdRef.current, wireId });
      dispatchRef.current({ type: "ui/selectWire", wireId: "" });
    } else {
      setLocalBoard((b) => ({ ...b, wires: (b.wires ?? []).filter((w) => w.id !== wireId) }));
      setLocalSelectedWireId("");
    }
  }, []);

  const deleteFrameById = useCallback((frameId: string) => {
    if (!frameId) return;
    if (dispatchRef.current) {
      dispatchRef.current({ type: "canvas/deleteFrame", boardId: boardIdRef.current, frameId });
    } else {
      setLocalBoard((b) => ({ ...b, frames: (b.frames ?? []).filter((f) => f.id !== frameId) }));
      setLocalSelectedFrameId((prev) => (prev === frameId ? "" : prev));
    }
  }, []);

  const CHAIN_NEXT: Record<string, CanvasNodeKind> = {
    memory: "write",
    write: "picture",
    picture: "video",
    video: "compliance",
    audio: "video",
    music: "compliance",
    compliance: "write",
  };
  function chainNext(targetId?: string): void {
    const id = targetId ?? selNode?.id;
    const source = id ? nodesRef.current.find((n) => n.id === id) : undefined;
    if (!source) return;
    const kind = CHAIN_NEXT[source.kind] ?? "picture";
    const childId = uid("cn");
    const child: CanvasNode = {
      id: childId,
      kind,
      title: `${typeLabel(kind)} v1`,
      x: source.x + 320,
      y: source.y,
      w: kind === "write" || kind === "video" ? 280 : 260,
      locked: kind === "memory",
      version: kind === "memory" ? "Bible" : "v1",
      body: "",
      locks: kind === "memory" ? ["Character Bible"] : [],
    };
    const d = dispatchRef.current;
    const bid = boardIdRef.current;
    const wireId = uid("w");
    if (d) {
      d({ type: "canvas/createNode", boardId: bid, node: child });
      d({ type: "canvas/addWire", boardId: bid, wireId, from: source.id, to: childId });
      d({ type: "canvas/selectNodes", boardId: bid, nodeIds: [childId] });
      d({ type: "ui/selectWire", wireId: "" });
    } else {
      setLocalBoard((b) => ({
        ...b,
        nodes: [...(b.nodes ?? []), child],
        wires: [...(b.wires ?? []), { id: wireId, from: source.id, to: childId }],
      }));
      setLocalSelectedIds([childId]);
      setLocalSelectedFrameId("");
      setLocalSelectedWireId("");
    }
  }

  function sendClusterToStudio(overrideIds?: string[]): void {
    const targetIds = overrideIds && overrideIds.length ? overrideIds : selectedIds;
    if (!targetIds.length) return;
    const cluster = upstreamContext({ ...board, nodes }, targetIds);
    const wn = cluster.find((n) => n.kind === "write");
    const pics = cluster.filter((n) => n.kind === "picture");
    const vid = cluster.find((n) => n.kind === "video");
    const aud = cluster.find((n) => n.kind === "audio");
    const mus = cluster.find((n) => n.kind === "music");
    const d = dispatchRef.current;
    if (!d) return;
    d({ type: "history/checkpoint", label: "Send Canvas Cluster to Studio" });
    const layers = {
      write: Boolean(wn),
      picture: pics.length > 0,
      video: Boolean(vid),
      audio: Boolean(aud),
      music: Boolean(mus),
    };
    if (!Object.values(layers).some(Boolean)) layers.write = true;
    (["write", "picture", "video", "audio", "music"] as const).forEach((layer) =>
      d({ type: "studio/setLayer", layer, value: layers[layer] }),
    );
    d({ type: "studio/setLastChecks", checks: null });
    if (wn) {
      d({ type: "studio/setTitle", title: wn.title });
      d({ type: "studio/setBody", body: wn.body });
    }
    if (vid?.assetId) d({ type: "asset/toStudio", assetId: vid.assetId, slot: "vid" });
    if (aud?.assetId) d({ type: "asset/toStudio", assetId: aud.assetId, slot: "aud" });
    if (mus?.assetId) d({ type: "asset/toStudio", assetId: mus.assetId, slot: "mus" });
    const mode = wn ? "write" : pics.length ? "picture" : vid ? "video" : aud ? "audio" : mus ? "music" : "write";
    d({ type: "studio/setMode", mode });
    d({ type: "nav/set", nav: "studio" });
    navigateTo("studio");
    d({ type: "ui/toast", text: `Loaded ${cluster.length} wired Canvas node(s) into Studio bundle` });
  }

  // Board CRUD actions.
  function switchBoard(nextId: string): void {
    setRenamingBoard(false);
    setDeleteBoardArmed(false);
    setCtxMenu(null);
    const d = dispatchRef.current;
    if (d) {
      d({ type: "canvas/setActiveBoard", boardId: nextId });
      d({ type: "canvas/selectNodes", boardId: nextId, nodeIds: [] });
      d({ type: "canvas/selectFrame", boardId: nextId, frameId: "" });
      d({ type: "ui/selectWire", wireId: "" });
    } else {
      setLocalBoardId(nextId);
      const next = visibleBoards.find((b) => b.id === nextId);
      if (next) setLocalBoard(next);
      setLocalSelectedIds([]);
      setLocalSelectedFrameId("");
      setLocalSelectedWireId("");
    }
  }

  function openRenameBoard(): void {
    setRenameDraft(board.name);
    setRenamingBoard(true);
    setDeleteBoardArmed(false);
  }

  function saveRenameBoard(): void {
    const trimmed = renameDraft.trim().slice(0, 48);
    if (trimmed) {
      if (dispatchRef.current) {
        dispatchRef.current({ type: "canvas/renameBoard", boardId: board.id, name: trimmed });
      } else {
        setLocalBoard((b) => ({ ...b, name: trimmed }));
      }
    }
    setRenamingBoard(false);
  }

  function createNewBoard(): void {
    const newBoard: CanvasBoardWithFrame = {
      id: uid("board"),
      workspaceId: activeWorkspaceId,
      name: `Board ${canvas.boards.length + 1}`,
      panX: 40,
      panY: 40,
      zoom: 1,
      tool: "select",
      snapToGrid: true,
      nodes: [],
      wires: [],
      frames: [],
      selectedNodeIds: [],
      selectedFrameId: "",
    };
    setRenamingBoard(false);
    setDeleteBoardArmed(false);
    setCtxMenu(null);
    if (dispatchRef.current) {
      dispatchRef.current({ type: "canvas/createBoard", board: newBoard });
      dispatchRef.current({ type: "ui/selectWire", wireId: "" });
    } else {
      setLocalBoardId(newBoard.id);
      setLocalBoard(newBoard);
      setLocalSelectedIds([]);
      setLocalSelectedFrameId("");
      setLocalSelectedWireId("");
    }
  }

  function handleDeleteBoard(): void {
    if (visibleBoards.length <= 1) return;
    if (!deleteBoardArmed) {
      setDeleteBoardArmed(true);
      return;
    }
    const sameWsOther = visibleBoards.find((b) => b.id !== board.id);
    const anyOther = canvas.boards.find((b) => b.id !== board.id);
    const fallback = sameWsOther ?? anyOther;
    if (!fallback) return;
    setDeleteBoardArmed(false);
    setRenamingBoard(false);
    setCtxMenu(null);
    if (dispatchRef.current) {
      dispatchRef.current({ type: "canvas/deleteBoard", boardId: board.id, fallbackBoardId: fallback.id });
      dispatchRef.current({ type: "canvas/selectNodes", boardId: fallback.id, nodeIds: [] });
      dispatchRef.current({ type: "canvas/selectFrame", boardId: fallback.id, frameId: "" });
      dispatchRef.current({ type: "ui/selectWire", wireId: "" });
    } else {
      setLocalBoardId(fallback.id);
      setLocalBoard(fallback);
      setLocalSelectedIds([]);
      setLocalSelectedFrameId("");
      setLocalSelectedWireId("");
    }
  }

  function applyLayout(mode: "left" | "tidy"): void {
    if (!nodesRef.current.length) return;
    const targetIds = selectedIdsRef.current.length > 1 ? selectedIdsRef.current : undefined;
    const d = dispatchRef.current;
    if (d) {
      d({ type: "canvas/layoutNodes", boardId: boardIdRef.current, mode, nodeIds: targetIds });
      d({ type: "ui/toast", text: "Aligned Canvas layout" });
    } else {
      setLocalBoard((b) => {
        const all = b.nodes ?? [];
        const tset = targetIds ? new Set(targetIds) : new Set(all.map((n) => n.id));
        const targets = all.filter((n) => tset.has(n.id));
        if (!targets.length) return b;
        const coords = new Map<string, { x: number; y: number }>();
        if (mode === "left") {
          const minX = Math.min(...targets.map((n) => n.x));
          const sorted = [...targets].sort((a, b2) => a.y - b2.y);
          let curY = sorted[0].y;
          sorted.forEach((n, idx) => {
            if (idx > 0) curY += 210;
            coords.set(n.id, { x: minX, y: curY });
          });
        } else {
          targets.forEach((n, idx) => {
            coords.set(n.id, { x: 60 + (idx % 3) * 320, y: 70 + Math.floor(idx / 3) * 240 });
          });
        }
        return {
          ...b,
          nodes: all.map((n) => {
            const p = coords.get(n.id);
            return p ? { ...n, x: p.x, y: p.y } : n;
          }),
        };
      });
    }
  }

  function addFrame(): void {
    const frame: CanvasFrame = {
      id: uid("fr"),
      title: `Scene Section ${frames.length + 1}`,
      x: 80,
      y: 80,
      w: 600,
      h: 360,
      tint: "sky",
    };
    if (dispatchRef.current) {
      dispatchRef.current({ type: "canvas/createFrame", boardId: boardIdRef.current, frame, select: false });
    } else {
      setLocalBoard((b) => ({ ...b, frames: [...(b.frames ?? []), frame] }));
    }
  }

  function wrapSelectionInFrame(): void {
    const selSet = new Set(selectedIds);
    const chosen = nodes.filter((n) => selSet.has(n.id));
    if (chosen.length <= 1) return;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    chosen.forEach((n) => {
      minX = Math.min(minX, n.x);
      minY = Math.min(minY, n.y);
      maxX = Math.max(maxX, n.x + nodeWidth(n));
      maxY = Math.max(maxY, n.y + nodeHeight(n, measured));
    });
    const frame: CanvasFrame = {
      id: uid("fr"),
      title: `Group · ${chosen[0].title.slice(0, 18)}`,
      x: minX - 24,
      y: minY - 48,
      w: Math.max(320, maxX - minX + 48),
      h: Math.max(220, maxY - minY + 72),
      tint: "sky",
    };
    if (dispatchRef.current) {
      dispatchRef.current({ type: "canvas/createFrame", boardId: boardIdRef.current, frame, select: true });
      dispatchRef.current({ type: "ui/selectWire", wireId: "" });
    } else {
      setLocalBoard((b) => ({ ...b, frames: [...(b.frames ?? []), frame] }));
      setLocalSelectedFrameId(frame.id);
      setLocalSelectedIds([]);
      setLocalSelectedWireId("");
    }
  }

  function updateFramePatch(frameId: string, patch: Partial<Pick<CanvasFrame, "title" | "tint">>): void {
    if (dispatchRef.current) {
      dispatchRef.current({ type: "canvas/updateFrame", boardId: boardIdRef.current, frameId, patch });
    } else {
      setLocalBoard((b) => ({
        ...b,
        frames: (b.frames ?? []).map((f) => (f.id === frameId ? { ...f, ...patch } : f)),
      }));
    }
  }

  function addNodeAtCenter(kind: CanvasNodeKind): void {
    const stage = stageRef.current;
    const vp = viewportRef.current;
    const rawX = stage ? (stage.clientWidth / 2 - vp.panX) / vp.zoom - 130 : 200;
    const rawY = stage ? (stage.clientHeight / 2 - vp.panY) / vp.zoom - 80 : 180;
    const round = (v: number) => (snapToGridRef.current ? Math.round(v / 20) * 20 : Math.round(v));
    const node = buildDefaultNode(kind, uid("cn"), round(rawX), round(rawY));
    createCanvasNode(node, true);
  }

  function handleStarterNode(kind: CanvasNodeKind): void {
    if (kind === "write" && studioDraftId && studioSettled && canonicalStudioText.trim().length > 0) {
      undismissStudioDraft(boardId, studioDraftId);
      const existing = baseNodes.find((n) => n.draftId === studioDraftId);
      if (existing) {
        selectNodes([existing.id]);
        return;
      }
      const node: CanvasNodeWithDraft = {
        id: uid("cn"),
        kind: "write",
        title: canonicalStudioTitle,
        x: 160,
        y: 130,
        w: 280,
        locked: false,
        version: "v1",
        body: canonicalStudioText,
        locks: [],
        draftId: studioDraftId,
      };
      createCanvasNode(node, true);
      return;
    }
    const node = buildDefaultNode(kind, uid("cn"), 160, 130);
    createCanvasNode(node, true);
  }

  function handleScaffoldCluster(): void {
    const goal = emptyGoal.trim() || "Multi-platform creator episode";
    const memId = uid("cn-mem");
    const writeId = uid("cn-write");
    const picId = uid("cn-pic");
    const newNodes: CanvasNodeWithDraft[] = [
      buildDefaultNode("memory", memId, 60, 120),
      buildDefaultNode("write", writeId, 380, 120),
      buildDefaultNode("picture", picId, 700, 120),
    ];
    newNodes[0].title = "Episode Memory Bible";
    newNodes[0].body = `Goal: ${goal}`;
    newNodes[1].title = `${goal.slice(0, 24)} · v1`;
    newNodes[1].body = `Opening hook & outline for "${goal}".`;
    newNodes[2].title = "Hero Frame Visual";
    newNodes[2].body = "Matched side lighting & 4:5 crop.";
    const newWires: CanvasWire[] = [
      { id: uid("w"), from: memId, to: writeId },
      { id: uid("w"), from: writeId, to: picId },
    ];
    if (dispatchRef.current) {
      dispatchRef.current({
        type: "canvas/scaffoldCluster",
        boardId: boardIdRef.current,
        nodes: newNodes,
        wires: newWires,
        selectNodeIds: [writeId],
      });
      dispatchRef.current({ type: "ui/selectWire", wireId: "" });
    } else {
      setLocalBoard((b) => ({
        ...b,
        nodes: [...(b.nodes ?? []), ...newNodes],
        wires: [...(b.wires ?? []), ...newWires],
      }));
      setLocalSelectedIds([writeId]);
      setLocalSelectedFrameId("");
      setLocalSelectedWireId("");
    }
    setEmptyGoal("");
  }

  function addConsistencyLock(): void {
    if (!selNode) return;
    const val = lockInput.trim();
    if (!val) return;
    if (!selNode.locks.includes(val)) {
      patchNode(selNode.id, { locks: [...selNode.locks, val] });
    }
    setLockInput("");
  }

  function removeConsistencyLockAt(index: number): void {
    if (!selNode) return;
    const next = selNode.locks.filter((_, i) => i !== index);
    patchNode(selNode.id, { locks: next });
  }

  function openCanvasPicker(): void {
    dispatchRef.current?.({
      type: "ui/openDialog",
      id: "pickerDialog",
      payload: { pickerTarget: "canvas" },
    });
  }

  function handleComposerFile(e: ChangeEvent<HTMLInputElement>): void {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || !selNode) return;
    if (!file.type.startsWith("image/")) return;
    const targetBoardId = boardIdRef.current;
    const targetNodeId = selNode.id;
    readAndResizeImageFile(file, (dataUrl) => {
      const targetBoard = boardsRef.current.find((b) => b.id === targetBoardId);
      if (!targetBoard && hasProviderRef.current) return;
      if (hasProviderRef.current && !(targetBoard?.nodes ?? []).some((n) => n.id === targetNodeId)) return;
      patchNode(targetNodeId, { localPreviewUrl: dataUrl }, targetBoardId);
    });
  }

  function handleStageDragEnter(e: ReactDragEvent<HTMLDivElement>): void {
    e.preventDefault();
    dragDepthRef.current += 1;
    setIsDragOver(true);
  }

  function handleStageDragOver(e: ReactDragEvent<HTMLDivElement>): void {
    e.preventDefault();
    if (!isDragOver) setIsDragOver(true);
  }

  function handleStageDragLeave(e: ReactDragEvent<HTMLDivElement>): void {
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setIsDragOver(false);
  }

  function handleStageDrop(e: ReactDragEvent<HTMLDivElement>): void {
    e.preventDefault();
    dragDepthRef.current = 0;
    setIsDragOver(false);
    const files = Array.from(e.dataTransfer?.files ?? []);
    if (!files.length) return;
    const stage = stageRef.current;
    const rect = stage?.getBoundingClientRect() ?? { left: 0, top: 0 };
    const vp = viewportRef.current;
    const baseWx = Math.round((e.clientX - rect.left - vp.panX) / vp.zoom);
    const baseWy = Math.round((e.clientY - rect.top - vp.panY) / vp.zoom);
    const targetBoardId = boardIdRef.current;
    const snap = snapToGridRef.current;
    const round = (v: number) => (snap ? Math.round(v / 20) * 20 : Math.round(v));

    files.forEach((file, idx) => {
      const x = round(baseWx + idx * 36);
      const y = round(baseWy + idx * 36);
      if (file.type.startsWith("image/")) {
        readAndResizeImageFile(file, (dataUrl, w, h) => {
          if (hasProviderRef.current && !boardsRef.current.some((b) => b.id === targetBoardId)) return;
          const assetId = uid("asset");
          const title = file.name.replace(/\.[^.]+$/, "") || file.name;
          const asset: LibraryAsset = {
            id: assetId,
            projectId: activeProjectId,
            type: "picture",
            title,
            body: "Dropped onto Canvas",
            tags: ["Canvas"],
            author: "You",
            updated: "Just now",
            pinned: false,
            imageSrc: dataUrl,
            w,
            h,
            alt: file.name,
            origin: "creator",
          };
          const node = buildDefaultNode("picture", uid("cn"), x, y);
          node.title = title;
          node.body = "Dropped onto Canvas";
          node.assetId = assetId;
          const d = dispatchRef.current;
          if (d) {
            d({ type: "asset/create", asset });
            d({ type: "canvas/createNode", boardId: targetBoardId, node });
            d({ type: "canvas/selectNodes", boardId: targetBoardId, nodeIds: [node.id] });
          } else {
            setLocalBoard((b) => ({ ...b, nodes: [...(b.nodes ?? []), node] }));
            setLocalSelectedIds([node.id]);
          }
        });
      } else {
        const kind: CanvasNodeKind = file.type.startsWith("audio/") ? "audio" : "write";
        const node = buildDefaultNode(kind, uid("cn"), x, y);
        node.title = file.name;
        node.body = `Local file (${formatBytes(file.size)}) dropped onto Canvas.`;
        const d = dispatchRef.current;
        if (d) {
          d({ type: "canvas/createNode", boardId: targetBoardId, node });
          d({ type: "canvas/selectNodes", boardId: targetBoardId, nodeIds: [node.id] });
        } else {
          setLocalBoard((b) => ({ ...b, nodes: [...(b.nodes ?? []), node] }));
          setLocalSelectedIds([node.id]);
        }
      }
    });
  }

  const q = query.trim().toLowerCase();
  const skillQ = skillQuery.trim().toLowerCase();
  const skillList = (canvas.skills ?? []).filter(
    (sk) => !skillQ || `${sk.name} ${sk.desc}`.toLowerCase().includes(skillQ),
  );

  const videoState = pluginId === "ai-video-gen"
    ? evaluateVideoGenState(videoEngines, videoModelRef)
    : null;

  const runSelectedPlugin = async () => {
    if (!selNode || runningPlugin) return;
    setRunningPlugin(true);
    setPluginOutcome(null);
    const options =
      pluginId === "ai-video-gen"
        ? {
            apiKey: pluginKey,
            n: variants,
            video: {
              modelRef: videoModelRef,
              aspect: videoAspect,
              durationS: videoDurationS,
              costCapUsd: videoCostCapUsd,
              idempotencyKey: `video-${selNode.id}-${videoIdemSeq}`,
              confirmUnknownPrice: videoConfirmUnknownPrice,
              prompt: selNode.body,
              promptSourceNodeId: selNode.id,
            },
          }
        : { apiKey: pluginKey, n: variants };
    const outcome = await runCanvasPlugin(pluginId, selNode, options);
    setRunningPlugin(false);
    setPluginOutcome(outcome);
    if (pluginId === "ai-video-gen") setVideoIdemSeq((seq) => seq + 1);
    if (outcome.ok && outcome.nodes.length) {
      if (dispatchRef.current) {
        outcome.nodes.forEach((n) => {
          dispatchRef.current?.({ type: "canvas/createNode", boardId: boardIdRef.current, node: n });
        });
      } else {
        setLocalBoard((b) => ({ ...b, nodes: [...(b.nodes ?? []), ...outcome.nodes] }));
      }
    }
  };

  const changeZoom = (delta: number) => {
    setCtxMenu(null);
    const vp = viewportRef.current;
    commitViewport({ ...vp, zoom: hudZoom(vp.zoom, delta) });
  };
  const resetZoom = () => commitViewport({ ...viewportRef.current, zoom: 1 });
  const fit = () => {
    const stage = stageRef.current;
    if (!stage) {
      commitViewport({ zoom: 1, panX: 40, panY: 40 });
      return;
    }
    commitViewport(fitViewport(
      nodes,
      stage.clientWidth,
      stage.clientHeight,
      (n) => ({ w: nodeWidth(n as CanvasNode), h: nodeHeight(n as CanvasNode, measured) }),
    ));
  };

  const finishGesture = useCallback(() => {
    const op = dragOp.current;
    dragOp.current = null;
    stageRef.current?.classList.remove("panning", "wiring-active");
    setNodePreview(null);
    setFrameMovePreview(null);
    setFrameResizePreview(null);
    if (!op) return;
    const d = dispatchRef.current;
    const bid = boardIdRef.current;
    if (op.type === "pan") {
      const cur = viewportRef.current;
      setPan({ x: cur.panX, y: cur.panY });
      if (d) d({ type: "canvas/setViewport", boardId: bid, zoom: cur.zoom, panX: cur.panX, panY: cur.panY });
      return;
    }
    if (op.type === "nodes") {
      if (op.moved) {
        const last = nodesRef.current;
        const ids = op.ids.filter((id) => {
          const st = op.starts[id];
          const nd = last.find((n) => n.id === id);
          return st && nd && (nd.x !== st.x || nd.y !== st.y);
        });
        if (ids.length) {
          const firstId = ids[0];
          const st = op.starts[firstId];
          const nd = last.find((n) => n.id === firstId)!;
          const dx = nd.x - st.x;
          const dy = nd.y - st.y;
          if (d) {
            d({ type: "canvas/moveNodes", boardId: bid, nodeIds: ids, dx, dy });
          } else {
            const idSet = new Set(ids);
            setLocalBoard((b) => ({
              ...b,
              nodes: (b.nodes ?? []).map((n) => (idSet.has(n.id) && !n.locked ? { ...n, x: n.x + dx, y: n.y + dy } : n)),
            }));
          }
        }
      }
      return;
    }
    if (op.type === "frame") {
      const { dx, dy } = frameDeltaRef.current;
      if (dx !== 0 || dy !== 0) {
        if (d) {
          d({ type: "canvas/moveFrame", boardId: bid, frameId: op.frameId, dx, dy });
        } else {
          const rdx = Math.round(dx);
          const rdy = Math.round(dy);
          const inside = new Set(op.insideIds);
          setLocalBoard((b) => ({
            ...b,
            frames: (b.frames ?? []).map((f) => (f.id === op.frameId ? { ...f, x: f.x + rdx, y: f.y + rdy } : f)),
            nodes: (b.nodes ?? []).map((n) => (inside.has(n.id) ? { ...n, x: n.x + rdx, y: n.y + rdy } : n)),
          }));
        }
      }
      return;
    }
    if (op.type === "frame-resize") {
      const { dx, dy } = frameResizeDeltaRef.current;
      const vp = viewportRef.current;
      const sz = resizedFrameSize(op.origW, op.origH, dx, dy, vp.zoom);
      if (d) {
        d({ type: "canvas/resizeFrame", boardId: bid, frameId: op.frameId, ...sz });
      } else {
        setLocalBoard((b) => ({
          ...b,
          frames: (b.frames ?? []).map((f) => (f.id === op.frameId ? { ...f, ...sz } : f)),
        }));
      }
    }
  }, []);

  const onWheel = (e: ReactWheelEvent<HTMLDivElement>) => {
    const stage = stageRef.current;
    if (!stage) return;
    const target = e.target as HTMLElement;
    if (target.closest(".canvas-hud-top") || target.closest(".canvas-tool-rail")
      || target.closest(".canvas-skill-popover") || target.closest(".node-attached-composer")) return;
    e.preventDefault();
    setCtxMenu(null);
    const vp = viewportRef.current;
    if (e.ctrlKey || e.metaKey) {
      const rect = stage.getBoundingClientRect();
      const mx = e.clientX - rect.left, my = e.clientY - rect.top;
      const newZ = gestureZoom(vp.zoom, e.deltaY);
      const nextPan = gestureZoomPan(mx, my, vp.panX, vp.panY, newZ, vp.zoom);
      commitViewport({ zoom: newZ, ...nextPan });
    } else {
      commitViewport({ ...vp, panX: vp.panX - e.deltaX, panY: vp.panY - e.deltaY });
    }
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    const stage = stageRef.current;
    if (!stage) return;
    const target = e.target as HTMLElement;
    if (target.closest(".canvas-context-menu")) return;
    if (ctxMenuRef.current) setCtxMenu(null);
    if (target.closest(".canvas-hud-top") || target.closest(".canvas-tool-rail")
      || target.closest(".canvas-skill-popover") || target.closest(".canvas-empty-card")
      || target.closest("[data-node-float-ui]") || target.closest(".node-attached-composer")) return;

    const wireHit = target.closest("[data-select-wire]") as HTMLElement | null;
    if (wireHit) {
      e.preventDefault();
      e.stopPropagation();
      const wireId = wireHit.dataset.selectWire ?? "";
      setSelectedWireId(activeWireRef.current === wireId ? "" : wireId);
      return;
    }

    const vp = viewportRef.current;
    const portOut = target.closest("[data-port-out]") as HTMLElement | null;
    if (portOut) {
      e.preventDefault();
      e.stopPropagation();
      stage.classList.add("wiring-active");
      dragOp.current = { type: "wire", fromId: portOut.dataset.portOut ?? "" };
      return;
    }
    const frameResize = target.closest("[data-frame-resize]") as HTMLElement | null;
    if (frameResize) {
      e.preventDefault();
      e.stopPropagation();
      frameResizeDeltaRef.current = { dx: 0, dy: 0 };
      const fid = frameResize.dataset.frameResize ?? "";
      const fr = boardRef.current.frames?.find((f) => f.id === fid);
      if (fr) {
        selectFrame(fr.id);
        dragOp.current = { type: "frame-resize", frameId: fr.id, startX: e.clientX, startY: e.clientY, origW: fr.w, origH: fr.h };
      }
      return;
    }
    const frameDrag = target.closest("[data-frame-drag]") as HTMLElement | null;
    if (frameDrag && !target.closest("button") && !target.closest("input")) {
      frameDeltaRef.current = { dx: 0, dy: 0 };
      const fr = boardRef.current.frames?.find((f) => f.id === frameDrag.dataset.frameDrag);
      if (fr) {
        selectFrame(fr.id);
        const starts: Record<string, { x: number; y: number }> = { [fr.id]: { x: fr.x, y: fr.y } };
        const insideIds = nodesRef.current.filter((n) => frameContainsOrigin(n, fr)).map((n) => n.id);
        insideIds.forEach((nid) => {
          const nd = nodesRef.current.find((n) => n.id === nid);
          if (nd) starts[nid] = { x: nd.x, y: nd.y };
        });
        dragOp.current = { type: "frame", frameId: fr.id, startX: e.clientX, startY: e.clientY, starts, insideIds };
      }
      return;
    }
    const nodeEl = target.closest("[data-node-id]") as HTMLElement | null;
    if (nodeEl && !target.closest("button") && !target.closest("input") && !target.closest("textarea")) {
      const nid = nodeEl.dataset.nodeId ?? "";
      let sel = selectedIdsRef.current;
      if (e.shiftKey) sel = sel.includes(nid) ? sel.filter((x) => x !== nid) : [...sel, nid];
      else if (!sel.includes(nid)) sel = [nid];
      selectNodes(sel);
      const starts: Record<string, { x: number; y: number }> = {};
      sel.forEach((id) => {
        const nd = nodesRef.current.find((n) => n.id === id);
        if (nd) starts[id] = { x: nd.x, y: nd.y };
      });
      dragOp.current = { type: "nodes", startX: e.clientX, startY: e.clientY, starts, ids: sel, moved: false };
      return;
    }
    if (toolRef.current === "hand" || spaceHeld.current || e.button === 1) {
      stage.classList.add("panning");
      dragOp.current = { type: "pan", startX: e.clientX, startY: e.clientY, origPanX: vp.panX, origPanY: vp.panY };
    } else if (e.button === 0) {
      const rect = stage.getBoundingClientRect();
      dragOp.current = { type: "marquee", startX: e.clientX - rect.left, startY: e.clientY - rect.top, left: rect.left, top: rect.top, moved: false };
    }
  };

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const op = dragOp.current;
      if (!op) return;
      const vp = viewportRef.current;
      const snap = snapToGridRef.current;
      if (op.type === "pan") {
        const nx = op.origPanX + (e.clientX - op.startX);
        const ny = op.origPanY + (e.clientY - op.startY);
        viewportRef.current = { ...vp, panX: nx, panY: ny };
        const stage = stageRef.current;
        if (stage) {
          stage.style.setProperty("--cv-pan-x", `${nx}px`);
          stage.style.setProperty("--cv-pan-y", `${ny}px`);
        }
      } else if (op.type === "nodes") {
        const dx = (e.clientX - op.startX) / vp.zoom;
        const dy = (e.clientY - op.startY) / vp.zoom;
        if (Math.abs(dx) > 2 || Math.abs(dy) > 2) op.moved = true;
        if (!op.moved) return;
        const nextPreview: Record<string, { x: number; y: number }> = {};
        nodesRef.current.forEach((n) => {
          const st = op.starts[n.id];
          if (!st || n.locked) return;
          nextPreview[n.id] = {
            x: snap ? Math.round((st.x + dx) / 20) * 20 : Math.round(st.x + dx),
            y: snap ? Math.round((st.y + dy) / 20) * 20 : Math.round(st.y + dy),
          };
        });
        setNodePreview(nextPreview);
      } else if (op.type === "frame") {
        const dx = (e.clientX - op.startX) / vp.zoom;
        const dy = (e.clientY - op.startY) / vp.zoom;
        frameDeltaRef.current = { dx, dy };
        const nextPreview: Record<string, { x: number; y: number }> = {};
        op.insideIds.forEach((nid) => {
          const st = op.starts[nid];
          if (st) nextPreview[nid] = { x: Math.round(st.x + dx), y: Math.round(st.y + dy) };
        });
        setNodePreview(nextPreview);
        setFrameMovePreview({ frameId: op.frameId, dx: Math.round(dx), dy: Math.round(dy) });
      } else if (op.type === "frame-resize") {
        frameResizeDeltaRef.current = { dx: e.clientX - op.startX, dy: e.clientY - op.startY };
        const sz = resizedFrameSize(op.origW, op.origH, e.clientX - op.startX, e.clientY - op.startY, vp.zoom);
        setFrameResizePreview({ frameId: op.frameId, ...sz });
        if (!hasProviderRef.current) {
          setLocalBoard((b) => ({
            ...b,
            frames: (b.frames ?? []).map((f) => (f.id === op.frameId ? { ...f, ...sz } : f)),
          }));
        }
      } else if (op.type === "marquee") {
        const cx = e.clientX - op.left;
        const cy = e.clientY - op.top;
        if (Math.abs(cx - op.startX) > 4 || Math.abs(cy - op.startY) > 4) op.moved = true;
        if (op.moved) {
          setMarquee({
            left: Math.min(op.startX, cx),
            top: Math.min(op.startY, cy),
            width: Math.abs(cx - op.startX),
            height: Math.abs(cy - op.startY),
          });
        }
      }
    };

    const onUp = (e: PointerEvent) => {
      const op = dragOp.current;
      if (!op) return;
      const vp = viewportRef.current;
      if (op.type === "pan") {
        const stage = stageRef.current;
        const nx = op.origPanX + (e.clientX - op.startX);
        const ny = op.origPanY + (e.clientY - op.startY);
        stage?.classList.remove("panning");
        dragOp.current = null;
        if (!Number.isNaN(nx) && (nx !== op.origPanX || ny !== op.origPanY)) {
          if (dispatchRef.current) {
            dispatchRef.current({ type: "canvas/setViewport", boardId: boardIdRef.current, zoom: vp.zoom, panX: nx, panY: ny });
          } else {
            setLocalBoard((b) => ({ ...b, zoom: vp.zoom, panX: nx, panY: ny }));
          }
          setPan({ x: nx, y: ny });
          viewportRef.current = { ...vp, panX: nx, panY: ny };
        } else {
          setPan({ x: vp.panX, y: vp.panY });
        }
        return;
      }
      if (op.type === "wire") {
        dragOp.current = null;
        stageRef.current?.classList.remove("wiring-active");
        const el = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
        const targetPort = el?.closest("[data-port-in]") as HTMLElement | null;
        const targetNode = targetPort ?? (el?.closest("[data-node-id]") as HTMLElement | null);
        const toId = targetPort?.dataset.portIn ?? targetNode?.dataset.nodeId ?? "";
        const d = dispatchRef.current;
        if (toId && toId !== op.fromId && d) {
          d({ type: "canvas/addWire", boardId: boardIdRef.current, wireId: uid("w"), from: op.fromId, to: toId });
        } else if (!d && toId && toId !== op.fromId) {
          setLocalBoard((b) => {
            if ((b.wires ?? []).some((w) => w.from === op.fromId && w.to === toId)) return b;
            return { ...b, wires: [...(b.wires ?? []), { id: uid("w"), from: op.fromId, to: toId }] };
          });
        }
        return;
      }
      if (op.type === "marquee") {
        dragOp.current = null;
        setMarquee(null);
        if (op.moved) {
          const cx = e.clientX - op.left;
          const cy = e.clientY - op.top;
          const wx1 = (Math.min(op.startX, cx) - vp.panX) / vp.zoom;
          const wy1 = (Math.min(op.startY, cy) - vp.panY) / vp.zoom;
          const wx2 = (Math.max(op.startX, cx) - vp.panX) / vp.zoom;
          const wy2 = (Math.max(op.startY, cy) - vp.panY) / vp.zoom;
          const hit = nodesRef.current.filter((n) => {
            const w = nodeWidth(n);
            const h = nodeHeight(n, measured);
            return n.x + w >= wx1 && n.x <= wx2 && n.y + h >= wy1 && n.y <= wy2;
          }).map((n) => n.id);
          selectNodes(hit);
          if (hit.length === 0) {
            selectFrame("");
            setSelectedWireId("");
          }
        } else {
          selectNodes([]);
          selectFrame("");
          setSelectedWireId("");
        }
        return;
      }
      finishGesture();
    };

    const onOutsidePointerDown = (e: MouseEvent) => {
      if (!ctxMenuRef.current) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest?.(".canvas-context-menu")) return;
      setCtxMenu(null);
    };

    const onCancel = () => finishGesture();
    const onBlur = () => { spaceHeld.current = false; finishGesture(); };

    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target;
      const typing = isTypingTarget(target);

      if (e.key === "Escape") {
        if (openDialogRef.current || accountFlyoutOpenRef.current) return;
        if (ctxMenuRef.current) {
          setCtxMenu(null);
          e.preventDefault();
          return;
        }
        if (dragOp.current) {
          finishGesture();
          e.preventDefault();
          return;
        }
        if (deleteBoardArmedRef.current) {
          setDeleteBoardArmed(false);
          e.preventDefault();
          return;
        }
        if (typing) return;
        if (skillOpenRef.current) {
          setSkillOpen(false);
          e.preventDefault();
          return;
        }
        if (activeWireRef.current) {
          setSelectedWireId("");
          e.preventDefault();
          return;
        }
        return;
      }

      if (typing) return;
      if (openDialogRef.current) return;
      if (dragOp.current) return;

      if (e.code === "Space") {
        spaceHeld.current = true;
        e.preventDefault();
        return;
      }
      if (!e.metaKey && !e.ctrlKey && (e.key === "v" || e.key === "V")) {
        setTool("select");
        return;
      }
      if (!e.metaKey && !e.ctrlKey && (e.key === "h" || e.key === "H")) {
        setTool("hand");
        return;
      }

      if (hasProviderRef.current && activeNavRef.current !== "canvas") return;

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "a") {
        e.preventDefault();
        const allIds = nodesRef.current.map((n) => n.id);
        selectNodes(allIds);
        selectFrame("");
        setSelectedWireId("");
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "d") {
        e.preventDefault();
        duplicateSelectedNodes();
        return;
      }
      if (e.key === "Delete" || e.key === "Backspace") {
        if (activeWireRef.current) {
          e.preventDefault();
          deleteWireById(activeWireRef.current);
          return;
        }
        if (selectedIdsRef.current.length > 0) {
          e.preventDefault();
          deleteNodeIds([...selectedIdsRef.current]);
          return;
        }
        if (selectedFrameIdRef.current) {
          e.preventDefault();
          deleteFrameById(selectedFrameIdRef.current);
          return;
        }
        return;
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") spaceHeld.current = false;
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("mousedown", onOutsidePointerDown);
    window.addEventListener("blur", onBlur);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("mousedown", onOutsidePointerDown);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [
    finishGesture,
    measured,
    selectNodes,
    selectFrame,
    setSelectedWireId,
    setSkillOpen,
    setTool,
    duplicateSelectedNodes,
    deleteWireById,
    deleteNodeIds,
    deleteFrameById,
  ]);

  const onContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (target.closest(".canvas-hud-top") || target.closest(".canvas-tool-rail")) return;
    e.preventDefault();
    const stage = stageRef.current;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    const vp = viewportRef.current;
    const worldX = (e.clientX - rect.left - vp.panX) / vp.zoom;
    const worldY = (e.clientY - rect.top - vp.panY) / vp.zoom;
    const nodeEl = target.closest("[data-node-id]") as HTMLElement | null;
    stage.removeAttribute("data-context-node-world");
    stage.removeAttribute("data-context-blank");
    if (nodeEl) {
      stage.setAttribute("data-context-node-world", `${Math.round(worldX)},${Math.round(worldY)}`);
      setCtxMenu({ x: e.clientX, y: e.clientY, nodeId: nodeEl.dataset.nodeId ?? "", worldX, worldY });
    } else {
      stage.setAttribute("data-context-blank", "true");
      setCtxMenu({ x: e.clientX, y: e.clientY, nodeId: "", worldX, worldY });
    }
  };

  const onDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (target.closest("[data-node-id]") || target.closest(".canvas-hud-top")
      || target.closest(".canvas-tool-rail") || target.closest(".canvas-empty-card")
      || target.closest(".node-attached-composer") || target.closest(".canvas-skill-popover")
      || target.closest(".canvas-context-menu")) return;
    const stage = stageRef.current;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    const vp = viewportRef.current;
    const at = newNodeAt(e.clientX, e.clientY, rect.left, rect.top, vp.panX, vp.panY, vp.zoom, snapToGrid);
    const node: CanvasNode = {
      id: uid("cn"),
      kind: "write",
      title: "Draft v1",
      x: at.x,
      y: at.y,
      w: 280,
      locked: false,
      version: "v1",
      body: "",
      locks: [],
    };
    createCanvasNode(node, false);
  };

  const handleCtxAddNode = (kind: CanvasNodeKind) => {
    if (!ctxMenu) return;
    const round = (v: number) => (snapToGridRef.current ? Math.round(v / 20) * 20 : Math.round(v));
    const node = buildDefaultNode(kind, uid("cn"), round(ctxMenu.worldX - 130), round(ctxMenu.worldY - 70));
    createCanvasNode(node, true);
    setCtxMenu(null);
  };

  // Minimap geometry.
  let mini: {
    rects: { x: number; y: number; w: number; h: number; mem: boolean }[];
    view: { x: number; y: number; w: number; h: number };
    scale: number;
    ox: number;
    oy: number;
  } | null = null;
  if (nodes.length) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    nodes.forEach((n) => {
      minX = Math.min(minX, n.x); minY = Math.min(minY, n.y);
      maxX = Math.max(maxX, n.x + nodeWidth(n)); maxY = Math.max(maxY, n.y + nodeHeight(n, measured));
    });
    const pad = 80; minX -= pad; minY -= pad; maxX += pad; maxY += pad;
    const spanX = Math.max(400, maxX - minX), spanY = Math.max(260, maxY - minY);
    const scale = Math.min(156 / spanX, 100 / spanY);
    const ox = 6 - minX * scale, oy = 6 - minY * scale;
    const sw = stageRef.current?.clientWidth ?? 800, sh = stageRef.current?.clientHeight ?? 600;
    mini = {
      rects: nodes.map((n) => ({
        x: n.x * scale + ox,
        y: n.y * scale + oy,
        w: Math.max(8, nodeWidth(n) * scale),
        h: Math.max(6, nodeHeight(n, measured) * scale),
        mem: n.kind === "memory",
      })),
      view: { x: (-pan.x / zoom) * scale + ox, y: (-pan.y / zoom) * scale + oy, w: (sw / zoom) * scale, h: (sh / zoom) * scale },
      scale,
      ox,
      oy,
    };
  }

  const meta = selNode ? KIND_META[selNode.kind] ?? FALLBACK_META : null;
  const composerTop = selNode ? selNode.y + nodeHeight(selNode, measured) + 14 : 0;
  const isBoundWriteNode = Boolean(
    selNode && effectiveNodeForm(selNode) === "text" && !isMediaForm(selNode.form) && selDraftId,
  );

  const ctxLeft = ctxMenu
    ? Math.max(0, Math.min((typeof window !== "undefined" ? window.innerWidth : 1200) - 210, ctxMenu.x))
    : 0;
  const ctxTop = ctxMenu
    ? Math.max(0, Math.min((typeof window !== "undefined" ? window.innerHeight : 800) - 240, ctxMenu.y))
    : 0;

  const populated = (
    <div className={`canvas-shell${inspectorOpen ? "" : " inspector-collapsed"}`}>
      <div
        ref={stageRef}
        className={`canvas-stage${tool === "hand" ? " hand-tool" : ""}${isDragOver ? " drag-over" : ""}`}
        data-testid="canvas-stage"
        style={{ "--cv-pan-x": px(pan.x), "--cv-pan-y": px(pan.y), "--cv-zoom": zoom, "--cv-grid": px(Math.max(10, 24 * zoom)) } as CSSProperties}
        onWheel={onWheel}
        onPointerDown={onPointerDown}
        onContextMenu={onContextMenu}
        onDoubleClick={onDoubleClick}
        onDragEnter={handleStageDragEnter}
        onDragOver={handleStageDragOver}
        onDragLeave={handleStageDragLeave}
        onDrop={handleStageDrop}
        onClick={(e) => {
          if (e.target === e.currentTarget) {
            selectNodes([]);
            selectFrame("");
            setSelectedWireId("");
          }
        }}
      >
        <div className="canvas-hud-top" data-testid="canvas-hud">
          <div className="canvas-hud-scroll">
            <div className="canvas-hud-pill">
              <DarkSelect
                className="select hud-board-select"
                aria-label="Canvas board"
                value={board.id}
                onChange={(e) => switchBoard(e.target.value)}
              >
                {visibleBoards.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
              </DarkSelect>
              <button type="button" className="pill-btn pill-light pill-sm" onClick={openRenameBoard}>Rename</button>
              <button type="button" className="pill-btn pill-light pill-sm" onClick={createNewBoard}>+ Board</button>
              {visibleBoards.length > 1 ? (
                <button
                  type="button"
                  className="pill-btn pill-danger pill-sm"
                  data-testid="canvasDeleteBoardBtn"
                  onClick={handleDeleteBoard}
                >
                  {deleteBoardArmed ? "Del?" : "Delete"}
                </button>
              ) : null}
              <input className="input hud-search" type="search" value={query} placeholder="Filter nodes..." onChange={(e) => setQuery(e.target.value)} aria-label="Filter nodes" />
            </div>
            {renamingBoard ? (
              <div className="canvas-hud-pill" data-testid="canvasRenameRow">
                <input
                  ref={renameInputRef}
                  id="canvasBoardRenameInput"
                  className="input hud-search"
                  type="text"
                  value={renameDraft}
                  aria-label="Board name"
                  onChange={(e) => setRenameDraft(e.target.value)}
                  onKeyDown={(e: ReactKeyboardEvent<HTMLInputElement>) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      saveRenameBoard();
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      e.stopPropagation();
                      setRenamingBoard(false);
                    }
                  }}
                />
                <button
                  type="button"
                  id="canvasSaveBoardNameBtn"
                  className="pill-btn pill-dark pill-sm"
                  onClick={saveRenameBoard}
                >
                  Save
                </button>
              </div>
            ) : null}
            <div className="canvas-hud-pill">
              {selectedIds.length > 1 ? (
                <>
                  <button type="button" className="pill-btn pill-light pill-sm" data-testid="canvasWrapFrameBtn" onClick={wrapSelectionInFrame}>Wrap Frame</button>
                  <button type="button" className="pill-btn pill-light pill-sm" data-testid="canvasDuplicateBtn" onClick={duplicateSelectedNodes}>Duplicate</button>
                </>
              ) : null}
              {activeWire ? (
                <button type="button" className="pill-btn pill-danger pill-sm" data-testid="canvasDisconnectWireBtn" onClick={() => deleteWireById(activeWire)}>Disconnect Wire</button>
              ) : null}
              <button type="button" className="pill-btn pill-light pill-sm" onClick={() => applyLayout("left")}>Align</button>
              <button type="button" className="pill-btn pill-light pill-sm" onClick={() => applyLayout("tidy")}>Tidy</button>
              <button type="button" className={`pill-btn ${snapToGrid ? "pill-sky" : "pill-light"} pill-sm`} onClick={toggleSnap}>Snap</button>
              <button type="button" className="pill-btn pill-light pill-sm" onClick={() => changeZoom(-0.15)} aria-label="Zoom out">-</button>
              <button type="button" className="hud-zoom-badge" title="Reset to 100%" onClick={resetZoom}>{Math.round(zoom * 100)}%</button>
              <button type="button" className="pill-btn pill-light pill-sm" onClick={() => changeZoom(0.15)} aria-label="Zoom in">+</button>
              <button type="button" className="pill-btn pill-light pill-sm" onClick={fit}>Fit</button>
              <button type="button" className="pill-btn pill-sky pill-sm" data-testid="canvasDropLibBtn" onClick={openCanvasPicker}>+ Library</button>
            </div>
          </div>
          <div className="canvas-hud-pill canvas-hud-pin">
            <button type="button" className="pill-btn pill-dark pill-sm" data-testid="canvasToggleInspBtn" onClick={() => setInspectorOpen((v) => !v)}>{inspectorOpen ? "Hide Panel" : "Inspector"}</button>
          </div>
        </div>

        <div className="canvas-tool-rail" data-testid="canvas-tool-rail">
          <span className="canvas-rail-grip" title="Drag to move" aria-hidden="true"><RailGrip /></span>
          <button type="button" className={`canvas-tool-btn${tool === "select" ? " active" : ""}`} data-testid="canvas-tool-0" title="Select (V)" onClick={() => setTool("select")}><UiIcon name="cursor" size={15} /></button>
          <button type="button" className={`canvas-tool-btn${tool === "hand" ? " active" : ""}`} data-testid="canvas-tool-1" title="Hand Pan (H)" onClick={() => setTool("hand")}><UiIcon name="hand" size={15} /></button>
          <button type="button" className="canvas-tool-btn" data-testid="canvas-tool-2" title="Add Frame" onClick={addFrame}><UiIcon name="frame" size={15} /></button>
          <div className="canvas-tool-sep"></div>
          {ADD_TOOLS.map((t, i) => (
            <button
              type="button"
              key={t.kind}
              className="canvas-tool-btn"
              data-testid={`canvas-tool-${i + 3}`}
              title={`Add ${typeLabel(t.kind)} node`}
              onClick={() => addNodeAtCenter(t.kind)}
            >
              <UiIcon name={t.icon} size={15} />
            </button>
          ))}
          <div className="canvas-tool-sep"></div>
          <button type="button" className={`canvas-tool-btn skill-accent${skillOpen ? " active" : ""}`} data-testid="canvas-tool-9" title="Skill Marketplace" onClick={() => setSkillOpen(!skillOpen)}><UiIcon name="sparkles" size={15} /></button>
          {skillOpen ? (
            <div className="canvas-skill-popover" data-testid="canvasSkillPopover">
              <div className="od-row skill-pop-head"><strong className="skill-pop-title"><UiIcon name="sparkles" size={13} /> Skill Marketplace</strong><button type="button" className="pill-btn pill-light pill-sm skill-pop-close" aria-label="Close" onClick={() => setSkillOpen(false)}>×</button></div>
              <input className="input skill-pop-search" type="search" placeholder="Search craft & check skills..." aria-label="Search skills" data-testid="canvasSkillSearchInput" value={skillQuery} onChange={(e) => setSkillQuery(e.target.value)} />
              <div className="od-stack skill-pop-list">
                {skillList.map((sk) => (
                  <div key={sk.id} className="card-subtle od-row skill-pop-row" data-testid={`canvasSkillRow-${sk.id}`}>
                    <div><strong className="skill-pop-name">{sk.name}</strong><div className="skill-pop-desc">{sk.desc}</div></div>
                    <button
                      type="button"
                      className={`pill-btn pill-sm skill-pop-toggle ${sk.enabled ? "pill-dark" : "pill-light"}`}
                      data-testid={`canvasSkillToggle-${sk.id}`}
                      onClick={() => dispatch?.({ type: "canvas/toggleSkill", skillId: sk.id })}
                    >
                      {sk.enabled ? "Active" : "Enable"}
                    </button>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>

        <div className="canvas-world" ref={worldRef}>
          {frames.map((f) => {
            const isFrameSel = selectedFrameId === f.id;
            return (
              <div
                key={f.id}
                className={`canvas-frame frame-${f.tint}${isFrameSel ? " selected" : ""}`}
                data-frame-id={f.id}
                style={{ left: px(f.x), top: px(f.y), width: px(f.w), height: px(f.h) }}
              >
                <div className="canvas-frame-header" data-frame-drag={f.id}>
                  <span className="frame-title">{f.title}</span>
                  <div className="od-cluster frame-tools">
                    {isFrameSel ? (
                      <>
                        {FRAME_TINTS.map((tint) => (
                          <button
                            key={tint}
                            type="button"
                            className={`pill-btn pill-sm ${f.tint === tint ? "pill-dark" : "pill-light"}`}
                            onClick={() => updateFramePatch(f.id, { tint })}
                          >
                            {tint[0].toUpperCase() + tint.slice(1)}
                          </button>
                        ))}
                        <button
                          type="button"
                          className="pill-btn pill-danger pill-sm"
                          aria-label="Delete frame"
                          onClick={() => deleteFrameById(f.id)}
                        >
                          ×
                        </button>
                      </>
                    ) : (
                      <span className="frame-section-label">Section</span>
                    )}
                  </div>
                </div>
                <div className="canvas-frame-resize" data-frame-resize={f.id} aria-hidden="true">↘</div>
              </div>
            );
          })}
          <svg className="canvas-wires" data-testid="canvas-wires">
            <defs>
              <marker id="wireArrowSky" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0,1 L7,4 L0,7 Z" style={{ fill: "var(--wire-base)" }} /></marker>
              <marker id="wireArrowGreen" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0,1 L7,4 L0,7 Z" style={{ fill: "var(--wire-lock)" }} /></marker>
              <marker id="wireArrowDark" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0,1 L7,4 L0,7 Z" style={{ fill: "var(--wire-live)" }} /></marker>
            </defs>
            {wires.map((w) => {
              const from = nodes.find((n) => n.id === w.from);
              const to = nodes.find((n) => n.id === w.to);
              if (!from || !to) return null;
              const x1 = from.x + nodeWidth(from), y1 = from.y + nodeHeight(from, measured) / 2;
              const x2 = to.x, y2 = to.y + nodeHeight(to, measured) / 2;
              const dx = Math.max(55, Math.abs(x2 - x1) * 0.45);
              const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
              const isMem = from.kind === "memory";
              const isSel = activeWire === w.id;
              const mx = (x1 + x2) / 2;
              const my = (y1 + y2) / 2 - 8;
              const label = isSel ? wirePillLabel(from, to) : "";
              const pillW = Math.max(56, label.length * 6.8 + 16);
              return (
                <g key={w.id} data-wire-id={w.id} data-testid={`canvas-wire-${w.id}`}>
                  <path
                    className="wire-hit"
                    data-select-wire={w.id}
                    d={d}
                    fill="none"
                    stroke="transparent"
                    strokeWidth={14}
                  />
                  <path
                    className="wire-line"
                    d={d}
                    fill="none"
                    style={{
                      stroke: isSel ? "var(--wire-live)" : isMem ? "var(--wire-lock)" : "var(--wire-base)",
                      strokeWidth: isSel ? 3 : isMem ? 2 : 2.2,
                    }}
                    strokeDasharray={!isSel && isMem ? "4 5" : undefined}
                    markerEnd={isSel ? "url(#wireArrowDark)" : isMem ? "url(#wireArrowGreen)" : "url(#wireArrowSky)"}
                  />
                  {isSel ? (
                    <g pointerEvents="none" data-testid={`canvas-wire-label-${w.id}`}>
                      <rect
                        className="canvas-wire-pill"
                        x={mx - pillW / 2}
                        y={my - 10}
                        width={pillW}
                        height={18}
                        rx={9}
                      />
                      <text className="canvas-wire-label" x={mx} y={my + 2.5} textAnchor="middle">{label}</text>
                    </g>
                  ) : null}
                </g>
              );
            })}
          </svg>
          {nodes.map((n) => {
            const isSel = selectedIds.includes(n.id);
            const dimmed = q && !`${n.title} ${n.body} ${n.kind}`.toLowerCase().includes(q);
            const previewSrc = n.kind === "picture" ? resolvePicturePreview(n, library) : "";
            return (
              <div
                key={n.id}
                className={`canvas-node${isSel ? " selected" : ""}${n.locked ? " locked-recipe" : ""}`}
                data-node-id={n.id}
                data-source-node-id={n.source_node_id}
                data-testid={`canvas-node-${n.id}`}
                data-selected={isSel ? "true" : "false"}
                style={{ left: px(n.x), top: px(n.y), width: px(nodeWidth(n)), opacity: dimmed ? 0.25 : undefined }}
                onClick={(e) => {
                  e.stopPropagation();
                  if (e.shiftKey) return;
                  if (!selectedIds.includes(n.id)) selectNodes([n.id]);
                }}
              >
                <div className="node-port in" data-port-in={n.id} aria-hidden="true"></div>
                <div className="node-port out" data-port-out={n.id} aria-hidden="true"></div>
                <div className="od-row node-head">
                  <div className="od-cluster node-badges">
                    <span className={`badge-pill ${KIND_BADGE[n.kind] ?? "badge-neutral"}`}>{typeLabel(n.kind)}</span>
                    <span className="node-version">{n.version || "v1"}</span>
                    {genInFlight && genTargetNodeId === n.id ? (
                      <span className="badge-pill badge-sky" data-testid={`canvasNodeGenBadge-${n.id}`}>
                        {thinkingStatusLabel(genPhase, Boolean(genThinking), Boolean(genStream))}
                      </span>
                    ) : null}
                  </div>
                  <button type="button" className="pill-btn pill-light pill-sm node-lock-btn" aria-label={n.locked ? "Locked" : "Lock"} data-testid={`canvasNodeLock-${n.id}`} onClick={() => toggleNodeLock(n.id)}><UiIcon name={n.locked ? "lock" : "unlock"} size={11} /></button>
                </div>
                <div className="canvas-node-title" data-testid={`canvas-node-title-${n.id}`}>{n.title}</div>
                <NodeBody node={n} previewSrc={previewSrc} />
                {genInFlight && genTargetNodeId === n.id && (genStream || genThinking) ? (
                  <div className="canvas-node-gen-preview" data-testid={`canvasNodeGenPreview-${n.id}`}>
                    {genStream ? genStream.slice(-180) : genThinking.slice(-140)}
                  </div>
                ) : null}
                {n.locks.length ? (
                  <div className="od-cluster node-locks">
                    {n.locks.map((l, idx) => <span key={`${l}-${idx}`} className="badge-pill badge-neutral node-lock-pill">{l}</span>)}
                  </div>
                ) : null}
              </div>
            );
          })}

          {selNode && meta ? (() => {
            const nodeCanGenerate = canSwitchNodeForm(selNode.kind);
            const nodeHasContent = Boolean(selNode.body?.trim() || selNode.artifacts?.length);
            const floatAction = nodeHasContent ? "refine" : "generate";
            return (
            <>
              <div className="node-float-toolbar" data-node-float-ui="1" style={{ left: px(selNode.x), top: px(Math.max(-52, selNode.y - 46)) }}>
                <button
                  type="button"
                  className="pill-btn pill-dark pill-sm float-act"
                  data-testid="canvasFloatAct"
                  title={nodeCanGenerate ? (floatAction === "refine" ? "Refine this node with AI" : "Generate content for this node") : `${typeLabel(selNode.kind)} nodes are read-only context`}
                  onClick={() => runNodeGeneration(floatAction)}
                >
                  <UiIcon name="sparkles" size={11} /> {nodeHasContent ? "Refine" : meta.act}
                </button>
                <button type="button" className="pill-btn pill-sky pill-sm float-pill" data-testid="canvasFloatChain" onClick={() => chainNext()}>Chain ›</button>
                <button type="button" className="pill-btn pill-light pill-sm float-pill" data-testid="canvasNodeFork" data-canvas-fork onClick={() => forkNode()}>Fork</button>
                <button type="button" className="pill-btn pill-light pill-sm float-pill" data-testid="canvasFloatLock" onClick={() => toggleNodeLock(selNode.id)}>{selNode.locked ? "Locked" : "Lock"}</button>
                <button type="button" className="pill-btn pill-outline pill-sm float-pill" data-testid="canvasFloatStudio" onClick={() => sendClusterToStudio()}>Studio</button>
                <button type="button" className="pill-btn pill-danger pill-sm float-delete" data-testid="canvasFloatDelete" aria-label="Delete node" onClick={deleteSelectedNodes}>×</button>
              </div>
              <div className="node-attached-composer" style={{ left: px(selNode.x), top: px(composerTop) }}>
                <div className="od-row composer-head">
                  <strong className="composer-head-title"><UiIcon name="sparkles" size={12} /> Craft "{selNode.title}"</strong>
                  <span className="badge-pill badge-neutral composer-head-badge">{selNode.version || "v1"} · {contextNodes.length} ctx</span>
                </div>
                <div className="node-preset-row">
                  {meta.presets.map((p) => (
                    <button type="button" key={p} className={`node-preset-pill${preset === p ? " active" : ""}`} onClick={() => setPreset(p)}>{p}</button>
                  ))}
                </div>
                <div className="od-cluster composer-refs">
                  {nodes.filter((n) => n.id !== selNode.id && n.kind !== "compliance").slice(0, 4).map((n) => (
                    <button
                      type="button"
                      key={n.id}
                      className="kbd-chip composer-ref"
                      data-testid={`composer-ref-${n.id}`}
                      onClick={() => {
                        setComposerPrompt((prev) => `${prev} @${n.title}`.trim() + " ");
                        const prevRefs = selNode.referencedNodeIds ?? [];
                        if (!prevRefs.includes(n.id)) {
                          patchNode(selNode.id, { referencedNodeIds: [...prevRefs, n.id] });
                        }
                        if (board?.id) {
                          dispatchRef.current?.({
                            type: "canvas/addWire",
                            boardId: board.id,
                            wireId: uid("w"),
                            from: n.id,
                            to: selNode.id,
                          });
                        }
                        composerPromptRef.current?.focus();
                      }}
                    >
                      @{n.title.slice(0, 14)}
                    </button>
                  ))}
                </div>
                <textarea ref={composerPromptRef} className="textarea composer-prompt" rows={2} data-testid="canvasComposerPrompt" value={composerPrompt} onChange={(e) => setComposerPrompt(e.target.value)} placeholder={`Describe changes for this ${selNode.kind} node (type @ or click preset above)...`}></textarea>
                {isBoundWriteNode && selDraftId ? (
                  <div className="od-stack" style={{ gap: "4px" }}>
                    <textarea
                      className="textarea"
                      rows={3}
                      data-testid="canvasNodeDraftBody"
                      readOnly={nodeReadOnly}
                      value={nodeBodyDraft}
                      onChange={(e) => {
                        nodeDirtyRef.current = true;
                        setNodeBodyDraft(e.target.value);
                      }}
                    />
                    {nodeDraftConflict ? (
                      <div className="od-cluster" data-testid="canvasDraftConflict" style={{ fontSize: "11px", gap: "6px" }}>
                        <span>Draft was updated elsewhere</span>
                        <button
                          type="button"
                          className="pill-btn pill-light pill-sm"
                          data-testid="canvasConflictLoadLatest"
                          onClick={() => {
                            void readSyncedDraft(selDraftId).then((rec) => {
                              nodeDirtyRef.current = false;
                              setNodeBodyDraft(rec.text);
                              setNodeUpdatedAt(rec.updated_at);
                              setNodeDraftConflict(false);
                              patchNode(selNode.id, { body: rec.text });
                            }).catch(() => {});
                          }}
                        >
                          Load latest
                        </button>
                        <button
                          type="button"
                          className="pill-btn pill-dark pill-sm"
                          data-testid="canvasConflictOverwrite"
                          onClick={() => {
                            void overwriteSyncedDraft(selDraftId, nodeBodyDraft).then((saved) => {
                              nodeDirtyRef.current = false;
                              setNodeUpdatedAt(saved.updated_at);
                              setNodeDraftConflict(false);
                              patchNode(selNode.id, { body: saved.text });
                            }).catch(() => {});
                          }}
                        >
                          Overwrite
                        </button>
                      </div>
                    ) : null}
                    <div className="od-row" style={{ justifyContent: "flex-end" }}>
                      <button
                        type="button"
                        className="pill-btn pill-light pill-sm"
                        data-testid="canvasNodeSaveDraftBtn"
                        disabled={nodeReadOnly}
                        onClick={() => { void saveNodeDraft(); }}
                      >
                        Save Draft
                      </button>
                    </div>
                  </div>
                ) : null}
                {noEngineNotice ? (
                  <div className="od-cluster" data-testid="canvasNoEngineNotice" style={{ fontSize: "11px", gap: "6px" }}>
                    <span>No writing engine configured</span>
                    <button
                      type="button"
                      className="pill-btn pill-light pill-sm"
                      data-testid="canvasGoSettingsBtn"
                      onClick={() => {
                        dispatch?.({ type: "settings/setSection", section: "models", providerTab: "local-cli" });
                        dispatch?.({ type: "nav/set", nav: "settings" });
                        navigateTo("settings");
                      }}
                    >
                      Open Settings
                    </button>
                  </div>
                ) : null}
                <div className="od-row" data-testid="canvasGenStatus" style={{ fontSize: "11px", color: "var(--ink-muted)", minHeight: "14px" }}>
                  {genThinking && !genStream ? (
                    <span data-testid="canvasGenThinking" style={{ fontStyle: "italic", color: "var(--ink-subtle)" }}>
                      {genThinking.slice(-140)}
                    </span>
                  ) : null}
                  {genStream ? <span data-testid="canvasGenStream">{genStream.slice(-120)}</span> : null}
                  {genInFlight ? (
                    <>
                      <span data-testid="canvasGenPhase">{thinkingStatusLabel(genPhase, Boolean(genThinking), Boolean(genStream))}</span>
                      <button
                        type="button"
                        className="pill-btn pill-outline pill-sm composer-small"
                        data-testid="canvasNodeCancel"
                        onClick={() => { void genSessionRef.current?.cancel(); }}
                      >
                        Cancel
                      </button>
                    </>
                  ) : null}
                </div>
                <div className="od-row composer-actions">
                  <div className="od-cluster composer-actions-left">
                    <input
                      ref={composerFileRef}
                      type="file"
                      accept="image/*,video/*,audio/*,.txt,.md"
                      hidden
                      data-testid="canvasComposerFileInput"
                      onChange={handleComposerFile}
                    />
                    <button type="button" className="pill-btn pill-light pill-sm composer-small" onClick={() => composerFileRef.current?.click()}><UiIcon name="upload" size={11} /> Upload</button>
                    <button type="button" className="pill-btn pill-light pill-sm composer-small" data-testid="canvasComposerLibBtn" onClick={openCanvasPicker}>+ Lib</button>
                    {canSwitchNodeForm(selNode.kind) ? (
                      <>
                        <DarkSelect
                          className="select composer-select"
                          aria-label="Target form"
                          data-testid="canvasNodeTargetForm"
                          value={effectiveNodeForm(selNode)}
                          onChange={(e) => {
                            const nextForm = e.target.value as DraftForm;
                            const mediaConfigs = sharedData?.settings.mediaConfigs ?? {};
                            const currentEngId = selNode.engineId ?? "";
                            const keepEngine = isMediaForm(nextForm)
                              ? Boolean(currentEngId && mediaConfigs[currentEngId]?.form === nextForm)
                              : Boolean(currentEngId && engines.some((x) => x.engine_id === currentEngId));
                            patchNode(selNode.id, {
                              targetForm: nextForm,
                              engineId: keepEngine ? currentEngId : undefined,
                            });
                          }}
                        >
                          {ALL_DRAFT_FORMS.map((f) => (
                            <option key={f} value={f}>{formLabel(f)}</option>
                          ))}
                        </DarkSelect>
                        <DarkSelect
                          className="select composer-select"
                          aria-label="Node engine"
                          data-testid="canvasNodeEngine"
                          value={
                            isMediaForm(effectiveNodeForm(selNode))
                              ? (selNode.engineId ?? "")
                              : (selNode.engineId ?? eng?.engine_id ?? "")
                          }
                          onChange={(e) => {
                            // Node engine selection stays local to this node; never mutates global home/setEngine.
                            patchNode(selNode.id, { engineId: e.target.value || undefined });
                          }}
                        >
                          {isMediaForm(effectiveNodeForm(selNode)) ? (
                            <>
                              <option value="">Auto-select {formLabel(effectiveNodeForm(selNode))} provider</option>
                              {Object.values(sharedData?.settings.mediaConfigs ?? {})
                                .filter((c) => c.form === effectiveNodeForm(selNode))
                                .map((c) => (
                                  <option key={c.provider_id} value={c.provider_id}>
                                    {c.name || c.provider_id} ({c.model || "no model"})
                                  </option>
                                ))}
                            </>
                          ) : engines.length ? engines.map((e) => (
                            <option key={e.engine_id} value={e.engine_id}>{engineKindLabel(e)} · {engineDisplayName(e)}</option>
                          )) : <option value="">No engine configured</option>}
                        </DarkSelect>
                      </>
                    ) : null}
                    <DarkSelect className="select composer-select" aria-label="Node ratio" defaultValue={selNode.aspectRatio ?? meta.ratios[0]}>
                      {meta.ratios.map((r) => <option key={r} value={r}>{r}</option>)}
                    </DarkSelect>
                  </div>
                  <div className="od-cluster composer-actions-right">
                    <button
                      type="button"
                      className="pill-btn pill-outline pill-sm composer-small"
                      data-testid="canvasNodeGenerate"
                      data-node-quick-act="generate"
                      title={nodeCanGenerate ? "Generate new content" : `${typeLabel(selNode.kind)} nodes are read-only context`}
                      onClick={() => runNodeGeneration("generate")}
                    >
                      Generate
                    </button>
                    <button type="button" className="pill-btn pill-sky pill-sm composer-small" data-testid="canvasNodeForkComposer" data-canvas-fork onClick={() => forkNode()}>Fork</button>
                    <button
                      type="button"
                      className="pill-btn pill-dark pill-sm composer-run"
                      data-testid="canvasNodeRefine"
                      data-node-quick-act="refine"
                      title={nodeCanGenerate ? "Refine existing content" : `${typeLabel(selNode.kind)} nodes are read-only context`}
                      onClick={() => runNodeGeneration("refine")}
                    >
                      Refine
                    </button>
                  </div>
                </div>
              </div>
            </>
            );
          })() : null}
        </div>

        {nodes.length === 0 ? (
          <div className="canvas-empty-overlay" data-testid="canvasEmptyOverlay">
            <div className="canvas-empty-card">
              <strong>Double-click anywhere on the canvas to create a node</strong>
              <p className="section-sub">Start with a blank card, drop a local file, or generate a connected starter flow below.</p>
              <div className="empty-starter-grid">
                {STARTER_ITEMS.map((item) => (
                  <button
                    key={item.kind}
                    type="button"
                    className="empty-starter-card"
                    data-testid={`canvas-starter-${item.kind}`}
                    onClick={() => handleStarterNode(item.kind)}
                  >
                    <strong>{item.label}</strong>
                    <span className="section-sub">{typeLabel(item.kind)}</span>
                  </button>
                ))}
              </div>
              <div className="canvas-empty-prompt-row">
                <input
                  className="input canvas-empty-prompt-input"
                  type="text"
                  data-testid="canvasEmptyGoalInput"
                  placeholder="Describe your episode goal..."
                  value={emptyGoal}
                  onChange={(e) => setEmptyGoal(e.target.value)}
                  onKeyDown={(e: ReactKeyboardEvent<HTMLInputElement>) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      handleScaffoldCluster();
                    }
                  }}
                />
                <button type="button" className="pill-btn pill-dark pill-sm" data-testid="canvasScaffoldBtn" onClick={handleScaffoldCluster}>Scaffold</button>
              </div>
            </div>
          </div>
        ) : null}

        <div
          className="canvas-marquee"
          data-testid="canvasMarquee"
          hidden={!marquee}
          style={marquee ? { left: px(marquee.left), top: px(marquee.top), width: px(marquee.width), height: px(marquee.height) } : undefined}
        ></div>
        <div className="canvas-hud-bottom">
          <span className="canvas-hud-pill hud-hint">Pinch zoom · Two-finger pan · Space+drag · Double-click board · Drop files</span>
        </div>
        <div className="canvas-minimap" data-testid="canvas-minimap" onClick={(e) => {
          if (!mini) return;
          const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
          const svgX = ((e.clientX - r.left) / r.width) * 168;
          const svgY = ((e.clientY - r.top) / r.height) * 112;
          const wx = (svgX - mini.ox) / mini.scale, wy = (svgY - mini.oy) / mini.scale;
          const stage = stageRef.current;
          if (!stage) return;
          commitViewport({
            zoom: viewportRef.current.zoom,
            panX: Math.round(stage.clientWidth / 2 - wx * viewportRef.current.zoom),
            panY: Math.round(stage.clientHeight / 2 - wy * viewportRef.current.zoom),
          });
        }}>
          {mini ? (
            <svg viewBox="0 0 168 112" width="168" height="112" aria-hidden="true">
              {mini.rects.map((r, i) => <rect key={i} x={r.x.toFixed(1)} y={r.y.toFixed(1)} width={r.w.toFixed(1)} height={r.h.toFixed(1)} rx="2" style={{ fill: r.mem ? "var(--mini-mem)" : "var(--mini-node)" }} />)}
              <rect x={mini.view.x.toFixed(1)} y={mini.view.y.toFixed(1)} width={mini.view.w.toFixed(1)} height={mini.view.h.toFixed(1)} style={{ fill: "var(--mini-view-fill)", stroke: "var(--mini-view-stroke)", strokeWidth: 1.2 }} />
            </svg>
          ) : (
            <svg viewBox="0 0 168 112" width="168" height="112"><text x="84" y="60" textAnchor="middle" className="mini-empty-text">Empty Board</text></svg>
          )}
        </div>

        {ctxMenu ? (
          <div
            className="canvas-context-menu"
            role="menu"
            data-testid="canvasContextMenu"
            style={{ left: `${ctxLeft}px`, top: `${ctxTop}px` }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            {ctxMenu.nodeId ? (
              <>
                <button type="button" role="menuitem" className="canvas-context-item" onClick={() => { const nid = ctxMenu.nodeId; setCtxMenu(null); sendClusterToStudio([nid]); }}>Open in Studio</button>
                <button type="button" role="menuitem" className="canvas-context-item" onClick={() => { const nid = ctxMenu.nodeId; setCtxMenu(null); forkNode(nid); }}>Fork Variant</button>
                <button type="button" role="menuitem" className="canvas-context-item" onClick={() => { const nid = ctxMenu.nodeId; setCtxMenu(null); chainNext(nid); }}>Chain Next Node ›</button>
                <button type="button" role="menuitem" className="canvas-context-item" onClick={() => { const nid = ctxMenu.nodeId; setCtxMenu(null); toggleNodeLock(nid); }}>Toggle Lock</button>
                <button type="button" role="menuitem" className="canvas-context-item danger" onClick={() => { const nid = ctxMenu.nodeId; setCtxMenu(null); deleteNodeIds([nid]); }}>Delete Node</button>
              </>
            ) : (
              <>
                <button type="button" role="menuitem" className="canvas-context-item" onClick={() => handleCtxAddNode("write")}>+ Draft node</button>
                <button type="button" role="menuitem" className="canvas-context-item" onClick={() => handleCtxAddNode("picture")}>+ Image node</button>
                <button type="button" role="menuitem" className="canvas-context-item" onClick={() => handleCtxAddNode("video")}>+ Video Storyboard</button>
                <button type="button" role="menuitem" className="canvas-context-item" onClick={() => handleCtxAddNode("music")}>+ Audio / Music</button>
                <button type="button" role="menuitem" className="canvas-context-item" onClick={() => handleCtxAddNode("memory")}>+ Memory Bible</button>
                <button type="button" role="menuitem" className="canvas-context-item" onClick={() => { setCtxMenu(null); applyLayout("tidy"); }}>Tidy Layout</button>
                <button type="button" role="menuitem" className="canvas-context-item" onClick={() => { setCtxMenu(null); fit(); }}>Fit to Content</button>
              </>
            )}
          </div>
        ) : null}
      </div>

      {inspectorOpen ? (
        <aside className="card canvas-side" data-testid="canvas-inspector">
          <div className="seg-tabs side-tabs">
            <button type="button" className={`seg-tab side-tab${sideTab === "craft" ? " active" : ""}`} onClick={() => setSideTab("craft")}>Inspector</button>
            <button type="button" className={`seg-tab side-tab${sideTab === "promote" ? " active" : ""}`} onClick={() => setSideTab("promote")}>Lock &amp; Promote</button>
          </div>
          {sideTab === "craft" ? (
            <div className="od-stack side-stack">
              <div className="card-subtle">
                <div className="field-label">Scoped Context ({contextNodes.length} wired node(s))</div>
                <div className="side-target" data-testid="canvas-inspector-target">{selNode ? selNode.title : selFrame ? selFrame.title : "Select a node or Shift-click to scope"}</div>
                <div className="od-cluster side-context">
                  {contextNodes.length
                    ? contextNodes.map((cn) => <span key={cn.id} className={`badge-pill ${cn.kind === "memory" ? "badge-active" : "badge-neutral"}`}>{cn.title}</span>)
                    : <span className="section-sub">Click a node to inspect upstream Memory &amp; wire context.</span>}
                </div>
              </div>
              {selFrame && !selNode ? (
                <div className="od-stack side-stack">
                  <div>
                    <label className="field-label" htmlFor="canvasFrameTitleInput">Frame Name</label>
                    <input
                      className="input"
                      id="canvasFrameTitleInput"
                      type="text"
                      value={selFrame.title}
                      onChange={(e) => updateFramePatch(selFrame.id, { title: e.target.value })}
                    />
                  </div>
                  <div className="od-cluster">
                    {FRAME_TINTS.map((tint) => (
                      <button
                        key={tint}
                        type="button"
                        className={`pill-btn pill-sm ${selFrame.tint === tint ? "pill-dark" : "pill-light"}`}
                        onClick={() => updateFramePatch(selFrame.id, { tint })}
                      >
                        {tint[0].toUpperCase() + tint.slice(1)}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    className="pill-btn pill-danger pill-sm"
                    data-testid="canvasDeleteFrameBtn"
                    onClick={() => deleteFrameById(selFrame.id)}
                  >
                    Delete Frame
                  </button>
                </div>
              ) : null}
              {selNode ? (
                <>
                  <div className="card-subtle" data-testid="canvas-plugin-runner">
                    <div className="field-label">Run plugin on selected node</div>
                    <DarkSelect className="select" aria-label="Canvas plugin" data-testid="canvas-plugin-select" value={pluginId} onChange={(e) => { setPluginId(e.target.value); setPluginOutcome(null); }}>
                      {PLUGIN_DEFINITIONS.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                    </DarkSelect>
                    {pluginId === "ai-image-gen" ? (
                      <>
                        <input className="input" type="password" aria-label="Image key" data-testid="canvas-plugin-key" placeholder="Your image key (BYOK)" value={pluginKey} onChange={(e) => setPluginKey(e.target.value)} />
                        <input className="input" type="number" min={1} aria-label="Variant count" data-testid="canvas-plugin-variants" value={variants} onChange={(e) => setVariants(Number(e.target.value) || 1)} />
                      </>
                    ) : null}
                    {pluginId === "ai-video-gen" ? (
                      <>
                        <DarkSelect className="select" aria-label="Video model" data-testid="canvas-video-model" value={videoModelRef} onChange={(e) => setVideoModelRef(e.target.value)}>
                          <option value="">Select an api engine...</option>
                          {videoEngines.map((engine) => (
                            <option key={engine.engine_id} value={engine.engine_id}>
                              {engine.engine_id}{engine.model ? ` · ${engine.model}` : " · no model"}
                            </option>
                          ))}
                        </DarkSelect>
                        <DarkSelect className="select" aria-label="Video aspect" data-testid="canvas-video-aspect" value={videoAspect} onChange={(e) => setVideoAspect(e.target.value as VideoGenAspect)}>
                          <option value="16:9">16:9</option>
                          <option value="9:16">9:16</option>
                          <option value="1:1">1:1</option>
                        </DarkSelect>
                        <input className="input" type="number" min={1} max={30} aria-label="Video duration" data-testid="canvas-video-duration" value={videoDurationS} onChange={(e) => setVideoDurationS(Number(e.target.value) || 1)} />
                        <input className="input" type="number" min={0.01} max={5} step={0.01} aria-label="Video cost cap" data-testid="canvas-video-cost-cap" value={videoCostCapUsd} onChange={(e) => setVideoCostCapUsd(Number(e.target.value) || 5)} />
                        <label className="field-label">
                          <input type="checkbox" aria-label="Confirm unknown price" data-testid="canvas-video-confirm-unknown" checked={videoConfirmUnknownPrice} onChange={(e) => setVideoConfirmUnknownPrice(e.target.checked)} />
                          Continue with unknown price under cap (self-billed)
                        </label>
                        <div className="section-sub" data-testid="canvas-video-prompt-preview">Prompt (read-only preview): {selNode.body}</div>
                        <div className="badge-pill badge-neutral" data-testid="canvas-video-state">{videoState?.state ?? "unconfigured"}</div>
                      </>
                    ) : null}
                    <div className="od-cluster">
                      <button type="button" className="pill-btn pill-dark pill-sm" data-testid="canvas-plugin-run" disabled={runningPlugin} onClick={runSelectedPlugin}>
                        {runningPlugin ? "Running..." : "Run plugin"}
                      </button>
                    </div>
                    {pluginOutcome ? (
                      pluginOutcome.ok ? (
                        <div className="badge-pill badge-active" data-testid="canvas-plugin-success">{pluginOutcome.nodes.length} artifact node(s) added</div>
                      ) : (
                        <div className="badge-pill badge-amber" data-testid="canvas-plugin-error">{pluginOutcome.error}</div>
                      )
                    ) : null}
                  </div>
                  {selNode.artifacts && selNode.artifacts.length > 0 ? (
                    <div className="od-stack" data-testid="canvas-inspector-artifacts" style={{ gap: "6px" }}>
                      <div className="field-label">Generated Artifact</div>
                      {selNode.artifacts.map((art) => {
                        const url = resolveArtifactUrl(art);
                        return (
                          <div key={art.artifact_id} className="od-stack" style={{ gap: "4px" }}>
                            <div className="od-cluster" style={{ gap: "6px", fontSize: "11px", color: "var(--ink-muted)" }}>
                              <span className="badge-pill badge-sky">{art.form === "music" ? "Music" : art.form === "audio" ? "Voice" : formLabel(art.form)}</span>
                              <span>{art.mime}</span>
                              <span>{formatBytes(art.bytes)}</span>
                            </div>
                            {url ? (
                              art.form === "image" ? (
                                <img src={url} alt={selNode.title} style={{ maxWidth: "100%", borderRadius: "6px" }} />
                              ) : art.form === "video" ? (
                                <video src={url} controls style={{ maxWidth: "100%", borderRadius: "6px" }} />
                              ) : (
                                <audio src={url} controls style={{ width: "100%" }} />
                              )
                            ) : (
                              <span className="badge-pill badge-neutral">Artifact file missing</span>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  ) : null}
                  <div>
                    <label className="field-label" htmlFor="canvasInspTitle">Node Title</label>
                    <input
                      className="input"
                      id="canvasInspTitle"
                      data-testid="canvas-inspector-title"
                      type="text"
                      value={selNode.title}
                      onChange={(e) => {
                        ensureEditCheckpoint();
                        patchNode(selNode.id, { title: e.target.value });
                      }}
                      onBlur={() => { editCheckpointRef.current = false; }}
                    />
                  </div>
                  <div>
                    <label className="field-label" htmlFor="canvasInspBody">Content / Craft Notes</label>
                    <textarea
                      className="textarea"
                      id="canvasInspBody"
                      data-testid="canvas-inspector-body"
                      rows={4}
                      readOnly={isBoundWriteNode ? nodeReadOnly : false}
                      value={isBoundWriteNode ? nodeBodyDraft : selNode.body}
                      onChange={(e) => {
                        if (isBoundWriteNode) {
                          nodeDirtyRef.current = true;
                          setNodeBodyDraft(e.target.value);
                        } else {
                          ensureEditCheckpoint();
                          patchNode(selNode.id, { body: e.target.value });
                        }
                      }}
                      onBlur={() => { editCheckpointRef.current = false; }}
                    ></textarea>
                    {isBoundWriteNode && selDraftId ? (
                      <div className="od-stack" style={{ gap: "4px", marginTop: "4px" }}>
                        {nodeDraftConflict ? (
                          <div className="od-cluster" data-testid="canvasInspDraftConflict" style={{ fontSize: "11px", gap: "6px" }}>
                            <span>Draft was updated elsewhere</span>
                            <button
                              type="button"
                              className="pill-btn pill-light pill-sm"
                              data-testid="canvasInspConflictLoadLatest"
                              onClick={() => {
                                void readSyncedDraft(selDraftId).then((rec) => {
                                  nodeDirtyRef.current = false;
                                  setNodeBodyDraft(rec.text);
                                  setNodeUpdatedAt(rec.updated_at);
                                  setNodeDraftConflict(false);
                                  patchNode(selNode.id, { body: rec.text });
                                }).catch(() => {});
                              }}
                            >
                              Load latest
                            </button>
                            <button
                              type="button"
                              className="pill-btn pill-dark pill-sm"
                              data-testid="canvasInspConflictOverwrite"
                              onClick={() => {
                                void overwriteSyncedDraft(selDraftId, nodeBodyDraft).then((saved) => {
                                  nodeDirtyRef.current = false;
                                  setNodeUpdatedAt(saved.updated_at);
                                  setNodeDraftConflict(false);
                                  patchNode(selNode.id, { body: saved.text });
                                }).catch(() => {});
                              }}
                            >
                              Overwrite
                            </button>
                          </div>
                        ) : null}
                        <div className="od-row" style={{ justifyContent: "flex-end" }}>
                          <button
                            type="button"
                            className="pill-btn pill-light pill-sm"
                            data-testid="canvasInspSaveDraftBtn"
                            disabled={nodeReadOnly}
                            onClick={() => { void saveNodeDraft(); }}
                          >
                            Save Draft
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </div>
                  <div>
                    <div className="field-label">Consistency Locks</div>
                    <div className="od-cluster side-locks">
                      {selNode.locks.map((lk, idx) => (
                        <span key={`${lk}-${idx}`} className="hashtag-pill" data-testid="canvas-lock-pill">
                          {lk} <button type="button" aria-label="Remove lock" onClick={() => removeConsistencyLockAt(idx)}>×</button>
                        </span>
                      ))}
                    </div>
                    <div className="od-row side-lock-row">
                      <input
                        className="input side-lock-input"
                        type="text"
                        placeholder="Add lock (e.g. Scarf Blue)"
                        aria-label="Add lock"
                        value={lockInput}
                        onChange={(e) => setLockInput(e.target.value)}
                        onKeyDown={(e: ReactKeyboardEvent<HTMLInputElement>) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            addConsistencyLock();
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="pill-btn pill-light pill-sm"
                        data-testid="canvasInspectorLock"
                        onClick={addConsistencyLock}
                      >
                        Lock
                      </button>
                    </div>
                  </div>
                  <div className="od-cluster">
                    <button type="button" className="pill-btn pill-sky pill-sm" data-testid="canvasInspectorFork" data-canvas-fork onClick={() => forkNode()}><UiIcon name="fork" size={12} /> Fork</button>
                    <button type="button" className="pill-btn pill-dark pill-sm" data-testid="canvasInspectorStudio" onClick={() => sendClusterToStudio()}><UiIcon name="edit" size={12} /> Send Cluster → Studio</button>
                    <button type="button" className="pill-btn pill-danger pill-sm" data-testid="canvasInspectorDelete" aria-label="Delete node" onClick={deleteSelectedNodes}><UiIcon name="trash" size={12} /></button>
                  </div>
                </>
              ) : null}
            </div>
          ) : (
            <div className="od-stack side-stack">
              <div className="card-subtle"><div className="field-label">Canvas → Closed-Loop Workflow</div><p className="section-sub">Freeze refined nodes and promote them into a 3-layer Workflow: <strong>1. Memory Bible</strong> → <strong>2. Dynamic Input Slots</strong> → <strong>3. Auto-Gate &amp; Loop</strong>.</p></div>
              <div className="card-subtle od-stack summary-card"><strong className="summary-title">Board Summary</strong><div className="summary-line">{nodes.length} nodes · {wires.length} wires · {nodes.filter((n) => n.locked).length} locked</div></div>
              <button
                type="button"
                data-testid="canvasPromoteBtn"
                className="pill-btn pill-dark promote-btn"
                onClick={() => dispatch?.({ type: "ui/openDialog", id: "promoteWorkflowDialog", payload: board ? { boardId: board.id } : undefined })}
              >
                <UiIcon name="workflow" size={14} /> Lock &amp; Promote to Workflow
              </button>
              {board ? (
                <div className="od-cluster" style={{ flexWrap: "wrap", gap: "6px" }}>
                  <button
                    type="button"
                    className="pill-btn pill-light pill-sm"
                    data-testid="canvasAddToCampaignBtn"
                    onClick={() => {
                      const planId = `plan-${Date.now()}`;
                      const todayIso = sharedData?.calendar.todayIso || new Date().toISOString().slice(0, 10);
                      const assetIds = nodes
                        .map((n) => (n as CanvasNodeWithDraft & { assetId?: string }).assetId)
                        .filter((id): id is string => typeof id === "string" && id.length > 0);
                      dispatch?.({
                        type: "campaign/create",
                        campaign: {
                          id: planId,
                          name: `${board.name.replace(" Board", "")} Campaign`,
                          kind: "batch",
                          startDate: todayIso,
                          days: 7,
                          perDay: 2,
                          platforms: [...(sharedData?.studio.selectedPlatforms || [])],
                          personaId: sharedData?.activePersonaId || "",
                          autoApprove: false,
                          status: "draft",
                          assetIds,
                          source: board.name,
                          preparedAt: "",
                          dryRunAt: "",
                          expanded: false,
                          lastAction: "Created from Canvas",
                        },
                      });
                      dispatch?.({ type: "ui/toast", text: `Added "${board.name}" to Campaigns` });
                      dispatch?.({ type: "nav/set", nav: "campaigns" });
                      navigateTo("campaigns");
                    }}
                  >
                    <UiIcon name="calendar" size={12} /> Add to Campaign
                  </button>
                  <button
                    type="button"
                    className="pill-btn pill-outline pill-sm"
                    data-testid="canvasScheduleOnCalendarBtn"
                    onClick={() => {
                      const summary = nodes.map((n) => n.title).slice(0, 5).join(", ");
                      dispatch?.({
                        type: "ui/openDialog",
                        id: "calendarDialog",
                        payload: {
                          title: board.name.replace(" Board", ""),
                          body: summary ? `Canvas nodes: ${summary}` : `Scheduled from ${board.name}`,
                          platforms: [...(sharedData?.studio.selectedPlatforms || [])],
                          sourceBoardId: board.id,
                        },
                      });
                    }}
                  >
                    <UiIcon name="calendar" size={12} /> Schedule on Calendar
                  </button>
                </div>
              ) : null}
            </div>
          )}
        </aside>
      ) : null}
      <SecretUnlockModal
        engineId={unlockTarget?.id ?? null}
        targetKind={unlockTarget?.kind ?? "engine"}
        onCancel={() => setUnlockTarget(null)}
        onUnlocked={() => {
          const targetId = unlockTarget?.id;
          setUnlockTarget(null);
          const pending = pendingNodeGenRef.current;
          if (targetId && pending) {
            startNodeGeneration(
              pending.action,
              pending.targetId,
              "api",
              targetId,
              pending.oneLiner,
              pending.existingDraftId,
              pending.form,
              pending.mediaParams,
              pending.upstreamRefs,
            );
          }
        }}
      />
    </div>
  );

  if (state === "populated" && !hasBoard) {
    return (
      <PageFrame id="canvas" title="Canvas" subtitle="Optional spatial board · sketch structure before it becomes a workflow" badge={projects.find((p) => p.id === activeProjectId)?.name} canvasMode>
        <div className="card od-stack" data-testid="canvas-empty-state" style={{ alignItems: "flex-start", gap: "12px", padding: "28px", margin: "24px" }}>
          <strong style={{ fontSize: "16px" }}>No canvas boards yet</strong>
          <p className="section-sub" style={{ margin: 0 }}>Create a board to sketch nodes, attach media assets, and promote flows into workflows.</p>
          <button
            type="button"
            className="pill-btn pill-dark pill-sm"
            data-testid="canvasCreateBoardBtn"
            onClick={() => {
              const id = `brd-${Date.now()}`;
              dispatch?.({
                type: "canvas/createBoard",
                board: {
                  id,
                  workspaceId: activeWorkspaceId,
                  name: "Untitled board",
                  panX: 36,
                  panY: 36,
                  zoom: 1,
                  tool: "select",
                  snapToGrid: true,
                  nodes: [],
                  wires: [],
                  frames: [],
                  selectedNodeIds: [],
                },
              });
              dispatch?.({ type: "canvas/setActiveBoard", boardId: id });
            }}
          >
            <UiIcon name="plus" size={13} /> New board
          </button>
        </div>
      </PageFrame>
    );
  }

  return (
    <PageFrame id="canvas" title="Canvas" subtitle="Optional spatial board · sketch structure before it becomes a workflow" badge={projects.find((p) => p.id === activeProjectId)?.name} canvasMode>
      <PageStates
        {...stateFlags(state, ERROR)}
        emptyTitle="Double-click anywhere on the canvas to create a node"
        emptyBody="Start with a blank card, drop a local file, or generate a connected starter flow below."
        emptyActions={
          <>
            {STARTER_ITEMS.map((item) => (
              <button key={item.kind} type="button" className="pill-btn pill-light pill-sm" onClick={() => handleStarterNode(item.kind)}>{item.label}</button>
            ))}
          </>
        }
        skeleton={<SkeletonCanvas />}
      >
        {populated}
      </PageStates>
    </PageFrame>
  );
}
