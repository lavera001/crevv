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

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { MOCK_WORKBENCH, type CanvasBoard, type CanvasNode } from "../../bridge-contract.draft";
import { PLUGIN_DEFINITIONS } from "../../lib/plugins";
import { runCanvasPlugin, type CanvasPluginOutcome } from "../../lib/pluginCanvas";
import { PageStates } from "../ui/PageStates";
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
  const wb = MOCK_WORKBENCH;
  const canvas = wb.canvas;
  const wsBoards = canvas.boards.filter((b) => !b.workspaceId || b.workspaceId === wb.activeWorkspaceId);
  const visibleBoards = wsBoards.length ? wsBoards : canvas.boards;
  const [boardId, setBoardId] = useState(canvas.activeBoardId);
  const board = visibleBoards.find((b) => b.id === boardId) ?? visibleBoards[0];
  const [selectedIds, setSelectedIds] = useState<string[]>(board.selectedNodeIds ?? []);
  const [tool, setTool] = useState(board.tool);
  const [snapToGrid, setSnapToGrid] = useState(board.snapToGrid);
  const [inspectorOpen, setInspectorOpen] = useState(canvas.inspectorOpen);
  const [sideTab, setSideTab] = useState(canvas.sideTab);
  const [zoom, setZoom] = useState(board.zoom);
  const [pan, setPan] = useState({ x: board.panX, y: board.panY });
  const [query, setQuery] = useState(canvas.searchQuery);
  const [skillOpen, setSkillOpen] = useState(false);
  const [measured, setMeasured] = useState<Record<string, number>>({});
  const [preset, setPreset] = useState(canvas.nodeComposerPreset);
  // 阶段 B：本地节点表作为渲染源；插件产物节点直接插入这里，不回退 mock 快照。
  const [nodes, setNodes] = useState<CanvasNode[]>(() => [...(board.nodes ?? [])]);
  const [pluginId, setPluginId] = useState("card-quote");
  const [pluginKey, setPluginKey] = useState("");
  const [variants, setVariants] = useState(1);
  const [pluginOutcome, setPluginOutcome] = useState<CanvasPluginOutcome | null>(null);
  const [runningPlugin, setRunningPlugin] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null);
  const worldRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setNodes([...(board.nodes ?? [])]);
    setPluginOutcome(null);
  }, [boardId]);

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
  const contextNodes = selectedIds.length ? upstreamContext({ ...board, nodes }, selectedIds) : [];
  const q = query.trim().toLowerCase();

  const runSelectedPlugin = async () => {
    if (!selNode || runningPlugin) return;
    setRunningPlugin(true);
    setPluginOutcome(null);
    const outcome = await runCanvasPlugin(pluginId, selNode, { apiKey: pluginKey, n: variants });
    setRunningPlugin(false);
    setPluginOutcome(outcome);
    if (outcome.ok && outcome.nodes.length) setNodes((prev) => [...prev, ...outcome.nodes]);
  };

  const changeZoom = (z: number) => setZoom(Math.max(0.3, Math.min(1.6, Math.round(z * 100) / 100)));
  const fit = () => {
    const stage = stageRef.current;
    if (!stage) {
      setPan({ x: 40, y: 40 });
      setZoom(1);
      return;
    }
    // CV-51 T2：Fit 公式收敛到纯函数 fitViewport（与原型逐字一致，避免公式漂移）。
    const vp = fitViewport(
      nodes, stage.clientWidth, stage.clientHeight,
      (n) => ({ w: nodeWidth(n as CanvasNode), h: nodeHeight(n as CanvasNode, measured) }),
    );
    setZoom(vp.zoom);
    setPan({ x: vp.panX, y: vp.panY });
  };

  // 缩略图：原型 renderCanvasMinimapSvg()。
  let mini: { rects: { x: number; y: number; w: number; h: number; mem: boolean }[]; view: { x: number; y: number; w: number; h: number } } | null = null;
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
        onClick={(e) => {
          if (e.target === e.currentTarget) setSelectedIds([]);
        }}
      >
        <div className="canvas-hud-top" data-testid="canvas-hud">
          <div className="canvas-hud-pill">
            <select className="select hud-board-select" aria-label="Canvas board" value={board.id} onChange={(e) => { setBoardId(e.target.value); setSelectedIds([]); }}>
              {visibleBoards.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
            <button type="button" className="pill-btn pill-light pill-sm">Rename</button>
            <button type="button" className="pill-btn pill-light pill-sm">+ Board</button>
            {visibleBoards.length > 1 ? <button type="button" className="pill-btn pill-danger pill-sm">Delete</button> : null}
            <input className="input hud-search" type="search" value={query} placeholder="Filter nodes..." onChange={(e) => setQuery(e.target.value)} aria-label="Filter nodes" />
          </div>
          <div className="canvas-hud-pill">
            <button type="button" className="pill-btn pill-light pill-sm">Align</button>
            <button type="button" className="pill-btn pill-light pill-sm">Tidy</button>
            <button type="button" className={`pill-btn ${snapToGrid ? "pill-sky" : "pill-light"} pill-sm`} onClick={() => setSnapToGrid((v) => !v)}>Snap</button>
            <button type="button" className="pill-btn pill-light pill-sm" onClick={() => changeZoom(zoom - 0.1)} aria-label="Zoom out">-</button>
            <button type="button" className="hud-zoom-badge" title="Reset to 100%" onClick={() => changeZoom(1)}>{Math.round(zoom * 100)}%</button>
            <button type="button" className="pill-btn pill-light pill-sm" onClick={() => changeZoom(zoom + 0.1)} aria-label="Zoom in">+</button>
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
          <button type="button" className={`canvas-tool-btn skill-accent${skillOpen ? " active" : ""}`} data-testid="canvas-tool-9" title="Skill Marketplace" onClick={() => setSkillOpen((v) => !v)}><UiIcon name="sparkles" size={15} /></button>
          {skillOpen ? (
            <div className="canvas-skill-popover" data-testid="canvasSkillPopover">
              <div className="od-row skill-pop-head"><strong className="skill-pop-title"><UiIcon name="sparkles" size={13} /> Skill Marketplace</strong><button type="button" className="pill-btn pill-light pill-sm skill-pop-close" aria-label="Close" onClick={() => setSkillOpen(false)}>×</button></div>
              <input className="input skill-pop-search" type="search" placeholder="Search craft & check skills..." aria-label="Search skills" />
              <div className="od-stack skill-pop-list">
                {canvas.skills.map((sk) => (
                  <div key={sk.id} className="card-subtle od-row skill-pop-row">
                    <div><strong className="skill-pop-name">{sk.name}</strong><div className="skill-pop-desc">{sk.desc}</div></div>
                    <button type="button" className={`pill-btn pill-sm skill-pop-toggle ${sk.enabled ? "pill-dark" : "pill-light"}`}>{sk.enabled ? "Active" : "Enable"}</button>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>

        <div className="canvas-world" ref={worldRef}>
          {frames.map((f) => (
            <div key={f.id} className={`canvas-frame frame-${f.tint}`} style={{ left: px(f.x), top: px(f.y), width: px(f.w), height: px(f.h) }}>
              <div className="canvas-frame-header">
                <span className="frame-title">{f.title}</span>
                <div className="od-cluster frame-tools"><span className="frame-section-label">Section</span></div>
              </div>
              <div className="canvas-frame-resize" aria-hidden="true">↘</div>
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
                  setSelectedIds([n.id]);
                }}
              >
                <div className="node-port in" aria-hidden="true"></div>
                <div className="node-port out" aria-hidden="true"></div>
                <div className="od-row node-head">
                  <div className="od-cluster node-badges">
                    <span className={`badge-pill ${KIND_BADGE[n.kind] ?? "badge-neutral"}`}>{typeLabel(n.kind)}</span>
                    <span className="node-version">{n.version || "v1"}</span>
                  </div>
                  <button type="button" className="pill-btn pill-light pill-sm node-lock-btn" aria-label={n.locked ? "Locked" : "Lock"}><UiIcon name={n.locked ? "lock" : "unlock"} size={11} /></button>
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
              <div className="node-float-toolbar" style={{ left: px(selNode.x), top: px(Math.max(-52, selNode.y - 46)) }}>
                <button type="button" className="pill-btn pill-dark pill-sm float-act"><UiIcon name="sparkles" size={11} /> {meta.act}</button>
                <button type="button" className="pill-btn pill-sky pill-sm float-pill">Chain ›</button>
                <button type="button" className="pill-btn pill-light pill-sm float-pill">Fork</button>
                <button type="button" className="pill-btn pill-light pill-sm float-pill">{selNode.locked ? "Locked" : "Lock"}</button>
                <button type="button" className="pill-btn pill-outline pill-sm float-pill" onClick={() => navigateTo("studio")}>Studio</button>
                <button type="button" className="pill-btn pill-danger pill-sm float-delete" aria-label="Delete node">×</button>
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
                <textarea className="textarea composer-prompt" rows={2} placeholder={`Describe changes for this ${selNode.kind} node (type @ or click preset above)...`}></textarea>
                <div className="od-row composer-actions">
                  <div className="od-cluster composer-actions-left">
                    <button type="button" className="pill-btn pill-light pill-sm composer-small"><UiIcon name="upload" size={11} /> Upload</button>
                    <button type="button" className="pill-btn pill-light pill-sm composer-small">+ Lib</button>
                    <select className="select composer-select" aria-label="Node engine" defaultValue={wb.homeEngineId}>
                      {(wb.homeEngines ?? []).map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
                    </select>
                    <select className="select composer-select" aria-label="Node ratio" defaultValue={selNode.aspectRatio ?? meta.ratios[0]}>
                      {meta.ratios.map((r) => <option key={r} value={r}>{r}</option>)}
                    </select>
                  </div>
                  <div className="od-cluster composer-actions-right">
                    <button type="button" className="pill-btn pill-outline pill-sm composer-small">Generate</button>
                    <button type="button" className="pill-btn pill-sky pill-sm composer-small">Fork</button>
                    <button type="button" className="pill-btn pill-dark pill-sm composer-run">Refine</button>
                  </div>
                </div>
              </div>
            </>
          ) : null}
        </div>

        <div className="canvas-hud-bottom">
          <span className="canvas-hud-pill hud-hint">Pinch zoom · Two-finger pan · Space+drag · Double-click board · Drop files</span>
        </div>
        <div className="canvas-minimap" data-testid="canvas-minimap">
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
                    <select className="select" aria-label="Canvas plugin" data-testid="canvas-plugin-select" value={pluginId} onChange={(e) => { setPluginId(e.target.value); setPluginOutcome(null); }}>
                      {PLUGIN_DEFINITIONS.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                    </select>
                    {pluginId === "ai-image-gen" ? (
                      <>
                        <input className="input" type="password" aria-label="Image key" data-testid="canvas-plugin-key" placeholder="Your image key (BYOK)" value={pluginKey} onChange={(e) => setPluginKey(e.target.value)} />
                        <input className="input" type="number" min={1} aria-label="Variant count" data-testid="canvas-plugin-variants" value={variants} onChange={(e) => setVariants(Number(e.target.value) || 1)} />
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
                      <button type="button" className="pill-btn pill-light pill-sm">Lock</button>
                    </div>
                  </div>
                  <div className="od-cluster">
                    <button type="button" className="pill-btn pill-sky pill-sm"><UiIcon name="fork" size={12} /> Fork</button>
                    <button type="button" className="pill-btn pill-dark pill-sm" onClick={() => navigateTo("studio")}><UiIcon name="edit" size={12} /> Send Cluster → Studio</button>
                    <button type="button" className="pill-btn pill-danger pill-sm" aria-label="Delete node"><UiIcon name="trash" size={12} /></button>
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
