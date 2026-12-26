/**
 * canvas.tsx — 空间画布（原型 renderCanvas() 的原样移植）
 *
 * 负责：舞台（点阵底 / HUD 双 pill / 工具轨 / 缩略图 / 底部提示）、世界层
 * （frame / SVG 贝塞尔连线 + 箭头 / 节点卡 + 端口 / 选中节点的悬浮工具条与
 * 附加 composer）、右侧 Inspector 面板（点击节点选中后显示所选节点）与三态。
 * 不负责：样式（canvas.css.ts）；真实拖拽 / 缩放写回 / bridge / 节点生成。
 * 存在理由：画布是 Home / Project / Studio 之外唯一的空间界面，原型用
 * "世界层 transform + 绝对定位节点 + SVG 连线" 表达，只有照搬才能对齐。
 * 测试契约保留：canvas-stage / canvas-hud / canvas-tool-rail / canvas-minimap /
 * canvas-tool-<i> / canvas-skeleton / 空态文案 / canvasDropLibBtn / canvasPromoteBtn。
 * 数据全部来自 bridge-contract.draft.ts 的 mock。fix1（B1-F4/F5）：默认态 = 选中 Draft 节点 +
 * 打开的附加 composer（与原型一致）；Consistency Locks 标签带 ×；图片节点不占位。
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type WheelEvent as ReactWheelEvent } from "react";
import {
  useWorkbenchDataOptional,
  useWorkbenchDispatchOptional,
  useWorkbenchUiOptional,
} from "../state/WorkbenchProvider";
import { MOCK_WORKBENCH, type CanvasBoard, type CanvasNode, type CanvasNodeKind } from "../../bridge-contract.draft";
import { engineList } from "../../bridge";
import {
  createDraftSession,
  type DraftPhase,
  type DraftSessionController,
} from "../../lib/draftSession";
import { engineKindLabel, selectActiveEngine, useAvailableEngines } from "../../lib/engines";
import {
  defaultTitleFromText,
  isDraftConflictError,
  overwriteSyncedDraft,
  readSyncedDraft,
  saveSyncedDraft,
  setDraftGenerating,
  useDraftDeletion,
  useSyncedDraft,
} from "../../lib/draftSync";
import type { CanvasNodeWithDraft } from "../state/types";
import { PLUGIN_DEFINITIONS } from "../../lib/plugins";
import { runCanvasPlugin, type CanvasPluginOutcome } from "../../lib/pluginCanvas";
import { evaluateVideoGenState, type EngineView, type VideoGenAspect } from "../../lib/videoGen";
import { PageStates } from "../ui/PageStates";
import { SecretUnlockModal } from "../ui/SecretUnlockModal";
import { DarkSelect } from "../ui/DarkSelect";
import { DialogTrigger } from "../dialogs/Trigger";
import { RailGrip, UiIcon, type UiIconName } from "../icons";
import { navigateTo } from "../navigate";
import { Block, PageFrame, stateFlags, type ViewState } from "./shared";

const ERROR = "画布加载失败：请重试或重启核心";

// ── CV-51 手势数学纯函数（计划 §6 ADR-1：与视图同文件导出，供测试直调） ──
// 存在理由：所有公式照唯一真相原型逐字实现，视图层只负责事件翻译 + DOM 落地；
// 纯函数无 React/Store 依赖，可被 property 测试以固定种子反复调用，变异时真红。
// 不负责：事件分发、撤销栈、DOM 写入（交由视图层/reducer）。

/** 原型 :7542 —— 捏合缩放：三位小数舍入后再 clamp [0.15,2.5]。 */
export function gestureZoom(oldZ: number, deltaY: number): number {
  const factor = Math.exp(-deltaY * 0.0085);
  return Math.max(0.15, Math.min(2.5, Number((oldZ * factor).toFixed(3))));
}

/** 原型 :7543-7544 —— 以光标为中心缩放后的 pan：光标下世界点不动。 */
export function gestureZoomPan(mx: number, my: number, panX: number, panY: number, newZ: number, oldZ: number): { panX: number; panY: number } {
  return {
    panX: mx - (mx - panX) * (newZ / oldZ),
    panY: my - (my - panY) * (newZ / oldZ),
  };
}

/** 原型 :8413-8414 —— HUD +/-：只改 zoom（两位小数），不补偿 pan。 */
export function hudZoom(zoom: number, delta: number): number {
  const z = Number((zoom + delta).toFixed(2));
  return delta >= 0 ? Math.min(2.5, z) : Math.max(0.15, z);
}

/** 原型 :4190-4202 —— Fit：照原型完整分母 + panY +16 + 空集重置。 */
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
  // 分母是 max(300,·)/max(220,·)，不可简化为裸 span（变异⑦牙齿）。
  const raw = Math.min(cw / Math.max(300, spanX), ch / Math.max(220, spanY));
  const zoom = Number(Math.max(0.3, Math.min(1.25, raw)).toFixed(2));
  return {
    zoom,
    panX: Math.round((stageWidth - spanX * zoom) / 2 - minX * zoom),
    panY: Math.round((stageHeight - spanY * zoom) / 2 - minY * zoom + 16),
  };
}

/** 原型 :7722 —— 画板「内部节点」：只查原点 (n.x,n.y) 落在矩形内，不查整个包围盒。 */
export function frameContainsOrigin(
  n: { x: number; y: number },
  fr: { x: number; y: number; w: number; h: number },
): boolean {
  return n.x >= fr.x && n.x <= fr.x + fr.w && n.y >= fr.y && n.y <= fr.y + fr.h;
}

/** 原型 :7651 / :4215-4216 —— 双击建节点：raw 世界坐标 −130/−70，最终按 snap 取整。 */
export function newNodeAt(
  screenX: number, screenY: number, rectLeft: number, rectTop: number,
  panX: number, panY: number, zoom: number, snap: boolean,
): { rawX: number; rawY: number; x: number; y: number } {
  const rawX = (screenX - rectLeft - panX) / zoom - 130;
  const rawY = (screenY - rectTop - panY) / zoom - 70;
  const round = (v: number) => (snap ? Math.round(v / 20) * 20 : Math.round(v));
  return { rawX, rawY, x: round(rawX), y: round(rawY) };
}

/** 原型 :7794-7795 —— 画板 resize：世界坐标尺寸，下限 280/180。 */
export function resizedFrameSize(w0: number, h0: number, dx: number, dy: number, zoom: number): { w: number; h: number } {
  return {
    w: Math.max(280, Math.round(w0 + dx / zoom)),
    h: Math.max(180, Math.round(h0 + dy / zoom)),
  };
}

/**
 * CV-51 手势瞬态联合类型（规格 §6.2：只存在组件 ref，不进 store、不进撤销栈）。
 * 每个变体携带原型 dragOp 的起点/原值；落地时按 type dispatch 一次对应 action。
 */
type CanvasDragOp =
  | { type: "pan"; startX: number; startY: number; origPanX: number; origPanY: number }
  | { type: "nodes"; startX: number; startY: number; starts: Record<string, { x: number; y: number }>; ids: string[]; moved: boolean }
  | { type: "marquee"; startX: number; startY: number; left: number; top: number; moved: boolean }
  | { type: "wire"; fromId: string }
  | { type: "frame"; frameId: string; startX: number; startY: number; starts: Record<string, { x: number; y: number }>; insideIds: string[] }
  | { type: "frame-resize"; frameId: string; startX: number; startY: number; origW: number; origH: number };

/// 原型 getCanvasNodeDims()：宽度取节点数据，高度取实测，未实测前用默认值。
function nodeHeight(node: CanvasNode, measured: Record<string, number>): number {
  return measured[node.id] || (node.kind === "picture" ? 236 : node.kind === "video" ? 232 : 176);
}
function nodeWidth(node: CanvasNode): number {
  return node.w || (node.kind === "write" || node.kind === "video" ? 280 : 260);
}

/// 原型 typeLabel()：节点类型的展示名。
function typeLabel(kind: string): string {
  const labels: Record<string, string> = { write: "Draft", picture: "Image", video: "Video", audio: "Audio", music: "Music", memory: "Memory Bible", compliance: "Compliance Gate" };
  return labels[kind] ?? kind;
}

const KIND_BADGE: Record<string, string> = { memory: "badge-active", picture: "badge-sky", video: "badge-amber" };
/// 工具轨 "添加节点" 六钮（原型 data-canvas-add）。
const ADD_TOOLS: Array<{ kind: string; icon: UiIconName }> = [
  { kind: "memory", icon: "lock" },
  { kind: "write", icon: "edit" },
  { kind: "picture", icon: "image" },
  { kind: "video", icon: "film" },
  { kind: "music", icon: "music" },
  { kind: "compliance", icon: "shield" },
];

/// 原型 getUpstreamContextNodes()：沿连线向上游收集。
function upstreamContext(board: CanvasBoard, targetIds: string[]): CanvasNode[] {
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
  return (board.nodes ?? []).filter((n) => visited.has(n.id));
}

function px(n: number): string {
  return `${Math.round(n * 10) / 10}px`;
}

/// 选中节点的浮动工具条 / 附加 composer 的元数据（原型 kindMeta）。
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

function NodeBody({ node }: { node: CanvasNode }) {
  if (node.kind === "picture") {
    return (
      <>
        {/* fix1 B1-F4：原型基线里 stock 图不渲染、不占位（img 被隐藏，节点整体收在附加 composer
            之下）。实现无图片资源，保留一个仅读屏可见的占位说明，不占布局高度。 */}
        <span className="sr-only" role="img" aria-label={`${node.title} (stock image placeholder)`}></span>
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
    return (
      <>
        <div className="od-row node-audio-row">
          <button type="button" className="pill-btn pill-dark pill-sm node-audio-play" aria-label="Play">
            <UiIcon name="play" size={11} />
          </button>
          <div className="node-waveform">
            {[28, 48, 72, 42, 86, 64, 52, 90, 62, 48, 76, 40].map((v, i) => (
              <span key={i} className="node-wave-bar" style={{ height: `${v}%` }}></span>
            ))}
          </div>
          <span className="node-wave-label">-16 LUFS</span>
        </div>
        <div className="od-clamp-2 node-body-note">{node.body}</div>
      </>
    );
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
  // CV-51 裁决 2：生产路径（pageRegistry 挂载，外层 WorkbenchProvider）写共享 store；
  // 无 Provider 的裸 render（既有 m1/pages/plugin 视觉快照测试）回退本地 state。
  // 回退路径仅为兼容既有测试，不参与生产数据流；两种路径的手势数学完全一致。
  const sharedData = useWorkbenchDataOptional();
  const sharedUi = useWorkbenchUiOptional();
  const dispatch = useWorkbenchDispatchOptional();
  const hasProvider = !!sharedData && !!dispatch;
  const wb = MOCK_WORKBENCH;
  const mockCanvas = wb.canvas;
  // 有 Provider 时优先读 store.canvas（CV-47 共享状态），否则读 mock。
  const canvas = sharedData?.canvas ?? mockCanvas;
  const wsBoards = canvas.boards.filter((b) => !b.workspaceId || b.workspaceId === wb.activeWorkspaceId);
  const visibleBoards = wsBoards.length ? wsBoards : canvas.boards;
  const [boardId, setBoardId] = useState(canvas.activeBoardId);
  const storeBoard = visibleBoards.find((b) => b.id === boardId) ?? visibleBoards[0];
  const [localBoard, setLocalBoard] = useState(storeBoard);
  // 有 Provider 时数据源是 store board；无 Provider 时用本地 board（视觉快照测试）。
  const board = hasProvider ? storeBoard : localBoard;
  const [selectedIds, setSelectedIds] = useState<string[]>(board.selectedNodeIds ?? []);
  const [tool, setTool] = useState(board.tool);
  const [snapToGrid, setSnapToGrid] = useState(board.snapToGrid);
  const [inspectorOpen, setInspectorOpen] = useState(canvas.inspectorOpen);
  const [sideTab, setSideTab] = useState(canvas.sideTab);
  const [zoom, setZoom] = useState(board.zoom);
  const [pan, setPan] = useState({ x: board.panX, y: board.panY });
  const [query, setQuery] = useState(canvas.searchQuery);
  /// CV-75 V20（D-13 选项 A）：Skill 面板开合/搜索词以 store 为准（ui.canvasSkillOpen /
  /// ui.canvasSkillQuery）；无 Provider 的视觉快照测试回落本地 state。
  const [localSkillOpen, setLocalSkillOpen] = useState(false);
  const [localSkillQuery, setLocalSkillQuery] = useState("");
  const skillOpen = sharedUi ? Boolean(sharedUi.canvasSkillOpen) : localSkillOpen;
  const skillQuery = sharedUi ? (sharedUi.canvasSkillQuery ?? "") : localSkillQuery;
  const setSkillOpen = (open: boolean) => {
    if (sharedUi && dispatch) dispatch({ type: "canvas/setSkillOpen", open });
    else setLocalSkillOpen(open);
  };
  const setSkillQuery = (text: string) => {
    if (sharedUi && dispatch) dispatch({ type: "canvas/setSkillQuery", text });
    else setLocalSkillQuery(text);
  };
  /// CV-75 V05：框选选框可视几何（屏幕坐标，相对 stage）。
  const [marquee, setMarquee] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  const [measured, setMeasured] = useState<Record<string, number>>({});
  const [preset, setPreset] = useState(canvas.nodeComposerPreset);
  // 阶段 B：本地节点表作为渲染源；插件产物节点直接插入这里，不回退 mock 快照。
  const [nodes, setNodes] = useState<CanvasNodeWithDraft[]>(() => [...(board.nodes ?? [])]);
  const [pluginId, setPluginId] = useState("card-quote");
  const [pluginKey, setPluginKey] = useState("");
  const [variants, setVariants] = useState(1);
  const [pluginOutcome, setPluginOutcome] = useState<CanvasPluginOutcome | null>(null);
  const [runningPlugin, setRunningPlugin] = useState(false);
  // CV-70 video panel state. `model_ref` is an engine_id from engine.list;
  // the model value itself is never collected here (I2 / AC-M-2).
  const [videoEngines, setVideoEngines] = useState<EngineView[]>([]);
  const [videoModelRef, setVideoModelRef] = useState("");
  const [videoAspect, setVideoAspect] = useState<VideoGenAspect>("9:16");
  const [videoDurationS, setVideoDurationS] = useState(5);
  const [videoCostCapUsd, setVideoCostCapUsd] = useState(5);
  const [videoConfirmUnknownPrice, setVideoConfirmUnknownPrice] = useState(false);
  const [videoIdemSeq, setVideoIdemSeq] = useState(0);
  // CV-54 X03：节点生成会话态（本地 state/ref，流式帧不进 reducer）。
  const [composerPrompt, setComposerPrompt] = useState("");
  const [genPhase, setGenPhase] = useState<DraftPhase>("idle");
  const [genStream, setGenStream] = useState("");
  const [noEngineNotice, setNoEngineNotice] = useState(false);
  const [unlockEngineId, setUnlockEngineId] = useState<string | null>(null);
  const [nodeDraftConflict, setNodeDraftConflict] = useState(false);
  const [nodeBodyDraft, setNodeBodyDraft] = useState("");
  const [nodeUpdatedAt, setNodeUpdatedAt] = useState<string | undefined>(undefined);
  const nodeDirtyRef = useRef(false);
  const pendingNodeGenRef = useRef<{ action: "generate" | "refine"; targetId: string; existingDraftId?: string; oneLiner: string } | null>(null);
  const { engines } = useAvailableEngines();
  const eng = selectActiveEngine(engines, wb.homeEngineId);
  const genStreamRef = useRef("");
  const genSessionRef = useRef<DraftSessionController | null>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const worldRef = useRef<HTMLDivElement>(null);

  // 手势瞬态（仅存 ref，不进 React state、不进 store——规格 §6.2 / INV-9）。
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
  const dispatchRef = useRef(dispatch);
  dispatchRef.current = dispatch;
  // CV-51 fix1/F1：帧手势的最新指针增量只存 ref（生产路径 store board 是快照、
  // onMove 从不更新它，落地不能从 boardRef.current.frames 取最终值——那恒等于起点）。
  // frame 存「世界坐标位移 dx/dy」（reducer moveFrame 口径）；
  // frame-resize 存「屏幕位移 dx/dy」（resizedFrameSize 内部再除 zoom）。
  const frameDeltaRef = useRef({ dx: 0, dy: 0 });
  const frameResizeDeltaRef = useRef({ dx: 0, dy: 0 });

  /** 手势落地：有 Provider 时 dispatch 写共享 store；无 Provider 只更新本地 board。 */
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
    setNodes([...(board.nodes ?? [])]);
    setPluginOutcome(null);
  }, [boardId]);

  // CV-70: read the api engines from `engine.list` — the only model/key read
  // face for video. Zero egress, zero key material in the response.
  useEffect(() => {
    if (pluginId !== "ai-video-gen") return;
    let cancelled = false;
    void engineList()
      .then((value) => {
        if (cancelled) return;
        const rows = (value as { engines?: EngineView[] } | undefined)?.engines ?? [];
        const engines = rows.filter((row) => row.engine_id);
        setVideoEngines(engines);
        setVideoModelRef((prev) => prev || engines[0]?.engine_id || "");
      })
      .catch(() => {
        if (!cancelled) setVideoEngines([]);
      });
    return () => { cancelled = true; };
  }, [pluginId]);

  // 有 Provider 且 store board 的 viewport 从外部变化时（如 undo/切板），同步回本地渲染态。
  useEffect(() => {
    if (!hasProvider) return;
    setZoom(storeBoard.zoom);
    setPan({ x: storeBoard.panX, y: storeBoard.panY });
    viewportRef.current = { zoom: storeBoard.zoom, panX: storeBoard.panX, panY: storeBoard.panY };
  }, [hasProvider, storeBoard.zoom, storeBoard.panX, storeBoard.panY]);

  // 实测节点高度：连线和附加 composer 的位置依赖真实布局，而不是估算值。
  useLayoutEffect(() => {
    const root = worldRef.current;
    if (!root) return;
    const next: Record<string, number> = {};
    root.querySelectorAll<HTMLElement>(".canvas-node[data-node-id]").forEach((el) => {
      if (el.offsetHeight) next[el.dataset.nodeId ?? ""] = el.offsetHeight;
    });
    if (Object.keys(next).length) setMeasured((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
  }, [boardId, selectedIds, nodes.length]);

  const wires = board.wires ?? [];
  const frames = board.frames ?? [];
  const selNode = selectedIds.length === 1 ? nodes.find((n) => n.id === selectedIds[0]) ?? null : null;
  const selDraftId = selNode?.draftId;
  const syncedSelDraft = useSyncedDraft(selDraftId);
  const contextNodes = selectedIds.length ? upstreamContext({ ...board, nodes }, selectedIds) : [];

  const patchNode = useCallback((nodeId: string, patch: Partial<CanvasNodeWithDraft>) => {
    setNodes((prev) => prev.map((n) => (n.id === nodeId ? { ...n, ...patch } : n)));
    if (dispatchRef.current) {
      dispatchRef.current({ type: "canvas/updateNode", boardId: boardIdRef.current, nodeId, patch });
    } else {
      setLocalBoard((b) => ({
        ...b,
        nodes: (b.nodes ?? []).map((n) => (n.id === nodeId ? { ...n, ...patch } : n)),
      }));
    }
  }, []);

  const handleDraftDeleted = useCallback((deletedId: string) => {
    if (dispatchRef.current) {
      dispatchRef.current({ type: "draft/clearDeleted", draftId: deletedId });
    }
    setNodes((prev) => prev.map((n) => {
      if (n.draftId !== deletedId) return n;
      const { draftId: _drop, ...rest } = n;
      return rest;
    }));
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
    setNodeDraftConflict(false);
    setNodeBodyDraft(selNode?.body ?? "");
    setNodeUpdatedAt(syncedSelDraft.record?.updated_at);
  }, [selNode?.id]);

  useEffect(() => {
    if (!selNode || !selDraftId || !syncedSelDraft.record || syncedSelDraft.generating) return;
    if (syncedSelDraft.record.draft_id !== selDraftId || typeof syncedSelDraft.record.text !== "string") return;
    if (syncedSelDraft.record.status === "running" || syncedSelDraft.record.status === "queued") return;
    if (nodeDirtyRef.current) return;
    setNodeBodyDraft(syncedSelDraft.record.text);
    setNodeUpdatedAt(syncedSelDraft.record.updated_at);
    if (selNode.body !== syncedSelDraft.record.text) {
      patchNode(selNode.id, { body: syncedSelDraft.record.text });
    }
  }, [selNode?.id, selDraftId, syncedSelDraft.record?.draft_id, syncedSelDraft.record?.status, syncedSelDraft.record?.updated_at, syncedSelDraft.record?.text, syncedSelDraft.generating, patchNode]);

  // CV-54 X03（AC-CV54-3）：Generate / Refine 以选中节点为上下文调 core 草稿；
  // Fork 只克隆节点分支，不调生成。限定在 X03 工具条，不改其它插件区块。
  const genInFlight = genPhase === "queued" || genPhase === "waiting" || genPhase === "streaming";
  const nodeReadOnly = genInFlight || syncedSelDraft.generating;

  function startNodeGeneration(
    action: "generate" | "refine",
    targetId: string,
    engine: "cli" | "api",
    engineId: string,
    oneLiner: string,
    existingDraftId?: string,
  ): void {
    pendingNodeGenRef.current = { action, targetId, existingDraftId, oneLiner };
    genStreamRef.current = "";
    setGenStream("");
    const session = createDraftSession({
      engine,
      engineId,
      oneLiner,
      pollIntervalMs: 120,
      onPhase: (p, snap) => {
        setGenPhase(p);
        const lockId = existingDraftId || snap.draftId;
        if (lockId) setDraftGenerating(lockId, p === "queued" || p === "waiting" || p === "streaming");
      },
      onFrame: (frame) => {
        if (typeof frame.text === "string" && frame.text.length) {
          genStreamRef.current += frame.text;
          setGenStream(genStreamRef.current);
        }
      },
      onSecretLocked: (lockedId) => {
        setUnlockEngineId(lockedId || engineId);
      },
      onTerminal: (snap) => {
        const lockId = existingDraftId || snap.draftId;
        if (lockId) setDraftGenerating(lockId, false);
        if (snap.phase === "succeeded") {
          const nextText = snap.text || "";
          const targetNode = nodesRef.current.find((n) => n.id === targetId);
          const nextTitle = action === "generate"
            ? defaultTitleFromText(nextText, targetNode?.title ?? "Draft")
            : targetNode?.title;
          setGenStream("");
          genStreamRef.current = "";
          if (existingDraftId) {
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
                dispatch?.({ type: "ui/toast", text: err instanceof Error ? err.message : "写回节点草稿失败" });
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
          dispatch?.({ type: "ui/toast", text: `已停止，保留 ${snap.keptChars} 字前缀` });
        } else if (snap.phase === "failed") {
          dispatch?.({ type: "ui/toast", text: `${snap.error ?? "生成失败：请重试或检查引擎配置"}（节点草稿已保留）` });
        }
      },
    });
    genSessionRef.current = session;
    void session.start();
  }

  function runNodeGeneration(action: "generate" | "refine"): void {
    if (!selNode || genInFlight) return;
    if (!eng || !eng.engine_id) {
      setNoEngineNotice(true);
      return;
    }
    setNoEngineNotice(false);
    const prompt = composerPrompt.trim() || selNode.title;
    const baseText = selNode.draftId && syncedSelDraft.record ? syncedSelDraft.record.text : selNode.body;
    const oneLiner = action === "refine"
      ? `Refine ${selNode.kind} node "${selNode.title}" (${preset}): ${prompt}${baseText ? `\n\nCurrent draft:\n${baseText}` : ""}`
      : `Generate ${selNode.kind} node from "${selNode.title}": ${prompt}`;
    startNodeGeneration(action, selNode.id, eng.kind, eng.engine_id, oneLiner, selNode.draftId);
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
      dispatch?.({ type: "ui/toast", text: "节点草稿已保存" });
    } catch (err) {
      if (isDraftConflictError(err)) {
        setNodeDraftConflict(true);
      } else {
        dispatch?.({ type: "ui/toast", text: err instanceof Error ? err.message : "节点草稿保存失败" });
      }
    }
  }

  /// CV-75 V05：选中集单一真相 —— 本地渲染态 + 共享 store 一起写（INV-75-04）。
  function selectNodes(ids: string[]): void {
    setSelectedIds(ids);
    if (dispatchRef.current) dispatchRef.current({ type: "canvas/selectNodes", boardId: boardIdRef.current, nodeIds: ids });
  }

  /// CV-75 V27（D-14 选项 A）：Fork 真落库 —— 走既有 canvas/createNode（入栈 + dirty），
  /// 并写回选中集（原型 forkCanvasNode / createCanvasNodeAt setCanvasBoardSelection）。
  function forkNode(): void {
    if (!selNode) return;
    const copy: CanvasNode = {
      ...selNode,
      id: `${selNode.id}-fork-${Date.now()}`,
      title: `${selNode.title} (fork)`,
      x: selNode.x + 28,
      y: selNode.y + 28,
      version: "v1",
      locked: false,
      locks: [],
    };
    const d = dispatchRef.current;
    if (d) {
      d({ type: "canvas/createNode", boardId: boardIdRef.current, node: copy });
      d({ type: "canvas/selectNodes", boardId: boardIdRef.current, nodeIds: [copy.id] });
    } else {
      setLocalBoard((b) => ({ ...b, nodes: [...(b.nodes ?? []), copy] }));
    }
    setNodes((prev) => [...prev, copy]);
    setSelectedIds([copy.id]);
    dispatch?.({ type: "ui/toast", text: `Forked node · ${copy.id}` });
  }

  /// CV-75 V27：Lock 翻转（原型 [data-canvas-lock-node] / 浮条 Lock 按钮）。
  function toggleNodeLock(nodeId: string): void {
    const target = nodes.find((n) => n.id === nodeId);
    if (!target) return;
    const nextLocked = !target.locked;
    if (dispatchRef.current) {
      dispatchRef.current({ type: "canvas/setNodeLocked", boardId: boardIdRef.current, nodeId, locked: nextLocked });
    } else {
      setLocalBoard((b) => ({ ...b, nodes: (b.nodes ?? []).map((n) => (n.id === nodeId ? { ...n, locked: nextLocked } : n)) }));
    }
    setNodes((prev) => prev.map((n) => (n.id === nodeId ? { ...n, locked: nextLocked } : n)));
  }

  /// CV-75 V27：删除选中节点 + 关联 wire（原型 #canvasFloatDeleteBtn / #canvasDeleteNodeBtn）。
  function deleteSelectedNodes(): void {
    const ids = [...selectedIds];
    if (!ids.length) return;
    if (dispatchRef.current) {
      dispatchRef.current({ type: "canvas/removeNodes", boardId: boardIdRef.current, nodeIds: ids });
    } else {
      const drop = new Set(ids);
      setLocalBoard((b) => ({
        ...b,
        nodes: (b.nodes ?? []).filter((n) => !drop.has(n.id)),
        wires: (b.wires ?? []).filter((w) => !drop.has(w.from) && !drop.has(w.to)),
      }));
    }
    const drop = new Set(ids);
    setNodes((prev) => prev.filter((n) => !drop.has(n.id)));
    setSelectedIds([]);
  }

  /// CV-75 V27（D-14 选项 A）：Chain › —— 按原型 nextMap 建后继节点 + 连线
  /// （createNode / addWire 各自入栈，id 由调用方生成，addWire 自带自环/重复守卫）。
  const CHAIN_NEXT: Record<string, CanvasNodeKind> = {
    memory: "write", write: "picture", picture: "video", video: "compliance",
    audio: "video", music: "compliance", compliance: "write",
  };
  function chainNext(): void {
    if (!selNode) return;
    const kind = CHAIN_NEXT[selNode.kind] ?? "picture";
    const childId = `cn-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
    const child: CanvasNode = {
      id: childId,
      kind,
      title: `${typeLabel(kind)} v1`,
      x: selNode.x + 320,
      y: selNode.y,
      w: kind === "write" || kind === "video" ? 280 : 260,
      locked: kind === "memory",
      version: kind === "memory" ? "Bible" : "v1",
      body: "",
      locks: kind === "memory" ? ["Character Bible"] : [],
    };
    const d = dispatchRef.current;
    if (d) {
      d({ type: "canvas/createNode", boardId: boardIdRef.current, node: child });
      d({ type: "canvas/addWire", boardId: boardIdRef.current, wireId: `w-${Date.now()}`, from: selNode.id, to: childId });
      d({ type: "canvas/selectNodes", boardId: boardIdRef.current, nodeIds: [childId] });
    } else {
      setLocalBoard((b) => ({
        ...b,
        nodes: [...(b.nodes ?? []), child],
        wires: [...(b.wires ?? []), { id: `w-${Date.now()}`, from: selNode.id, to: childId }],
      }));
    }
    setNodes((prev) => [...prev, child]);
    setSelectedIds([childId]);
  }

  /// CV-75 V27：Send cluster → Studio（原型 sendClusterToStudio :4263-4300；
  /// 零网络、不改 X03 生成语义）。
  function sendClusterToStudio(): void {
    if (!selectedIds.length) return;
    const cluster = upstreamContext({ ...board, nodes }, selectedIds);
    const wn = cluster.find((n) => n.kind === "write");
    const pics = cluster.filter((n) => n.kind === "picture");
    const vid = cluster.find((n) => n.kind === "video");
    const aud = cluster.find((n) => n.kind === "audio");
    const mus = cluster.find((n) => n.kind === "music");
    const d = dispatchRef.current;
    if (!d) return;
    d({ type: "history/checkpoint", label: "Send Canvas Cluster to Studio" });
    const layers = { write: Boolean(wn), picture: pics.length > 0, video: Boolean(vid), audio: Boolean(aud), music: Boolean(mus) };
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

  const q = query.trim().toLowerCase();
  /// CV-75 V20（D-13 选项 A）：Skill 面板按 name/desc 过滤（原型 :4451 列表过滤）。
  const skillQ = skillQuery.trim().toLowerCase();
  const skillList = (canvas.skills ?? []).filter(
    (sk) => !skillQ || `${sk.name} ${sk.desc}`.toLowerCase().includes(skillQ),
  );

  const videoState = pluginId === "ai-video-gen"
    ? evaluateVideoGenState(videoEngines, videoModelRef)
    : null;

  const runSelectedPlugin = async () => {
    if (!selNode || runningPlugin) return;
    // Optimistic feedback synchronously on click (jsdom 口径 ≤45ms；真机
    // 手感以 Victoria 实测为准，不写成已实测)。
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
    if (outcome.ok && outcome.nodes.length) setNodes((prev) => [...prev, ...outcome.nodes]);
  };

  // HUD 缩放：照原型 :8413-8414，步长 0.15 / toFixed(2) / clamp[0.15,2.5] / 不补偿 pan。
  const changeZoom = (delta: number) => {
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
    // CV-51 T2：Fit 公式收敛到纯函数 fitViewport（与原型逐字一致，避免公式漂移）。
    commitViewport(fitViewport(
      nodes, stage.clientWidth, stage.clientHeight,
      (n) => ({ w: nodeWidth(n as CanvasNode), h: nodeHeight(n as CanvasNode, measured) }),
    ));
  };

  // ── CV-51 手势事件接入（照原型事件语义；生产写共享 store，fallback 只更新本地） ──
  /** 落地一个 dragOp：D5 取消/中断也走这里——落地当前值，不回滚。 */
  const finishGesture = useCallback(() => {
    const op = dragOp.current;
    dragOp.current = null;
    stageRef.current?.classList.remove("panning", "wiring-active");
    if (!op) return;
    const d = dispatchRef.current;
    const bid = boardIdRef.current;
    if (op.type === "pan") {
      // D5：中断/Escape/pointercancel 也落地当前 pan 值（pointermove 只改了 DOM 变量与 ref），
      // 不回滚到手势前——这里把 viewportRef.current 的现值正式写回 state + store。
      const cur = viewportRef.current;
      setPan({ x: cur.panX, y: cur.panY });
      if (d) d({ type: "canvas/setViewport", boardId: bid, zoom: cur.zoom, panX: cur.panX, panY: cur.panY });
      return;
    }
    if (op.type === "nodes" || op.type === "frame" || op.type === "frame-resize") {
      // 节点/画板位移在 pointermove 里以本地 ref 预览；结束时把「总位移增量」dispatch 一次。
      if (op.type === "nodes" && op.moved && d) {
        const last = nodesRef.current;
        const ids = op.ids.filter((id) => {
          const st = op.starts[id];
          const nd = last.find((n) => n.id === id);
          return st && nd && (nd.x !== st.x || nd.y !== st.y);
        });
        if (ids.length) {
          // 用「当前最终坐标 − 起点坐标」作为 dx/dy，reducer 再按 snap 取整一次。
          const firstId = ids[0];
          const st = op.starts[firstId];
          const nd = last.find((n) => n.id === firstId)!;
          d({ type: "canvas/moveNodes", boardId: bid, nodeIds: ids, dx: nd.x - st.x, dy: nd.y - st.y });
        }
      } else if (op.type === "frame" && d) {
        // fix1/F1：用 onMove 记录的世界坐标总位移（不是 store 快照的 fr.x-st.x，那恒 0）。
        const { dx, dy } = frameDeltaRef.current;
        if (dx !== 0 || dy !== 0) d({ type: "canvas/moveFrame", boardId: bid, frameId: op.frameId, dx, dy });
      } else if (op.type === "frame-resize" && d) {
        // fix1/F1：用 resizedFrameSize(origW,origH,屏幕总位移,zoom) 重算（不是 store 原值 w/h）。
        const { dx, dy } = frameResizeDeltaRef.current;
        const vp = viewportRef.current;
        const sz = resizedFrameSize(op.origW, op.origH, dx, dy, vp.zoom);
        d({ type: "canvas/resizeFrame", boardId: bid, frameId: op.frameId, ...sz });
      }
    }
    // wire / marquee 的落地在 pointerup 里按 target 处理（需要 event 坐标），见 onPointerUp。
  }, []);

  const onWheel = (e: ReactWheelEvent<HTMLDivElement>) => {
    const stage = stageRef.current;
    if (!stage) return;
    // 原型 :7532-7533：HUD / 工具轨 / skill 弹层 / 附加 composer 内滚轮不处理。
    const target = e.target as HTMLElement;
    if (target.closest(".canvas-hud-top") || target.closest(".canvas-tool-rail")
      || target.closest(".canvas-skill-popover") || target.closest(".node-attached-composer")) return;
    e.preventDefault();
    const vp = viewportRef.current;
    if (e.ctrlKey || e.metaKey) {
      // 原型 :7538-7543：以光标为中心缩放（捏合 / Ctrl·Cmd+wheel）。
      const rect = stage.getBoundingClientRect();
      const mx = e.clientX - rect.left, my = e.clientY - rect.top;
      const newZ = gestureZoom(vp.zoom, e.deltaY);
      const nextPan = gestureZoomPan(mx, my, vp.panX, vp.panY, newZ, vp.zoom);
      commitViewport({ zoom: newZ, ...nextPan });
    } else {
      // 原型 :7545-7546：裸滚轮 = 平移（双指滚动 dx/dy 原样，不缩放）。
      commitViewport({ ...vp, panX: vp.panX - e.deltaX, panY: vp.panY - e.deltaY });
    }
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    const stage = stageRef.current;
    if (!stage) return;
    const target = e.target as HTMLElement;
    if (target.closest(".canvas-hud-top") || target.closest(".canvas-tool-rail")
      || target.closest(".canvas-skill-popover") || target.closest(".canvas-empty-card")
      || target.closest("[data-node-float-ui]") || target.closest(".node-attached-composer")) return;
    const vp = viewportRef.current;
    // 分支顺序照原型 :7696-7749：port-out → frame-resize → frame-drag → node → pan → marquee。
    const portOut = target.closest("[data-port-out]") as HTMLElement | null;
    if (portOut) {
      e.preventDefault(); e.stopPropagation();
      stage.classList.add("wiring-active");
      dragOp.current = { type: "wire", fromId: portOut.dataset.portOut ?? "" };
      return;
    }
    const frameResize = target.closest("[data-frame-resize]") as HTMLElement | null;
    if (frameResize) {
      e.preventDefault(); e.stopPropagation();
      // fix1/F1：每次手势开始清零，避免上一次的 delta 被下一次「按下即松开」误用。
      frameResizeDeltaRef.current = { dx: 0, dy: 0 };
      const fr = boardRef.current.frames?.find((f) => f.id === frameResize.dataset.frameResize);
      if (fr) dragOp.current = { type: "frame-resize", frameId: fr.id, startX: e.clientX, startY: e.clientY, origW: fr.w, origH: fr.h };
      return;
    }
    const frameDrag = target.closest("[data-frame-drag]") as HTMLElement | null;
    if (frameDrag && !target.closest("button") && !target.closest("input")) {
      frameDeltaRef.current = { dx: 0, dy: 0 }; // 同上：新手势不继承旧 delta。
      const fr = boardRef.current.frames?.find((f) => f.id === frameDrag.dataset.frameDrag);
      if (fr) {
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
      let sel = selectedIds;
      if (e.shiftKey) sel = sel.includes(nid) ? sel.filter((x) => x !== nid) : [...sel, nid];
      else if (!sel.includes(nid)) sel = [nid];
      // CV-75 V05（INV-75-04 单一真相）：节点选中同样写回 store（原型 setCanvasBoardSelection）。
      selectNodes(sel);
      const starts: Record<string, { x: number; y: number }> = {};
      sel.forEach((id) => {
        const nd = nodesRef.current.find((n) => n.id === id);
        if (nd) starts[id] = { x: nd.x, y: nd.y };
      });
      dragOp.current = { type: "nodes", startX: e.clientX, startY: e.clientY, starts, ids: sel, moved: false };
      return;
    }
    if (tool === "hand" || spaceHeld.current || e.button === 1) {
      stage.classList.add("panning");
      dragOp.current = { type: "pan", startX: e.clientX, startY: e.clientY, origPanX: vp.panX, origPanY: vp.panY };
    } else if (e.button === 0) {
      // fix2/D6：仅左键在空白按下才起 marquee（AC-7）；右键 button=2（含触控板双指轻点）
      // 不建 dragOp，专走 onContextMenu，避免「右键同时框选又弹菜单」的原型 quirk。
      const rect = stage.getBoundingClientRect();
      dragOp.current = { type: "marquee", startX: e.clientX - rect.left, startY: e.clientY - rect.top, left: rect.left, top: rect.top, moved: false };
    }
  };

  useEffect(() => {
    // pointermove/up 挂 window（原型同款）：拖出 stage 仍能移动/落地。
    const onMove = (e: PointerEvent) => {
      const op = dragOp.current;
      if (!op) return;
      const vp = viewportRef.current;
      if (op.type === "pan") {
        // 高频只更新 DOM CSS 变量，不逐帧 dispatch（ADR-2 / p95）。
        const nx = op.origPanX + (e.clientX - op.startX), ny = op.origPanY + (e.clientY - op.startY);
        viewportRef.current = { ...vp, panX: nx, panY: ny };
        const stage = stageRef.current;
        if (stage) {
          stage.style.setProperty("--cv-pan-x", `${nx}px`);
          stage.style.setProperty("--cv-pan-y", `${ny}px`);
        }
      } else if (op.type === "nodes") {
        const dx = (e.clientX - op.startX) / vp.zoom, dy = (e.clientY - op.startY) / vp.zoom;
        if (Math.abs(dx) > 2 || Math.abs(dy) > 2) op.moved = true;
        if (!op.moved) return;
        setNodes((prev) => prev.map((n) => {
          const st = op.starts[n.id];
          if (!st || n.locked) return n;
          return {
            ...n,
            x: snapToGrid ? Math.round((st.x + dx) / 20) * 20 : Math.round(st.x + dx),
            y: snapToGrid ? Math.round((st.y + dy) / 20) * 20 : Math.round(st.y + dy),
          };
        }));
      } else if (op.type === "frame") {
        // fix1/F1：把「最后一次 move 的世界位移」存 ref，finishGesture 落地时读它，
        // 而不是读 store 快照 boardRef.current.frames（onMove 从不更新该快照 → dx/dy 恒 0）。
        const dx = (e.clientX - op.startX) / vp.zoom, dy = (e.clientY - op.startY) / vp.zoom;
        frameDeltaRef.current = { dx, dy };
        // 帧内节点同步位移的视觉预览（真实写回由 finishGesture 的 moveFrame dispatch）。
        setNodes((prev) => prev.map((n) => {
          const st = op.starts[n.id];
          return st ? { ...n, x: Math.round(st.x + dx), y: Math.round(st.y + dy) } : n;
        }));
      } else if (op.type === "frame-resize") {
        // fix1/F1：把屏幕总位移存 ref；落地时用 resizedFrameSize(origW,origH,dx,dy,zoom) 重算，
        // 不会再取 store 快照的 fr.w/fr.h 原值（那样会把尺寸还原）。
        frameResizeDeltaRef.current = { dx: e.clientX - op.startX, dy: e.clientY - op.startY };
        const sz = resizedFrameSize(op.origW, op.origH, e.clientX - op.startX, e.clientY - op.startY, vp.zoom);
        setLocalBoard((b) => ({ ...b, frames: (b.frames ?? []).map((f) => f.id === op.frameId ? { ...f, ...sz } : f) }));
      } else if (op.type === "marquee") {
        const cx = e.clientX - op.left, cy = e.clientY - op.top;
        if (Math.abs(cx - op.startX) > 4 || Math.abs(cy - op.startY) > 4) op.moved = true;
        // CV-75 V05（D-15 选项 A）：选框可视 —— 屏幕坐标（相对 stage）与原型 :7803-7813 同式。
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
        // 落地 pan 当前值（可能只改了 DOM 变量，未 setPan）——dispatch 一次。
        const stage = stageRef.current;
        const nx = op.origPanX + (e.clientX - op.startX), ny = op.origPanY + (e.clientY - op.startY);
        stage?.classList.remove("panning");
        dragOp.current = null;
        if (!Number.isNaN(nx) && (nx !== op.origPanX || ny !== op.origPanY)) {
          if (dispatchRef.current) dispatchRef.current({ type: "canvas/setViewport", boardId: boardIdRef.current, zoom: vp.zoom, panX: nx, panY: ny });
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
          d({ type: "canvas/addWire", boardId: boardIdRef.current, wireId: `w-${Date.now()}`, from: op.fromId, to: toId });
        }
        if (!d && toId && toId !== op.fromId) {
          setLocalBoard((b) => {
            if ((b.wires ?? []).some((w) => w.from === op.fromId && w.to === toId)) return b;
            return { ...b, wires: [...(b.wires ?? []), { id: `w-${Date.now()}`, from: op.fromId, to: toId }] };
          });
        }
        return;
      }
      if (op.type === "marquee") {
        dragOp.current = null;
        setMarquee(null);
        if (op.moved) {
          const cx = e.clientX - op.left, cy = e.clientY - op.top;
          const wx1 = (Math.min(op.startX, cx) - vp.panX) / vp.zoom, wy1 = (Math.min(op.startY, cy) - vp.panY) / vp.zoom;
          const wx2 = (Math.max(op.startX, cx) - vp.panX) / vp.zoom, wy2 = (Math.max(op.startY, cy) - vp.panY) / vp.zoom;
          const hit = nodesRef.current.filter((n) => {
            const w = nodeWidth(n), h = nodeHeight(n, measured);
            return n.x + w >= wx1 && n.x <= wx2 && n.y + h >= wy1 && n.y <= wy2;
          }).map((n) => n.id);
          setSelectedIds(hit);
          if (dispatchRef.current) dispatchRef.current({ type: "canvas/selectNodes", boardId: boardIdRef.current, nodeIds: hit });
        } else {
          // CV-75 V05（D-15 选项 A）：未拖动也要写回空选中集（消除本地/store 双源漂移）。
          selectNodes([]);
        }
        return;
      }
      // nodes / frame / frame-resize：统一落地（D5 也走这里）。
      finishGesture();
    };
    const onCancel = () => finishGesture(); // D5：中断 = 落地当前值，不回滚。
    const onBlur = () => { spaceHeld.current = false; finishGesture(); };
    const onKeyDown = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t?.closest?.("input, textarea, select, [contenteditable='true']")) return; // P7 输入态不劫持
      if (e.code === "Space") { spaceHeld.current = true; e.preventDefault(); return; }
      if (e.key === "Escape") {
        // AC-11：手势中 Escape = 落地当前值；右键菜单关闭不在此卡（归 CV-53）。
        if (dragOp.current) { finishGesture(); e.preventDefault(); }
        return;
      }
      if (!dragOp.current && (e.key === "v" || e.key === "V")) setTool("select");
      if (!dragOp.current && (e.key === "h" || e.key === "H")) setTool("hand");
    };
    const onKeyUp = (e: KeyboardEvent) => { if (e.code === "Space") spaceHeld.current = false; };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("blur", onBlur);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [finishGesture, snapToGrid, measured]);

  const onContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (target.closest(".canvas-hud-top") || target.closest(".canvas-tool-rail")) return;
    // AC-4/AC-5：真弹菜单由 CV-53 负责；本卡只记录右键命中目标（世界坐标正解由 gesture math 提供）。
    e.preventDefault();
    const stage = stageRef.current;
    if (!stage) return;
    const nodeEl = target.closest("[data-node-id]") as HTMLElement | null;
    stage.removeAttribute("data-context-node-world");
    stage.removeAttribute("data-context-blank");
    if (nodeEl) {
      const rect = stage.getBoundingClientRect();
      const vp = viewportRef.current;
      const worldX = (e.clientX - rect.left - vp.panX) / vp.zoom;
      const worldY = (e.clientY - rect.top - vp.panY) / vp.zoom;
      stage.setAttribute("data-context-node-world", `${Math.round(worldX)},${Math.round(worldY)}`);
    } else {
      stage.setAttribute("data-context-blank", "true");
    }
  };

  const onDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    // 原型 :7647-7648：不命中节点/HUD/rail/空态卡才建节点。
    if (target.closest("[data-node-id]") || target.closest(".canvas-hud-top")
      || target.closest(".canvas-tool-rail") || target.closest(".canvas-empty-card")
      || target.closest(".node-attached-composer") || target.closest(".canvas-skill-popover")) return;
    const stage = stageRef.current;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    const vp = viewportRef.current;
    const at = newNodeAt(e.clientX, e.clientY, rect.left, rect.top, vp.panX, vp.panY, vp.zoom, snapToGrid);
    const node: CanvasNode = {
      id: `cn-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      kind: "write", title: "Draft v1", x: at.x, y: at.y, w: 280,
      locked: false, version: "v1", body: "", locks: [],
    };
    const d = dispatchRef.current;
    if (d) d({ type: "canvas/createNode", boardId: boardIdRef.current, node });
    else setLocalBoard((b) => ({ ...b, nodes: [...(b.nodes ?? []), node] }));
    setNodes((prev) => [...prev, node]);
  };

  // 缩略图：原型 renderCanvasMinimapSvg()。
  let mini: { rects: { x: number; y: number; w: number; h: number; mem: boolean }[]; view: { x: number; y: number; w: number; h: number }; scale: number; ox: number; oy: number } | null = null;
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
      rects: nodes.map((n) => ({ x: n.x * scale + ox, y: n.y * scale + oy, w: Math.max(8, nodeWidth(n) * scale), h: Math.max(6, nodeHeight(n, measured) * scale), mem: n.kind === "memory" })),
      view: { x: (-pan.x / zoom) * scale + ox, y: (-pan.y / zoom) * scale + oy, w: (sw / zoom) * scale, h: (sh / zoom) * scale },
      // AC-20：点击 minimap 反算世界点所需的线性映射参数（原型 :7685-7689）。
      scale, ox, oy,
    };
  }

  const meta = selNode ? KIND_META[selNode.kind] ?? FALLBACK_META : null;
  const composerTop = selNode ? selNode.y + nodeHeight(selNode, measured) + 14 : 0;

  const populated = (
    <div className={`canvas-shell${inspectorOpen ? "" : " inspector-collapsed"}`}>
      <div
        ref={stageRef}
        className={`canvas-stage${tool === "hand" ? " hand-tool" : ""}`}
        data-testid="canvas-stage"
        style={{ "--cv-pan-x": px(pan.x), "--cv-pan-y": px(pan.y), "--cv-zoom": zoom, "--cv-grid": px(Math.max(10, 24 * zoom)) } as CSSProperties}
        onWheel={onWheel}
        onPointerDown={onPointerDown}
        onContextMenu={onContextMenu}
        onDoubleClick={onDoubleClick}
        onClick={(e) => {
          // CV-75 V05（D-15 选项 A）：点 stage 空白写回空选中集（store 单一真相）。
          if (e.target === e.currentTarget) selectNodes([]);
        }}
      >
        <div className="canvas-hud-top" data-testid="canvas-hud">
          <div className="canvas-hud-pill">
            <DarkSelect className="select hud-board-select" aria-label="Canvas board" value={board.id} onChange={(e) => { setBoardId(e.target.value); setSelectedIds([]); }}>
              {visibleBoards.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </DarkSelect>
            <button type="button" className="pill-btn pill-light pill-sm">Rename</button>
            <button type="button" className="pill-btn pill-light pill-sm">+ Board</button>
            {visibleBoards.length > 1 ? <button type="button" className="pill-btn pill-danger pill-sm">Delete</button> : null}
            <input className="input hud-search" type="search" value={query} placeholder="Filter nodes..." onChange={(e) => setQuery(e.target.value)} aria-label="Filter nodes" />
          </div>
          <div className="canvas-hud-pill">
            <button type="button" className="pill-btn pill-light pill-sm">Align</button>
            <button type="button" className="pill-btn pill-light pill-sm">Tidy</button>
            <button type="button" className={`pill-btn ${snapToGrid ? "pill-sky" : "pill-light"} pill-sm`} onClick={() => setSnapToGrid((v) => !v)}>Snap</button>
            <button type="button" className="pill-btn pill-light pill-sm" onClick={() => changeZoom(-0.15)} aria-label="Zoom out">-</button>
            <button type="button" className="hud-zoom-badge" title="Reset to 100%" onClick={resetZoom}>{Math.round(zoom * 100)}%</button>
            <button type="button" className="pill-btn pill-light pill-sm" onClick={() => changeZoom(0.15)} aria-label="Zoom in">+</button>
            <button type="button" className="pill-btn pill-light pill-sm" onClick={fit}>Fit</button>
            <DialogTrigger id="pickerDialog" testid="canvasDropLibBtn" className="pill-btn pill-sky pill-sm">+ Library</DialogTrigger>
            <button type="button" className="pill-btn pill-dark pill-sm" data-testid="canvasToggleInspBtn" onClick={() => setInspectorOpen((v) => !v)}>{inspectorOpen ? "Hide Panel" : "Inspector"}</button>
          </div>
        </div>

        <div className="canvas-tool-rail" data-testid="canvas-tool-rail">
          <span className="canvas-rail-grip" title="Drag to move" aria-hidden="true"><RailGrip /></span>
          <button type="button" className={`canvas-tool-btn${tool === "select" ? " active" : ""}`} data-testid="canvas-tool-0" title="Select (V)" onClick={() => setTool("select")}><UiIcon name="cursor" size={15} /></button>
          <button type="button" className={`canvas-tool-btn${tool === "hand" ? " active" : ""}`} data-testid="canvas-tool-1" title="Hand Pan (H)" onClick={() => setTool("hand")}><UiIcon name="hand" size={15} /></button>
          <button type="button" className="canvas-tool-btn" data-testid="canvas-tool-2" title="Add Frame"><UiIcon name="frame" size={15} /></button>
          <div className="canvas-tool-sep"></div>
          {ADD_TOOLS.map((t, i) => (
            <button type="button" key={t.kind} className="canvas-tool-btn" data-testid={`canvas-tool-${i + 3}`} title={`Add ${typeLabel(t.kind)} node`}><UiIcon name={t.icon} size={15} /></button>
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
          {frames.map((f) => (
            <div key={f.id} className={`canvas-frame frame-${f.tint}`} data-frame-id={f.id} style={{ left: px(f.x), top: px(f.y), width: px(f.w), height: px(f.h) }}>
              <div className="canvas-frame-header" data-frame-drag={f.id}>
                <span className="frame-title">{f.title}</span>
                <div className="od-cluster frame-tools"><span className="frame-section-label">Section</span></div>
              </div>
              <div className="canvas-frame-resize" data-frame-resize={f.id} aria-hidden="true">↘</div>
            </div>
          ))}
          <svg className="canvas-wires" data-testid="canvas-wires" aria-hidden="true">
            <defs>
              <marker id="wireArrowSky" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0,1 L7,4 L0,7 Z" style={{ fill: "var(--wire-base)" }} /></marker>
              <marker id="wireArrowGreen" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0,1 L7,4 L0,7 Z" style={{ fill: "var(--wire-lock)" }} /></marker>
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
              return (
                <g key={w.id} data-wire-id={w.id} data-testid={`canvas-wire-${w.id}`}>
                  <path className="wire-line" d={d} fill="none" style={{ stroke: isMem ? "var(--wire-lock)" : "var(--wire-base)", strokeWidth: isMem ? 2 : 2.2 }} strokeDasharray={isMem ? "4 5" : undefined} markerEnd={isMem ? "url(#wireArrowGreen)" : "url(#wireArrowSky)"} />
                </g>
              );
            })}
          </svg>
          {nodes.map((n) => {
            const isSel = selectedIds.includes(n.id);
            const dimmed = q && !`${n.title} ${n.body} ${n.kind}`.toLowerCase().includes(q);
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
                  // Shift 多选由 pointerdown 处理（原型同款，点击不得压平多选集）。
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
                  </div>
                  <button type="button" className="pill-btn pill-light pill-sm node-lock-btn" aria-label={n.locked ? "Locked" : "Lock"} data-testid={`canvasNodeLock-${n.id}`} onClick={() => toggleNodeLock(n.id)}><UiIcon name={n.locked ? "lock" : "unlock"} size={11} /></button>
                </div>
                <div className="canvas-node-title" data-testid={`canvas-node-title-${n.id}`}>{n.title}</div>
                <NodeBody node={n} />
                {n.locks.length ? (
                  <div className="od-cluster node-locks">
                    {n.locks.map((l) => <span key={l} className="badge-pill badge-neutral node-lock-pill">{l}</span>)}
                  </div>
                ) : null}
              </div>
            );
          })}

          {selNode && meta ? (
            <>
              <div className="node-float-toolbar" data-node-float-ui="1" style={{ left: px(selNode.x), top: px(Math.max(-52, selNode.y - 46)) }}>
                {/* CV-75 V27（D-14 选项 A）：六钮全部真接线（原型 data-node-quick-act /
                    data-canvas-chain-next / data-canvas-fork / data-canvas-lock-node /
                    data-canvas-send-studio / #canvasFloatDeleteBtn）。 */}
                <button type="button" className="pill-btn pill-dark pill-sm float-act" data-testid="canvasFloatAct" onClick={() => runNodeGeneration("generate")}><UiIcon name="sparkles" size={11} /> {meta.act}</button>
                <button type="button" className="pill-btn pill-sky pill-sm float-pill" data-testid="canvasFloatChain" onClick={chainNext}>Chain ›</button>
                <button type="button" className="pill-btn pill-light pill-sm float-pill" data-testid="canvasNodeFork" data-canvas-fork onClick={forkNode}>Fork</button>
                <button type="button" className="pill-btn pill-light pill-sm float-pill" data-testid="canvasFloatLock" onClick={() => toggleNodeLock(selNode.id)}>{selNode.locked ? "Locked" : "Lock"}</button>
                <button type="button" className="pill-btn pill-outline pill-sm float-pill" data-testid="canvasFloatStudio" onClick={sendClusterToStudio}>Studio</button>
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
                  {nodes.filter((n) => n.id !== selNode.id).slice(0, 4).map((n) => (
                    <button type="button" key={n.id} className="kbd-chip composer-ref">@{n.title.slice(0, 14)}</button>
                  ))}
                </div>
                <textarea className="textarea composer-prompt" rows={2} data-testid="canvasComposerPrompt" value={composerPrompt} onChange={(e) => setComposerPrompt(e.target.value)} placeholder={`Describe changes for this ${selNode.kind} node (type @ or click preset above)...`}></textarea>
                {selNode.kind === "write" && selDraftId ? (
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
                        <span>草稿已被其他修改更新</span>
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
                          加载最新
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
                          覆盖保存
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
                    <span>未配置写作引擎</span>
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
                      前往 Settings
                    </button>
                  </div>
                ) : null}
                <div className="od-row" data-testid="canvasGenStatus" style={{ fontSize: "11px", color: "var(--ink-muted)", minHeight: "14px" }}>
                  {genStream ? <span data-testid="canvasGenStream">{genStream.slice(-120)}</span> : null}
                  {genInFlight ? <span data-testid="canvasGenPhase">{genPhase === "queued" ? "排队中…" : "生成中…"}</span> : null}
                </div>
                <div className="od-row composer-actions">
                  <div className="od-cluster composer-actions-left">
                    <button type="button" className="pill-btn pill-light pill-sm composer-small"><UiIcon name="upload" size={11} /> Upload</button>
                    <button type="button" className="pill-btn pill-light pill-sm composer-small">+ Lib</button>
                    <DarkSelect
                      className="select composer-select"
                      aria-label="Node engine"
                      value={eng?.engine_id ?? ""}
                      onChange={(e) => {
                        if (e.target.value) dispatch?.({ type: "home/setEngine", engineId: e.target.value });
                      }}
                    >
                      {engines.length ? engines.map((e) => (
                        <option key={e.engine_id} value={e.engine_id}>{engineKindLabel(e)} · {e.name}</option>
                      )) : <option value="">未配置引擎</option>}
                    </DarkSelect>
                    <DarkSelect className="select composer-select" aria-label="Node ratio" defaultValue={selNode.aspectRatio ?? meta.ratios[0]}>
                      {meta.ratios.map((r) => <option key={r} value={r}>{r}</option>)}
                    </DarkSelect>
                  </div>
                  <div className="od-cluster composer-actions-right">
                    <button type="button" className="pill-btn pill-outline pill-sm composer-small" data-testid="canvasNodeGenerate" data-node-quick-act="generate" onClick={() => runNodeGeneration("generate")}>Generate</button>
                    <button type="button" className="pill-btn pill-sky pill-sm composer-small" data-testid="canvasNodeForkComposer" data-canvas-fork onClick={forkNode}>Fork</button>
                    <button type="button" className="pill-btn pill-dark pill-sm composer-run" data-testid="canvasNodeRefine" data-node-quick-act="refine" onClick={() => runNodeGeneration("refine")}>Refine</button>
                  </div>
                </div>
              </div>
            </>
          ) : null}
        </div>

        {/* CV-75 V05（D-15 选项 A）：选框可视（原型 #canvasMarqueeEl hidden + 屏幕坐标定位）。 */}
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
          // AC-20 / 原型 :7685-7689：点 minimap 某点 → 该世界点平移到 stage 中心，zoom 不变。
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
                <div className="side-target" data-testid="canvas-inspector-target">{selNode ? selNode.title : `Select a node or Shift-click to scope`}</div>
                <div className="od-cluster side-context">
                  {contextNodes.length
                    ? contextNodes.map((cn) => <span key={cn.id} className={`badge-pill ${cn.kind === "memory" ? "badge-active" : "badge-neutral"}`}>{cn.title}</span>)
                    : <span className="section-sub">Click a node to inspect upstream Memory &amp; wire context.</span>}
                </div>
              </div>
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
                          未知价按上限继续（费用自付）
                        </label>
                        {/* Prompt 只读展示，取自 prompt_source_node_id 节点文本，供用户可见确认 */}
                        <div className="section-sub" data-testid="canvas-video-prompt-preview">Prompt（只读确认）：{selNode.body}</div>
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
                  <div>
                    <label className="field-label" htmlFor="canvasInspTitle">Node Title</label>
                    <input className="input" id="canvasInspTitle" data-testid="canvas-inspector-title" type="text" readOnly value={selNode.title} />
                  </div>
                  <div>
                    <label className="field-label" htmlFor="canvasInspBody">Content / Craft Notes</label>
                    <textarea className="textarea" id="canvasInspBody" data-testid="canvas-inspector-body" rows={4} readOnly value={selNode.body}></textarea>
                  </div>
                  <div>
                    <div className="field-label">Consistency Locks</div>
                    <div className="od-cluster side-locks">
                      {/* fix1 B1-F5：原型 Consistency Locks 标签带 ×（写回属 M2，这里只还原外观）。 */}
                      {selNode.locks.map((lk) => (
                        <span key={lk} className="hashtag-pill" data-testid="canvas-lock-pill">
                          {lk} <button type="button" aria-label="Remove lock">×</button>
                        </span>
                      ))}
                    </div>
                    <div className="od-row side-lock-row">
                      <input className="input side-lock-input" type="text" placeholder="Add lock (e.g. Scarf Blue)" aria-label="Add lock" />
                      <button type="button" className="pill-btn pill-light pill-sm" data-testid="canvasInspectorLock" onClick={() => toggleNodeLock(selNode.id)}>{selNode.locked ? "Locked" : "Lock"}</button>
                    </div>
                  </div>
                  <div className="od-cluster">
                    <button type="button" className="pill-btn pill-sky pill-sm" data-testid="canvasInspectorFork" data-canvas-fork onClick={forkNode}><UiIcon name="fork" size={12} /> Fork</button>
                    <button type="button" className="pill-btn pill-dark pill-sm" data-testid="canvasInspectorStudio" onClick={sendClusterToStudio}><UiIcon name="edit" size={12} /> Send Cluster → Studio</button>
                    <button type="button" className="pill-btn pill-danger pill-sm" data-testid="canvasInspectorDelete" aria-label="Delete node" onClick={deleteSelectedNodes}><UiIcon name="trash" size={12} /></button>
                  </div>
                </>
              ) : null}
            </div>
          ) : (
            <div className="od-stack side-stack">
              <div className="card-subtle"><div className="field-label">Canvas → Closed-Loop Workflow</div><p className="section-sub">Freeze refined nodes and promote them into a 3-layer Workflow: <strong>1. Memory Bible</strong> → <strong>2. Dynamic Input Slots</strong> → <strong>3. Auto-Gate &amp; Loop</strong>.</p></div>
              <div className="card-subtle od-stack summary-card"><strong className="summary-title">Board Summary</strong><div className="summary-line">{nodes.length} nodes · {wires.length} wires · {nodes.filter((n) => n.locked).length} locked</div></div>
              <DialogTrigger id="promoteWorkflowDialog" testid="canvasPromoteBtn" className="pill-btn pill-dark promote-btn"><UiIcon name="workflow" size={14} /> Lock &amp; Promote to Workflow</DialogTrigger>
            </div>
          )}
        </aside>
      ) : null}
      <SecretUnlockModal
        engineId={unlockEngineId}
        onCancel={() => setUnlockEngineId(null)}
        onUnlocked={() => {
          const targetId = unlockEngineId;
          setUnlockEngineId(null);
          const pending = pendingNodeGenRef.current;
          if (targetId && pending) {
            startNodeGeneration(pending.action, pending.targetId, "api", targetId, pending.oneLiner, pending.existingDraftId);
          }
        }}
      />
    </div>
  );

  return (
    <PageFrame id="canvas" title="Canvas" subtitle="Optional spatial board · sketch structure before it becomes a workflow" badge={wb.projects.find((p) => p.id === wb.activeProjectId)?.name} canvasMode>
      <PageStates
        {...stateFlags(state, ERROR)}
        emptyTitle="在画布任意位置双击即可创建节点"
        emptyBody="从空白卡片开始、拖入本地文件，或从下方 starter 生成一组相连节点。"
        emptyActions={
          <>
            {["文案与脚本", "图片帧", "视频镜头", "音频与音乐"].map((label) => (
              <button key={label} type="button" className="pill-btn pill-light pill-sm">{label}</button>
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
