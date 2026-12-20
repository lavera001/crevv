/**
 * studio.tsx — Studio 页（原型 renderStudio() 默认态的原样移植）
 *
 * 负责：顶部 mode pills 与动作行、Format/Layers habit 条、左侧 write 舞台
 * （scenario seg-tabs / gen drawer / 标题与正文 / Craft·Clear 行）、右侧
 * Distribute tab（Distribution plan 头、渠道 chips、已选目的地行、Coming soon、
 * auto-approve 与发布动作），以及三态。
 * 不负责：样式（studio.css.ts）；其它 mode（picture/video/audio/music）与右 tab
 * 的非默认渲染、真实的生成 / 发布 / bridge；三态机制、路由与外壳。
 * 存在理由：Studio 默认落在 write + distribute，DOM 与类名照搬原型，皮肤级联才一致。
 * 测试契约保留：studio-mode-pills / studio-habit-bar / studio-grid / studio-seg-tabs /
 * studio-skeleton / 空态文案；触发器：studioScheduleBtn（calendarDialog）、
 * studioPromoteWorkflowBtn（promoteWorkflowDialog）。
 * 数据全部来自 bridge-contract.draft.ts 的 mock。
 */

import { MOCK_CALENDAR, MOCK_DESTINATIONS, MOCK_WORKBENCH, type StudioState } from "../../bridge-contract.draft";
import { useRef, useState, type ChangeEvent, type KeyboardEvent } from "react";
import {
  createDraftSession,
  type DraftPhase,
  type DraftSessionController,
} from "../../lib/draftSession";
import {
  useWorkbenchDataOptional,
  useWorkbenchDispatchOptional,
} from "../state/WorkbenchProvider";
import type { StudioMode, WorkbenchAction } from "../state/actions";
import { PageStates } from "../ui/PageStates";
import { DialogTrigger } from "../dialogs/Trigger";
import { PLATFORM_NAME, PLATFORM_SHORT, PlatformMark, UiIcon } from "../icons";
import { ActionButton, Block, PageFrame, stateFlags, type ViewState } from "./shared";

const ERROR = "工作台草稿加载失败：请重试或重启核心";

/// 原型 typeLabel()：Studio 模式的展示名。
function typeLabel(kind: string): string {
  const labels: Record<string, string> = { write: "Draft", picture: "Image", video: "Video", audio: "Audio", music: "Music" };
  return labels[kind] ?? kind;
}

/// 原型 WRITE_SCENARIOS()：write 模式的草稿体裁。
const WRITE_SCENARIOS = [
  { id: "article", label: "Article / Essay" },
  { id: "novel", label: "Novel Chapter" },
  { id: "film-script", label: "Film / Anim Script" },
  { id: "short-video", label: "Short-Video Script" },
];

/// 原型 POST_HABITS()：格式惯性预设。
const POST_HABITS = [
  { id: "text-only", label: "Text only" },
  { id: "text-pics", label: "Text + photos" },
  { id: "text-video", label: "Text + video" },
  { id: "article-media", label: "Article + photos + video" },
  { id: "audio-mix", label: "Audio / music" },
];

/// 原型 countWords()。
function countWords(text: string): number {
  const s = String(text || "").trim();
  if (!s) return 0;
  return s.split(/\s+/).length;
}

/// 原型 resolvePostHabit()：按 bundleLayers 精确匹配惯性预设。
function resolvePostHabit(layers: Record<string, boolean>): string {
  const hit = POST_HABITS.find((hb) => {
    const l = LAYER_IDS.map((id) => (HABIT_LAYERS[hb.id] as Record<string, boolean> | undefined)?.[id]);
    return LAYER_IDS.every((id, i) => l[i] === Boolean(layers[id]));
  });
  return hit?.id ?? "custom";
}

const LAYER_IDS = ["write", "picture", "video", "audio", "music"];
const HABIT_LAYERS: Record<string, Record<string, boolean>> = {
  "text-only": { write: true, picture: false, video: false, audio: false, music: false },
  "text-pics": { write: true, picture: true, video: false, audio: false, music: false },
  "text-video": { write: true, picture: false, video: true, audio: false, music: true },
  "article-media": { write: true, picture: true, video: true, audio: false, music: true },
  "audio-mix": { write: true, picture: false, video: false, audio: true, music: true },
};

/// 原型 renderPlatformIcon()/分发行的平台名（PLATFORM_NAME 已对齐原型 PLATFORMS 全表）。
const PLATFORM_TITLE = PLATFORM_NAME;

/// 原型 fmtChevron：habit chip / Craft 按钮的下拉箭头（内联 svg，10/11px 两档）。
function Chevron({ size, rotated = false }: { size: number; rotated?: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={2.4}
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ marginLeft: 1, transition: "transform .15s", ...(rotated ? { transform: "rotate(180deg)" } : {}) }}
    >
      <polyline points="18 15 12 9 6 15" />
    </svg>
  );
}

function SkeletonStudio() {
  return (
    <div data-testid="studio-skeleton" className="studio-grid">
      <Block w="100%" h={320} id="skeleton-studio-stage" />
      <Block w="100%" h={320} id="skeleton-studio-tabs" />
    </div>
  );
}

export function StudioView({ state = "populated" }: { state?: ViewState }) {
  // CV-50：有 Provider 读写 store；无 Provider（纯视觉单测）降级 MOCK，外观零漂移。
  const store = useWorkbenchDataOptional();
  const dispatch = useWorkbenchDispatchOptional();
  const wb = (store ?? MOCK_WORKBENCH) as unknown as typeof store & object;
  const act = (a: WorkbenchAction) => dispatch?.(a);
  // CV-50 T11：图片槽选择是会话临时态（原型 s.activePicIdx 存 state，容器字段未冻结扩展）。
  const [activePicIdx, setActivePicIdx] = useState(0);
  const [previewIndex, setPreviewIndex] = useState(0);
  // CV-54 X02：会话态只存组件 ref/local state，流式帧绝不 dispatch reducer（AC-13）。
  const sessionRef = useRef<DraftSessionController | null>(null);
  const streamRef = useRef("");
  const [draftPhase, setDraftPhase] = useState<DraftPhase>("idle");
  const [streamText, setStreamText] = useState("");
  const [draftError, setDraftError] = useState<string | null>(null);
  const s: StudioState = wb.studio;
  const per = wb.personas.find((p) => p.id === wb.activePersonaId) ?? wb.personas[0];
  const personaAccounts = per.accounts ?? {};
  const layers: Record<string, boolean> = s.bundleLayers;
  const activeLayerCount = Object.values(layers).filter(Boolean).length;
  const gallery = s.pictureGallery;
  const genPrompts = s.genPrompts ?? { write: "", picture: "", video: "", audio: "", music: "" };

  // 原型 syncPostHabitFromLayers + derivedFormat()：prj-1 无已发布事件 → 落到项目惯性。
  const postHabit = resolvePostHabit(layers);
  const isCustomHabit = postHabit === "custom";
  const curFmt = !isCustomHabit ? POST_HABITS.find((hb) => hb.id === postHabit) ?? null : null;
  const fmtLabel = curFmt ? curFmt.label : "Custom mix";
  // 原型 habitFormatStats(prj-1) 无 published 事件，prj-1.habit = 'text-pics' 命中。
  const fmtNote = isCustomHabit
    ? "No preset matches these layers — pick a format to keep it reusable."
    : s.formatPinned
      ? "Pinned to this format. Switch back to Auto to follow your posts again."
      : "Matches this project's usual format.";

  // 原型 buildDistributePanelHtml() 的目的地数据。
  const readyClis = new Set(wb.settings.platformClis.filter((c) => c.status === "Ready").map((c) => c.destination));
  const hasAdapter = (id: string) => {
    const d = MOCK_DESTINATIONS.find((x) => x.id === id);
    return Boolean(d?.adapter || d?.byo || readyClis.has(id));
  };
  const connectedChannels = MOCK_DESTINATIONS.filter((d) => personaAccounts[d.id]?.connected);
  const selected = s.selectedPlatforms.filter((id) => connectedChannels.some((c) => c.id === id));
  const reachable = MOCK_DESTINATIONS.filter((d) => !personaAccounts[d.id]?.connected && hasAdapter(d.id));
  const soon = MOCK_DESTINATIONS.filter((d) => !personaAccounts[d.id]?.connected && !hasAdapter(d.id));

  const planName = (s as StudioState & { planName?: string }).planName || `${(s.title || "Untitled post").slice(0, 34)} · distribution`;
  const auto = Boolean((s as StudioState & { autoApprove?: boolean }).autoApprove); // 原型默认 autoApprove: false

  /// 原型 distributeStatusFor()：标题命中日历事件才升级状态。
  const distributeStatusFor = (pid: string): { state: string; label: string } => {
    const title = String(s.title || "").trim();
    const hit = MOCK_CALENDAR.events.find((ev) => String(ev.title || "").trim() === title && (ev.platforms || []).includes(pid));
    if (!hit) return { state: "preview", label: "Preview only" };
    if (hit.status === "published") return { state: "published", label: "Published" };
    if (hit.status === "scheduled") return { state: "scheduled", label: "Scheduled" };
    return { state: "draft", label: "Draft slot" };
  };

  const wc = countWords(s.body);
  const readMin = Math.max(1, Math.ceil(wc / 180));
  const scenarioLabel = WRITE_SCENARIOS.find((x) => x.id === s.writeScenario) ?? WRITE_SCENARIOS[0];

  /// CV-54 X02（AC-CV54-2）：仅 write 模式接 core 草稿生成。
  /// 乐观态/流式帧只写本地 state + ref；终态一次性 dispatch 写回标题/正文（不进 reducer 高频帧）。
  const inFlight = draftPhase === "queued" || draftPhase === "waiting" || draftPhase === "streaming";

  function generateDraft(): void {
    if (s.mode !== "write" || inFlight) return;
    setDraftError(null);
    streamRef.current = "";
    setStreamText("");
    const prompt = (genPrompts.write ?? "").trim() || `A ${scenarioLabel.label.toLowerCase()} about morning light`;
    const engineRows = (wb as unknown as { homeEngines?: Array<{ id: string; kind: string }> }).homeEngines ?? [];
    const engineEntry = engineRows.find((e) => e.id === wb.homeEngineId);
    const engine = engineEntry?.kind?.toLowerCase() === "llm" ? "api" : "cli";
    const engineId = wb.homeEngineId ?? "cli-crevv";

    const session = createDraftSession({
      engine,
      engineId,
      oneLiner: prompt,
      ...(per?.name ? { persona: per.name } : {}),
      pollIntervalMs: 120,
      onPhase: (phase) => setDraftPhase(phase),
      onFrame: (frame) => {
        // 本地 ref 累积；local state 只用于可见流式回显，不 dispatch reducer。
        if (typeof frame.text === "string" && frame.text.length) {
          streamRef.current += frame.text;
          setStreamText(streamRef.current);
        }
      },
      onError: (hint) => {
        setDraftError(hint);
        act({ type: "ui/toast", text: hint });
      },
      onTerminal: (snap) => {
        if (snap.phase === "succeeded") {
          act({ type: "history/checkpoint", label: "Generate draft" });
          const lines = snap.text.split("\n").filter(Boolean);
          act({ type: "studio/setTitle", title: (lines[0] ?? prompt).slice(0, 60) });
          act({ type: "studio/setBody", body: snap.text || prompt });
          streamRef.current = "";
          setStreamText("");
        } else if (snap.phase === "cancelled") {
          act({ type: "ui/toast", text: `已停止，保留 ${snap.keptChars} 字草稿` });
        } else if (snap.phase === "failed") {
          act({ type: "ui/toast", text: `${snap.error ?? "生成失败：请重试或检查引擎配置"}（原草稿已保留）` });
        }
      },
    });
    sessionRef.current = session;
    void session.start();
  }

  function cancelDraft(): void {
    void sessionRef.current?.cancel();
  }

  function retryDraft(): void {
    if (inFlight) return;
    setDraftError(null);
    streamRef.current = "";
    setStreamText("");
    void sessionRef.current?.retry();
  }

  const populated = (
    <div className="od-stack" style={{ "--od-gap": "16px" } as React.CSSProperties}>
      <div className="card" style={{ padding: "12px 16px" }}>
        <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "10px" }}>
          <div className="mode-pills" data-testid="studio-mode-pills">
            {([
              { id: "write", icon: "edit" },
              { id: "picture", icon: "image" },
              { id: "video", icon: "film" },
              { id: "audio", icon: "mic" },
              { id: "music", icon: "music" },
            ] as const).map((m) => (
              <button
                type="button"
                key={m.id}
                className={`mode-pill${s.mode === m.id ? " active" : ""}`}
                data-testid={`studio-mode-${m.id}`}
                onClick={() => act({ type: "studio/setMode", mode: m.id as StudioMode })}
              >
                {layers[m.id] ? <span className="mode-layer-dot" title="Included in bundle"></span> : null}
                <UiIcon name={m.icon} size={14} /> {m.id === "picture" ? `${typeLabel(m.id)} (${gallery.length})` : typeLabel(m.id)}
              </button>
            ))}
          </div>
          <div className="od-cluster" style={{ "--od-gap": "6px" } as React.CSSProperties}>
            <span className="badge-pill badge-neutral" style={{ fontSize: "11px" }}>
              {activeLayerCount} layer{activeLayerCount === 1 ? "" : "s"} · {s.selectedPlatforms.length} ch
            </span>
            <button type="button" className="pill-btn pill-sky pill-sm" data-testid="studioDistributeBtn" onClick={() => act({ type: "studio/setRightTab", tab: "distribute" })}>
              <UiIcon name="plug" size={13} /> Distribute · {s.selectedPlatforms.length} target{s.selectedPlatforms.length === 1 ? "" : "s"}
            </button>
            <button type="button" className="pill-btn pill-outline pill-sm" data-testid="studioSaveToLibBtn" onClick={() => act({ type: "ui/toast", text: `Saved “${s.title || "Untitled draft"}” to Library` })}>
              <UiIcon name="folder" size={13} /> Save to Library
            </button>
            <DialogTrigger id="calendarDialog" testid="studioScheduleBtn" className="pill-btn pill-sky pill-sm">
              <UiIcon name="calendar" size={13} /> Schedule
            </DialogTrigger>
            <button type="button" className="pill-btn pill-dark pill-sm" data-testid="studioTopPublishBtn" onClick={() => act({ type: "ui/toast", text: "Confirm & Publish (demo)" })}>
              <UiIcon name="bolt" size={13} /> Confirm &amp; Publish
            </button>
          </div>
        </div>
        <div className="habit-bar" data-testid="studio-habit-bar">
          <div className="habit-group">
            <span className="habit-label">Format</span>
            <button
              type="button"
              className={`pill-btn pill-sm habit-chip${s.formatPinned || isCustomHabit ? " pill-light" : " pill-outline"}`}
              data-testid="studioFormatChip"
              aria-expanded={Boolean(s.formatsOpen)}
              onClick={() => act({ type: "studio/toggleFormatsOpen" })}
            >
              {isCustomHabit ? null : (
                <>
                  <span className="habit-format-prefix">{s.formatPinned ? "Pinned" : "Auto"}</span>
                  <span className="habit-format-dot">·</span>
                </>
              )}
              {fmtLabel}
              <Chevron size={11} rotated={Boolean(s.formatsOpen)} />
            </button>
            {s.formatsOpen ? (
              <div className="od-cluster habit-format-menu" data-testid="studioFormatMenu">
                {POST_HABITS.map((hb) => (
                  <button
                    type="button"
                    key={hb.id}
                    className="pill-btn pill-light pill-sm"
                    onClick={() => {
                      const preset = HABIT_LAYERS[hb.id] as Record<string, boolean>;
                      (["write", "picture", "video", "audio", "music"] as const).forEach((lk) => {
                        if (Boolean(layers[lk]) !== Boolean(preset[lk])) act({ type: "studio/toggleLayer", layer: lk as StudioMode });
                      });
                      act({ type: "studio/toggleFormatPinned" });
                      act({ type: "studio/toggleFormatsOpen" });
                    }}
                  >
                    {hb.label}
                  </button>
                ))}
              </div>
            ) : null}
            <span className="habit-note">{fmtNote}</span>
          </div>
          <div className="habit-group">
            <span className="habit-label">Layers</span>
            {LAYER_IDS.map((lk) => (
              <button
                type="button"
                key={lk}
                className={`pill-btn pill-sm habit-layer-chip${layers[lk] ? " pill-sky" : " pill-outline"}`}
                data-testid={`studioLayer-${lk}`}
                aria-pressed={Boolean(layers[lk])}
                onClick={() => act({ type: "studio/toggleLayer", layer: lk as StudioMode })}
              >
                {layers[lk] ? "✓ " : ""}
                {typeLabel(lk)}
              </button>
            ))}
          </div>
        </div>
      </div>

      {s.mode !== "write" ? (
        <div className="field-hint" data-testid="studioModeNotWired" style={{ marginBottom: "10px" }}>
          本卡不接：{typeLabel(s.mode)} 生成由 CV-70 等卡负责（CV-54 仅接 write 文本草稿）
        </div>
      ) : null}

      <div className="studio-grid" data-testid="studio-grid">
        <div className="od-stack" style={{ "--od-gap": "14px" } as React.CSSProperties}>
          {/* 原型 write 模式舞台（默认态；picture/video/audio/music 见回报的非默认残留） */}
          <div className="card od-stack" style={{ "--od-gap": "12px" } as React.CSSProperties}>
            <div className="write-scenario-bar">
              <div className="seg-tabs" role="tablist" aria-label="Draft format">
                {WRITE_SCENARIOS.map((sc) => (
                  <button
                    type="button"
                    key={sc.id}
                    role="tab"
                    aria-selected={s.writeScenario === sc.id}
                    className={`seg-tab${s.writeScenario === sc.id ? " active" : ""}`}
                    data-testid={`studio-scenario-${sc.id}`}
                    onClick={() => act({ type: "studio/setScenario", scenario: sc.id })}
                  >
                    {sc.label}
                  </button>
                ))}
              </div>
              <span id="studioWordCount" className="badge-pill badge-neutral" style={{ fontFamily: "var(--font-mono)" }}>
                {wc} words · {readMin} min
              </span>
            </div>
            <div className="gen-drawer-card">
              <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
                <strong style={{ fontSize: "12.5px" }}>
                  <UiIcon name="sparkles" size={13} /> Generate {scenarioLabel.label} from Scratch
                </strong>
                <span style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>Persona: {per.name}</span>
              </div>
              <div className="od-row" style={{ flexWrap: "wrap", gap: "8px" }}>
                <input
                  className="input"
                  id="studioWriteGenPrompt"
                  type="text"
                  value={genPrompts.write}
                  data-testid="studioWriteGenPrompt"
                  onChange={(e: ChangeEvent<HTMLInputElement>) => act({ type: "studio/setGenPrompt", mode: "write", text: e.target.value })}
                  onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
                    if (e.key === "Enter") { e.preventDefault(); generateDraft(); }
                  }}
                  placeholder="Topic, premise, or scene (e.g. 'Rainy Kyoto walk with one 35mm prime')..."
                  style={{ flex: 1, minWidth: 210 }}
                />
                <button type="button" className="pill-btn pill-dark pill-sm" id="studioWriteGenBtn" data-testid="studioGenerateDraftBtn" onClick={inFlight ? cancelDraft : generateDraft}>
                  <UiIcon name="bolt" size={12} /> {inFlight ? "Stop" : "Generate Draft"}
                </button>
                {(draftPhase === "cancelled" || draftPhase === "failed") ? (
                  <button type="button" className="pill-btn pill-outline pill-sm" data-testid="studioRetryBtn" onClick={retryDraft}>Retry</button>
                ) : null}
              </div>
              <div className="od-row" data-testid="studioDraftStatus" style={{ fontSize: "11.5px", color: "var(--ink-muted)", minHeight: "16px", gap: "8px" }}>
                {streamText ? <span data-testid="studioDraftStream">{streamText.slice(-120)}</span> : null}
                {draftError ? <span data-testid="studioDraftError">{draftError}</span> : null}
                {inFlight ? <span data-testid="studioDraftPhase">{draftPhase === "queued" ? "排队中…" : "生成中…"}</span> : null}
              </div>
            </div>
            <div>
              <label className="field-label" htmlFor="studioTitleInput">Title / Hook</label>
              <input className="input" id="studioTitleInput" data-testid="studioTitleInput" type="text" value={s.title} onChange={(e: ChangeEvent<HTMLInputElement>) => act({ type: "studio/setTitle", title: e.target.value })} />
            </div>
            <div>
              <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", marginBottom: "6px" }}>
                <label className="field-label" htmlFor="studioBodyInput" style={{ marginBottom: 0 }}>Draft Copy</label>
                <div className="od-cluster" style={{ "--od-gap": "4px" } as React.CSSProperties}>
                  <button
                    type="button"
                    className="pill-btn pill-light pill-sm"
                    style={{ padding: "2px 8px", fontSize: "11px" }}
                    aria-expanded={Boolean(s.writeCraftOpen)}
                    data-testid="studioCraftBtn"
                    onClick={() => act({ type: "studio/toggleCraftOpen" })}
                  >
                    <UiIcon name="sparkles" size={11} /> Craft
                    <Chevron size={10} rotated={Boolean(s.writeCraftOpen)} />
                  </button>
                  <button
                    type="button"
                    className="pill-btn pill-outline pill-sm"
                    style={{ padding: "2px 8px", fontSize: "11px", color: "var(--red-ink)" }}
                    title="Clear title & draft body (undoable with ⌘Z)"
                    data-testid="studioClearBtn"
                    onClick={() => act({ type: "studio/clearContent" })}
                  >
                    Clear
                  </button>
                </div>
              </div>
              <textarea className="textarea" id="studioBodyInput" data-testid="studioBodyInput" rows={8} placeholder="Write directly or generate a draft above..." value={s.body} onChange={(e: ChangeEvent<HTMLTextAreaElement>) => act({ type: "studio/setBody", body: e.target.value })} />
            </div>
          </div>

          {/* CV-50 T10–T14：非 write 模式舞台。原型按 s.mode 切换 stageHtml，
              默认 write 态零 DOM 变化；切到对应模式才渲染，行为写回共享 store。 */}
          {s.mode === "picture" ? (
            <div className="card od-stack" data-testid="studioPictureStage">
              <strong>Multi-photo carousel ({gallery.length}/6)</strong>
              <div className="od-cluster">
                <input className="input" data-testid="studioPicGenPrompt" value={genPrompts.picture ?? ""} placeholder="Describe new visual or improvement..." onChange={(e: ChangeEvent<HTMLInputElement>) => act({ type: "studio/setGenPrompt", mode: "picture", text: e.target.value })} />
                <button type="button" className="pill-btn pill-sky pill-sm" data-testid="studioPicReplaceGenBtn" onClick={() => act({ type: "studio/setTitle", title: (genPrompts.picture ?? "").slice(0, 60) || s.title })}>Replace Active</button>
                <button type="button" className="pill-btn pill-dark pill-sm" data-testid="studioPicGenBtn" onClick={() => act({ type: "ui/toast", text: "本卡不接：图片生成由 CV-70 等卡负责" })}>+ Generate New</button>
              </div>
              <div className="pic-gallery-strip">
                {gallery.map((pic, idx) => (
                  <button
                    type="button"
                    key={pic.id}
                    className={`pic-thumb-slot${idx === activePicIdx ? " active" : ""}`}
                    data-testid={`studioPicSlot-${idx}`}
                    onClick={() => setActivePicIdx(idx)}
                  >
                    <span className="od-truncate">{idx === 0 ? "Cover" : `${idx + 1}.`} {pic.title}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : null}
          {s.mode === "video" ? (
            <div className="card od-stack" data-testid="studioVideoStage">
              <strong>Video Storyboard</strong>
              <div className="od-cluster">
                <input className="input" data-testid="studioVidGenPrompt" value={genPrompts.video ?? ""} placeholder="Describe cuts &amp; character outfit continuity..." onChange={(e: ChangeEvent<HTMLInputElement>) => act({ type: "studio/setGenPrompt", mode: "video", text: e.target.value })} />
                <button type="button" className="pill-btn pill-dark pill-sm" data-testid="studioVidGenBtn" onClick={() => act({ type: "ui/toast", text: "本卡不接：分镜生成由 CV-70 等卡负责" })}>Generate Storyboard</button>
              </div>
              {(s.videoShots ?? []).map((sh, idx) => (
                <div key={sh.id} className="video-shot-row od-row" data-testid={`studioShot-${idx}`}>
                  <input className="input" data-testid={`studioShotLabel-${idx}`} value={sh.label} onChange={(e: ChangeEvent<HTMLInputElement>) => {
                    const shots = (s.videoShots ?? []).map((x, i) => i === idx ? { ...x, label: e.target.value } : x);
                    act({ type: "studio/setVideoShots", shots });
                  }} />
                  <button type="button" className="pill-btn pill-sm" data-testid={`studioShotToggle-${idx}`} onClick={() => {
                    const shots = (s.videoShots ?? []).map((x, i) => i === idx ? { ...x, stable: !x.stable } : x);
                    act({ type: "studio/setVideoShots", shots });
                  }}>{sh.stable ? "Stable" : "Re-roll"}</button>
                </div>
              ))}
            </div>
          ) : null}
          {s.mode === "audio" ? (
            <div className="card od-stack" data-testid="studioAudioStage">
              <strong>Audio narration</strong>
              <div className="od-cluster">
                <input className="input" data-testid="studioAudGenPrompt" value={genPrompts.audio ?? ""} placeholder="Topic or spoken narration cue..." onChange={(e: ChangeEvent<HTMLInputElement>) => act({ type: "studio/setGenPrompt", mode: "audio", text: e.target.value })} />
                <button type="button" className="pill-btn pill-dark pill-sm" data-testid="studioAudGenBtn" onClick={() => act({ type: "ui/toast", text: "本卡不接：音频生成由 CV-70 等卡负责" })}>Generate</button>
              </div>
              <textarea className="textarea" data-testid="studioAudioTranscript" value={s.audioTranscript ?? ""} onChange={(e: ChangeEvent<HTMLTextAreaElement>) => act({ type: "studio/setAudioTranscript", text: e.target.value })} />
            </div>
          ) : null}
          {s.mode === "music" ? (
            <div className="card od-stack" data-testid="studioMusicStage">
              <strong>Compose Music Score</strong>
              <div className="od-cluster">
                <input className="input" data-testid="studioMusGenPrompt" value={genPrompts.music ?? ""} placeholder="Describe instruments, tempo &amp; scene sync..." onChange={(e: ChangeEvent<HTMLInputElement>) => act({ type: "studio/setGenPrompt", mode: "music", text: e.target.value })} />
                <input type="range" min={60} max={140} data-testid="studioMusBpmRange" value={s.musicBpm ?? 96} onChange={(e: ChangeEvent<HTMLInputElement>) => act({ type: "studio/setMusicParams", patch: { musicBpm: Number(e.target.value) } })} />
                <button type="button" className="pill-btn pill-dark pill-sm" data-testid="studioMusGenBtn" onClick={() => act({ type: "ui/toast", text: "本卡不接：音乐生成由 CV-70 等卡负责" })}>Compose</button>
              </div>
            </div>
          ) : null}
        </div>

        <div className="card od-stack" style={{ "--od-gap": "12px" } as React.CSSProperties}>
          <div className="seg-tabs" style={{ width: "100%" }} data-testid="studio-seg-tabs">
            <button type="button" className={`seg-tab${s.rightTab !== "previews" ? " active" : ""}`} style={{ flex: 1 }} data-testid="studioTab-distribute" onClick={() => act({ type: "studio/setRightTab", tab: "distribute" })}>Distribute</button>
            <button type="button" className={`seg-tab${s.rightTab === "previews" ? " active" : ""}`} style={{ flex: 1 }} data-testid="studioTab-previews" onClick={() => act({ type: "studio/setRightTab", tab: "previews" })}>Previews</button>
            <button type="button" className={`seg-tab${s.rightTab === "checks" ? " active" : ""}`} style={{ flex: 1 }} data-testid="studioTab-checks" onClick={() => act({ type: "studio/setRightTab", tab: "checks" })}>Checks</button>
            <button type="button" className={`seg-tab${s.rightTab === "copilot" ? " active" : ""}`} style={{ flex: 1 }} data-testid="studioTab-copilot" onClick={() => act({ type: "studio/setRightTab", tab: "copilot" })}>Copilot</button>
          </div>
          {s.rightTab === "previews" ? (
            <div className="card od-stack" data-testid="studioPreviewsPanel">
              <strong>Previews</strong>
              <div className="od-cluster">
                {selected.length ? selected.map((id, i) => (
                  <button
                    type="button"
                    key={id}
                    className={`pill-btn pill-sm ${previewIndex === i ? "pill-dark" : "pill-light"}`}
                    data-testid={`studioPreviewPage-${id}`}
                    onClick={() => setPreviewIndex(i)}
                  >
                    {i + 1}/{selected.length} {PLATFORM_SHORT[id] ?? id}
                  </button>
                )) : <span className="section-sub">Pick at least one destination above.</span>}
              </div>
            </div>
          ) : null}
          {s.rightTab === "checks" ? (
            <div className="card od-stack" data-testid="studioChecksPanel">
              <strong>Checks</strong>
              <div className="od-cluster">
                <button type="button" className="pill-btn pill-sky pill-sm" data-testid="studioRunChecksBtn" onClick={() => act({ type: "studio/setLastChecks", checks: { complianceOk: true, driftOk: true } })}>Run checks</button>
                <button type="button" className="pill-btn pill-light pill-sm" data-testid="studioAutoFixBtn" onClick={() => act({ type: "studio/setLastChecks", checks: { complianceOk: true, driftOk: true, autoFixed: true } })}>Auto-fix</button>
              </div>
            </div>
          ) : null}
          {s.rightTab === "copilot" ? (
            <div className="card od-stack" data-testid="studioCopilotPanel">
              <strong>Craft Copilot · {typeLabel(s.mode)}</strong>
              <div className="od-cluster">
                {["Tighten the hook", "Suggest #hashtags", "Add a CTA"].map((label) => (
                  <button type="button" key={label} className="pill-btn pill-light pill-sm" data-testid={`studioCopilotChip-${label}`} onClick={() => act({ type: "studio/setTitle", title: `${s.title} · ${label}` })}>{label}</button>
                ))}
              </div>
            </div>
          ) : null}
          {/* 原型 buildDistributePanelHtml()（默认 distribute tab） */}
          <div className="od-stack" style={{ "--od-gap": "12px" } as React.CSSProperties}>
            <div className="dist-plan-head">
              <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
                <div>
                  <strong style={{ fontSize: "14px" }}>Distribution plan</strong>
                  <div style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>One plan, one finalise. Nothing sends on its own.</div>
                </div>
                <div className="od-cluster" style={{ "--od-gap": "5px" } as React.CSSProperties}>
                  {Boolean(selected.length) && !auto ? <span className="badge-pill badge-amber">Needs your confirmation</span> : null}
                  <span className={`badge-pill ${auto ? "badge-amber" : "badge-active"}`} title="Approval mode for this plan">
                    <UiIcon name={auto ? "bolt" : "lock"} size={10} /> {auto ? "Auto-approve on" : "Manual approval"}
                  </span>
                </div>
              </div>
              <input className="input" type="text" data-testid="studioPlanNameInput" value={planName} onChange={(e: ChangeEvent<HTMLInputElement>) => act({ type: "studio/setPlanName", name: e.target.value })} aria-label="Distribution plan name" style={{ fontSize: "12.5px", fontWeight: 600 }} />
              <div className="od-cluster" data-testid="studioTagRow">
                {s.hashtags.map((tag) => (
                  <span key={tag} className="hashtag-pill">
                    {tag}
                    <button type="button" aria-label="Remove hashtag" data-testid={`studioTagRemove-${tag}`} onClick={() => act({ type: "studio/setHashtags", hashtags: s.hashtags.filter((t) => t !== tag) })}>×</button>
                  </span>
                ))}
                <input
                  className="input"
                  data-testid="studioTagInput"
                  placeholder="+ #tag"
                  onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
                    if (e.key === "Enter") {
                      const v = e.currentTarget.value.trim();
                      if (v) act({ type: "studio/setHashtags", hashtags: [...s.hashtags, v.startsWith("#") ? v : `#${v}`] });
                      e.currentTarget.value = "";
                    }
                  }}
                />
              </div>
              <div className="dist-plan-meta">
                <span>
                  <UiIcon name="calendar" size={11} />{" "}
                  {selected.length
                    ? `${selected.length} item${selected.length === 1 ? "" : "s"} · 1 per destination · today`
                    : "No destinations picked yet"}
                </span>
                <span>
                  <UiIcon name="plug" size={11} /> {connectedChannels.length} connected · {reachable.length} ready to connect · {soon.length} coming soon
                </span>
              </div>
            </div>

            <div className="od-stack" style={{ "--od-gap": "6px" } as React.CSSProperties}>
              <div className="field-label" style={{ margin: 0 }}>Destinations ({per.name})</div>
              <div className="od-cluster" style={{ "--od-gap": "5px" } as React.CSSProperties}>
                {connectedChannels.map((d) => {
                  const on = s.selectedPlatforms.includes(d.id);
                  return (
                    <button
                      type="button"
                      key={d.id}
                      className={`pill-btn pill-sm ${on ? "pill-dark" : "pill-light"}`}
                      data-testid={`studioPlatform-${d.id}`}
                      aria-pressed={on}
                      onClick={() => act({ type: "studio/setPlatforms", platforms: on ? s.selectedPlatforms.filter((x) => x !== d.id) : [...s.selectedPlatforms, d.id] })}
                      title={PLATFORM_TITLE[d.id] ?? d.id}
                      aria-label={PLATFORM_TITLE[d.id] ?? d.id}
                    >
                      <PlatformMark id={d.id} size={11} /> {PLATFORM_SHORT[d.id] ?? d.id}
                    </button>
                  );
                })}
                <button type="button" className="pill-btn pill-outline pill-sm" style={{ padding: "4px 9px", fontSize: "11.5px" }}>
                  <UiIcon name="plus" size={11} /> Add platform
                </button>
              </div>
            </div>

            <div className="od-stack" style={{ "--od-gap": "7px" } as React.CSSProperties}>
              {selected.length ? (
                selected.map((id) => {
                  const acc = personaAccounts[id] ?? {};
                  const st = distributeStatusFor(id);
                  const badgeCls = st.state === "published" ? "badge-active" : st.state === "scheduled" ? "badge-sky" : "badge-neutral";
                  return (
                    <div className="card-subtle od-stack" style={{ "--od-gap": "4px" } as React.CSSProperties} key={id}>
                      <div className="od-row" style={{ justifyContent: "space-between", gap: "8px" }}>
                        <div className="od-row" style={{ "--od-gap": "8px", minWidth: 0 } as React.CSSProperties}>
                          <PlatformMark id={id} size={12} />
                          <div style={{ minWidth: 0 }}>
                            <div className="od-truncate" style={{ fontSize: "12.5px", fontWeight: 700 }}>{PLATFORM_TITLE[id] ?? id}</div>
                            <div className="od-truncate" style={{ fontSize: "11px", color: "var(--ink-muted)" }}>{acc.handle || "no handle"}</div>
                          </div>
                        </div>
                        <div className="od-cluster" style={{ "--od-gap": "4px" } as React.CSSProperties}>
                          <span className="badge-pill badge-active">Connected</span>
                          <span className={`badge-pill ${badgeCls}`}>{st.label}</span>
                        </div>
                      </div>
                      <div style={{ fontSize: "11px", color: "var(--ink-subtle)" }}>
                        <UiIcon name="plug" size={10} /> runs through the {PLATFORM_TITLE[id] ?? id} account you connected
                      </div>
                    </div>
                  );
                })
              ) : (
                <div className="card-subtle section-sub" style={{ fontSize: "12px" }}>Pick at least one destination above.</div>
              )}
            </div>

            {soon.length ? (
              <div className="od-stack" style={{ "--od-gap": "5px" } as React.CSSProperties}>
                <div className="od-row" style={{ justifyContent: "space-between" }}>
                  <span className="field-label" style={{ margin: 0 }}>Coming soon ({soon.length})</span>
                  <button type="button" className="pill-btn pill-light pill-sm" style={{ padding: "2px 8px", fontSize: "11px" }}>
                    See all platforms
                  </button>
                </div>
                <div className="od-cluster" style={{ "--od-gap": "4px" } as React.CSSProperties}>
                  {soon.slice(0, 10).map((d) => (
                    <span className="badge-pill badge-soon" style={{ fontSize: "10.5px" }} key={d.id}>
                      <PlatformMark id={d.id} size={10} /> {PLATFORM_SHORT[d.id] ?? d.id}
                    </span>
                  ))}
                  {soon.length > 10 ? (
                    <span className="badge-pill badge-neutral" style={{ fontSize: "10.5px" }}>+{soon.length - 10} more</span>
                  ) : null}
                </div>
                <span style={{ fontSize: "11px", color: "var(--ink-subtle)" }}>
                  No adapter connected yet — connect a platform CLI in Settings, or add your own webhook, and the channel moves up into Ready.
                </span>
              </div>
            ) : null}

            <label className="card-subtle od-row" style={{ justifyContent: "space-between", gap: "10px", cursor: "pointer" }}>
              <span>
                <strong style={{ display: "block", fontSize: "12.5px" }}>Auto-approve this plan</strong>
                <span style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>
                  Off by default. When on, this plan may send without the extra click — the badge above says so.
                </span>
              </span>
              <input type="checkbox" checked={auto} data-testid="studioAutoApprove" onChange={(e: ChangeEvent<HTMLInputElement>) => act({ type: "studio/setAutoApprove", value: e.target.checked })} />
            </label>

            <div className="od-stack" style={{ "--od-gap": "7px", paddingTop: "10px", borderTop: "1px solid var(--rule-soft)" } as React.CSSProperties}>
              <button type="button" className="pill-btn pill-dark" style={{ justifyContent: "center" }} disabled={selected.length === 0} data-testid="studioPublishBtn" onClick={() => { act({ type: "history/checkpoint", label: "Publish" }); act({ type: "ui/toast", text: "Confirm & Publish (demo)" }); }}>
                <UiIcon name="bolt" size={13} /> Confirm &amp; Publish
              </button>
              <div className="od-row" style={{ gap: "6px", justifyContent: "center", flexWrap: "wrap" }}>
                <button type="button" className="pill-btn pill-light pill-sm" data-testid="studioDryRunBtn" onClick={() => act({ type: "ui/toast", text: `Dry run: ${selected.length} destination(s)` })}>Dry run</button>
                <button type="button" className="pill-btn pill-light pill-sm" data-testid="studioPrepareDraftsBtn" onClick={() => act({ type: "ui/toast", text: "Prepared as drafts (demo)" })}>
                  <UiIcon name="calendar" size={12} /> Prepare as drafts
                </button>
                <button type="button" className="pill-btn pill-light pill-sm" data-testid="studioScheduleInsteadBtn" onClick={() => act({ type: "ui/openDialog", id: "calendarDialog", payload: { title: s.title } })}>
                  <UiIcon name="calendar" size={12} /> Schedule instead
                </button>
                <DialogTrigger id="promoteWorkflowDialog" testid="studioPromoteWorkflowBtn" className="pill-btn pill-sky pill-sm">
                  <UiIcon name="workflow" size={12} /> Save as Workflow
                </DialogTrigger>
              </div>
              <div style={{ fontSize: "11px", color: "var(--ink-subtle)", textAlign: "center" }}>
                Confirm &amp; Publish is the only live action{auto ? " · Auto-approve on" : ""}.
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );

  return (
    <PageFrame
      id="studio"
      title="Studio"
      subtitle="Draft and preview per destination · nothing goes live until you confirm"
      badge={MOCK_WORKBENCH.projects.find((p) => p.id === MOCK_WORKBENCH.activeProjectId)?.name}
    >
      <PageStates
        {...stateFlags(state, ERROR)}
        emptyTitle="这里还没有创作层：选一个模式开始写稿、生成图片或分镜。"
        emptyBody="尚未连接渠道。前往 Persona 连接渠道后即可发布。"
        emptyActions={<ActionButton id="studio-empty-persona">前往 Persona 连接渠道</ActionButton>}
        skeleton={<SkeletonStudio />}
      >
        {populated}
      </PageStates>
    </PageFrame>
  );
}
