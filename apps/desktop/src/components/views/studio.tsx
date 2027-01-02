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

import { MOCK_DESTINATIONS, type StudioState } from "../../bridge-contract.draft";
import { createInitialWorkbenchData } from "../state/initial";
import { engineSetActive, publishHistory, type PublishHistoryRecordWire } from "../../bridge";
import { normalizeLanguageCode } from "../../lib/language";
import { ThinkingPanelMeta } from "../ThinkingPanel";
import { PlatformSignalCards } from "../platformSignalCard";
import { useCallback, useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent } from "react";
import {
  createDraftSession,
  tightestPlatformTarget,
  type DraftPhase,
  type DraftSessionController,
} from "../../lib/draftSession";
import {
  formatUnitLabel,
  measureForPlatform,
  measureTightestTarget,
  measureUnitCount,
  splitIntoThread,
} from "../../lib/charLimit";
import {
  buildGenerationContext,
  stripCharCountAnnotations,
  thinkingStatusLabel,
} from "../../lib/generationContext";
import { apiKeyStatusLabel, ENGINE_MODE_HINT, engineDisplayName, engineKindLabel, notifyEnginesChanged, selectActiveEngine, useAvailableEngines } from "../../lib/engines";
import {
  createSyncedDraft,
  defaultTitleFromText,
  deleteSyncedDraft,
  isDraftConflictError,
  overwriteSyncedDraft,
  readSyncedDraft,
  saveSyncedDraft,
  setDraftGenerating,
  useDraftDeletion,
  useDraftList,
  useDraftSyncReset,
  useSyncedDraft,
} from "../../lib/draftSync";
import { subscribePublishHistoryChanged } from "../../lib/publishHistory";
import {
  useWorkbenchDataOptional,
  useWorkbenchDispatchOptional,
} from "../state/WorkbenchProvider";
import {
  isPlatformLiveConnectable,
  isPlatformLiveConnected,
  useBlueskyState,
  useSocialStatusOptional,
  useXState,
} from "../state/socialStatus";
import type { StudioMode, WorkbenchAction } from "../state/actions";
import type { StudioMediaState } from "../state/types";
import { PageStates } from "../ui/PageStates";
import { PublishConfirmModal } from "../ui/PublishConfirmModal";
import { SecretUnlockModal } from "../ui/SecretUnlockModal";
import { DarkSelect } from "../ui/DarkSelect";
import { DialogTrigger } from "../dialogs/Trigger";
import { PLATFORM_NAME, PLATFORM_SHORT, PlatformMark, UiIcon } from "../icons";
import { navigateTo } from "../navigate";
import { ActionButton, Block, PageFrame, stateFlags, type ViewState } from "./shared";

const ERROR = "Failed to load studio drafts: retry or restart the core";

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

/**
 * CV-74 任务14 / O-11=A：Studio 标签 Suggest 的确定性纯函数（零网络）。
 * 同构复制自 components/views/home.tsx:137 的同名**未导出**实现（CV-73 基线既有，
 * 关键词→标签集、zh/en 双分支、空输入返回基础集）；行为必须与 home.tsx:137 对齐。
 * 本卡禁碰 home.tsx（CV-73 发送路径），且既有实现未 export，故在 studio.tsx 内新增
 * 同构纯函数供 Project #Tags chip 与 Studio Suggest 共用；「抽取到 lib 供 Home/Studio
 * 共用」另立后续卡（本卡不做）。
 */
export function suggestHashtagsForContext(text = "", mode = "write", per?: { tagline?: string }, language = "EN"): string[] {
  const s = `${text} ${per?.tagline ?? ""}`.toLowerCase();
  const isZh = normalizeLanguageCode(language) !== "en" || language.toLowerCase().startsWith("zh");
  const tags = new Set<string>();
  if (isZh) {
    if (s.includes("coffee") || s.includes("pour") || s.includes("咖啡")) tags.add("#手沖日常");
    if (s.includes("35mm") || s.includes("camera") || s.includes("lens") || s.includes("攝影")) tags.add("#極簡攝影");
    if (s.includes("harbor") || s.includes("novel") || s.includes("故事")) tags.add("#連載小說");
    if (mode === "video") tags.add("#短片分鏡");
    if (mode === "audio" || mode === "music") tags.add("#播客配樂");
    tags.add("#創作者工作流");
  } else {
    if (s.includes("coffee") || s.includes("pour")) tags.add("#MorningPour");
    if (s.includes("35mm") || s.includes("camera") || s.includes("lens")) tags.add("#35mmMinimal");
    if (s.includes("harbor") || s.includes("noir") || s.includes("novel")) tags.add("#SerialFiction");
    if (mode === "picture") tags.add("#VisualCraft");
    if (mode === "video") tags.add("#StoryboardReel");
    if (mode === "audio" || mode === "music") tags.add("#SoundDesign");
    tags.add("#CreatorWorkflow");
  }
  return Array.from(tags).slice(0, 5);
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
  const socialCtx = useSocialStatusOptional();
  const bluesky = useBlueskyState();
  const xState = useXState();
  const emptyFallback = createInitialWorkbenchData();
  const wb = (store ?? emptyFallback) as unknown as typeof emptyFallback;
  const act = (a: WorkbenchAction) => dispatch?.(a);
  // CV-50 T11：图片槽选择是会话临时态（原型 s.activePicIdx 存 state，容器字段未冻结扩展）。
  const [activePicIdx, setActivePicIdx] = useState(0);
  const [previewIndex, setPreviewIndex] = useState(0);
  // CV-54 X02：会话态只存组件 ref/local state，流式帧绝不 dispatch reducer（AC-13）。
  const sessionRef = useRef<DraftSessionController | null>(null);
  const streamRef = useRef("");
  const [draftPhase, setDraftPhase] = useState<DraftPhase>("idle");
  const [streamText, setStreamText] = useState("");
  const [thinkingText, setThinkingText] = useState("");
  const [draftError, setDraftError] = useState<string | null>(null);
  const [noEngineNotice, setNoEngineNotice] = useState(false);
  const [unlockEngineId, setUnlockEngineId] = useState<string | null>(null);
  const [saveConflict, setSaveConflict] = useState(false);
  const [manageDraftsOpen, setManageDraftsOpen] = useState(false);
  const [dryRunOpen, setDryRunOpen] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const [expectedUpdatedAt, setExpectedUpdatedAt] = useState<string | undefined>(undefined);
  const localDirtyRef = useRef(false);
  const pendingGenRef = useRef<{ prompt: string; targetDraftId?: string } | null>(null);
  const { engines } = useAvailableEngines();
  const { drafts, refresh: refreshDrafts } = useDraftList();
  const [picRatio, setPicRatio] = useState<"natural" | "1:1" | "4:5" | "16:9">("natural");
  const [picGrade, setPicGrade] = useState("none");
  const [picSafeGuide, setPicSafeGuide] = useState(false);
  const [picCompareOriginal, setPicCompareOriginal] = useState(false);
  const [picBrightness, setPicBrightness] = useState(100);
  const [picContrast, setPicContrast] = useState(100);
  const [picOverlayOn, setPicOverlayOn] = useState(false);
  const [picOverlayText, setPicOverlayText] = useState("");
  const [audVoice, setAudVoice] = useState("Warm Studio Host");
  const [audSpeed, setAudSpeed] = useState("1.0x");
  const [musMood, setMusMood] = useState("Lo-Fi Warmth");
  const [musKey, setMusKey] = useState("Fmaj7");
  const [musDuck, setMusDuck] = useState(true);
  const s: StudioMediaState = wb.studio;
  const eng = selectActiveEngine(engines, wb.homeEngineId);
  const boundDraftId = s.draftId;
  const syncedDraft = useSyncedDraft(boundDraftId);
  const per = wb.personas.find((p) => p.id === wb.activePersonaId) ?? wb.personas[0];
  const handleDraftDeleted = useCallback((deletedId: string) => {
    if (dispatch) dispatch({ type: "draft/clearDeleted", draftId: deletedId });
    if (deletedId === boundDraftId) {
      setExpectedUpdatedAt(undefined);
      setSaveConflict(false);
      localDirtyRef.current = false;
    }
  }, [dispatch, boundDraftId]);
  useDraftDeletion(handleDraftDeleted);
  const handleDraftSyncReset = useCallback(() => {
    setExpectedUpdatedAt(undefined);
    setSaveConflict(false);
    localDirtyRef.current = false;
  }, []);
  useDraftSyncReset(handleDraftSyncReset);
  useEffect(() => {
    if (eng) setNoEngineNotice(false);
  }, [eng]);
  useEffect(() => {
    if (!boundDraftId || !syncedDraft.record) return;
    if (syncedDraft.record.draft_id !== boundDraftId) return;
    if (typeof syncedDraft.record.text !== "string") return;
    if (syncedDraft.generating || syncedDraft.record.status === "running" || syncedDraft.record.status === "queued") return;
    if (localDirtyRef.current) return;
    setExpectedUpdatedAt(syncedDraft.record.updated_at);
    const nextBody = syncedDraft.record.text;
    const nextTitle = s.customTitle || defaultTitleFromText(nextBody, s.title || "Untitled draft");
    if (nextBody !== s.body || (!s.customTitle && nextTitle !== s.title)) {
      act({
        type: "studio/bindDraft",
        draftId: boundDraftId,
        body: nextBody,
        title: nextTitle,
      });
    }
  }, [boundDraftId, syncedDraft.record?.draft_id, syncedDraft.record?.status, syncedDraft.record?.updated_at, syncedDraft.record?.text, syncedDraft.generating]);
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

  // Destination summary driven by live social registry.
  const connectedChannels = MOCK_DESTINATIONS.filter((d) => isPlatformLiveConnected(d.id, bluesky, xState, socialCtx?.accounts));
  const destinationChoices = MOCK_DESTINATIONS.filter(
    (d) => isPlatformLiveConnectable(d.id) || isPlatformLiveConnected(d.id, bluesky, xState, socialCtx?.accounts) || s.selectedPlatforms.includes(d.id),
  );
  const selected = s.selectedPlatforms;
  const soon = MOCK_DESTINATIONS.filter((d) => !isPlatformLiveConnectable(d.id));

  const planName = (s as StudioState & { planName?: string }).planName || `${(s.title || "Untitled post").slice(0, 34)} · distribution`;
  const auto = Boolean((s as StudioState & { autoApprove?: boolean }).autoApprove); // 原型默认 autoApprove: false
  // CV-74 spread+cast 字段（O-6/O-7/O-11）：冻结 StudioState 不改，沿用 planName 式读法。
  const extra = s as StudioState & {
    platformOverrides?: Record<string, string>;
    hashtagPlacement?: "footer" | "inline";
    lastDryRun?: string;
    preparedAt?: string;
  };
  const hashtagPlacement = extra.hashtagPlacement ?? "footer";
  const [publishConfirm, setPublishConfirm] = useState(false);
  const [publishTargetDraftId, setPublishTargetDraftId] = useState<string | undefined>(undefined);
  const [publishHint, setPublishHint] = useState<string | null>(null);
  const [splitPreviewOpen, setSplitPreviewOpen] = useState(false);
  const [publishHistoryRows, setPublishHistoryRows] = useState<PublishHistoryRecordWire[]>([]);

  const refreshPublishHistory = useCallback(async (draftId?: string) => {
    const id = draftId ?? boundDraftId;
    if (!id) {
      setPublishHistoryRows([]);
      return;
    }
    try {
      const res = await publishHistory({ draft_id: id, limit: 50 });
      setPublishHistoryRows(Array.isArray(res?.records) ? res.records : []);
    } catch {
      setPublishHistoryRows([]);
    }
  }, [boundDraftId]);

  useEffect(() => {
    void refreshPublishHistory(boundDraftId);
  }, [boundDraftId, refreshPublishHistory]);

  useEffect(() => {
    return subscribePublishHistoryChanged(() => {
      void refreshPublishHistory(boundDraftId);
    });
  }, [boundDraftId, refreshPublishHistory]);

  /// Published status comes strictly from core publish.history by draft_id.
  const distributeStatusFor = (pid: string): { state: string; label: string; url?: string } => {
    const hit = publishHistoryRows.find((r) => r.platform === pid && r.status === "published");
    if (hit) return { state: "published", label: "Published", url: hit.url };
    const exported = publishHistoryRows.find(
      (r) => r.platform === pid && r.status === "exported_to_studio",
    );
    if (exported) return { state: "exported_to_studio", label: "Exported to Studio", url: exported.url };
    if (!isPlatformLiveConnectable(pid)) return { state: "unsupported", label: "Not supported yet" };
    return { state: "preview", label: "Preview only" };
  };

  const blueskyOverride = (extra.platformOverrides?.bluesky ?? "").trim();
  const xOverride = (extra.platformOverrides?.x ?? "").trim();
  const effectivePublishText = blueskyOverride.length > 0 ? extra.platformOverrides!.bluesky : s.body;
  const usingBlueskyOverride = blueskyOverride.length > 0;
  const overridePlatforms = [
    ...(blueskyOverride.length > 0 ? ["bluesky"] : []),
    ...(xOverride.length > 0 ? ["x"] : []),
  ];
  const previewTextByPlatform: Record<string, string> = {
    bluesky: blueskyOverride.length > 0 ? extra.platformOverrides!.bluesky : s.body,
    x: xOverride.length > 0 ? extra.platformOverrides!.x : s.body,
  };

  const wc = countWords(s.body);
  const readMin = Math.max(1, Math.ceil(wc / 180));
  const scenarioLabel = WRITE_SCENARIOS.find((x) => x.id === s.writeScenario) ?? WRITE_SCENARIOS[0];

  /// CV-54 X02（AC-CV54-2）：仅 write 模式接 core 草稿生成。
  /// 乐观态/流式帧只写本地 state + ref；终态一次性 dispatch 写回标题/正文（不进 reducer 高频帧）。
  const inFlight = draftPhase === "queued" || draftPhase === "waiting" || draftPhase === "streaming";
  const editorReadOnly = inFlight || syncedDraft.generating;

  /// Auto-adapt selected destinations using core registry strategy guidance.
  function autoAdaptCopy(): void {
    const title = s.title || "Untitled";
    const overrides: Record<string, string> = {};
    const targets = s.selectedPlatforms.length > 0 ? s.selectedPlatforms : ["bluesky", "x"];
    for (const pid of targets) {
      const desc = socialCtx?.getDescriptor(pid);
      const maxTags = desc?.capabilities.max_tags ?? 3;
      const tags = s.hashtags.slice(0, maxTags).join(" ");
      const baseBody = s.body.trim();
      if (pid === "x") {
        overrides[pid] = `${title} — ${baseBody.slice(0, 180)} ${tags}`.trim();
      } else if (pid === "farcaster") {
        overrides[pid] = `${title}: ${baseBody.slice(0, 220)}`.trim();
      } else if (pid === "slack") {
        overrides[pid] = `*${title}*\n${baseBody.replace(/\*\*([^*]+)\*\*/g, "*$1*")}`.trim();
      } else if (pid === "discord") {
        overrides[pid] = `**${title}**\n${baseBody.slice(0, 1800)}`.trim();
      } else if (pid === "telegram") {
        overrides[pid] = `<b>${title}</b>\n${baseBody.slice(0, 3800)}`.trim();
      } else if (desc?.capabilities.supports_title) {
        overrides[pid] = `## ${title}\n\n${baseBody}${tags ? `\n\n${tags}` : ""}`.trim();
      } else {
        overrides[pid] = `${title} — ${baseBody}${tags ? ` ${tags}` : ""}`.trim();
      }
    }
    act({ type: "studio/setPlatformOverrides", overrides });
  }

  /// CV-74 任务15 / O-6=A：覆盖编辑写回目的地覆盖文案（platformOverrides spread+cast）。
  function setOverrideCopy(platform: string, text: string): void {
    const next = { ...(extra.platformOverrides ?? {}), [platform]: text };
    act({ type: "studio/setPlatformOverrides", overrides: next });
  }

  /// CV-74 任务14 / O-11=A：标签规范化写入——trim、去前导 #、补 #、!includes 去重、空白拒绝（M20）。
  function addTag(raw: string): void {
    const trimmed = String(raw ?? "").trim().replace(/^#+/, "").trim();
    if (!trimmed) return;
    const tag = `#${trimmed.replace(/\s+/g, "")}`;
    if (s.hashtags.includes(tag)) return;
    act({ type: "studio/setHashtags", hashtags: [...s.hashtags, tag] });
  }

  function mergeHashtags(existing: string[], incoming: string[]): string[] {
    const seen = new Set(existing.map((t) => t.toLowerCase()));
    const out = [...existing];
    for (const raw of incoming) {
      const tag = String(raw ?? "").trim();
      if (!tag) continue;
      const normalized = tag.startsWith("#") ? tag : `#${tag.replace(/^#+/, "")}`;
      if (!seen.has(normalized.toLowerCase())) {
        seen.add(normalized.toLowerCase());
        out.push(normalized);
      }
    }
    return out;
  }

  function applySuggestHashtags(): void {
    const suggested = suggestHashtagsForContext(s.body, s.mode, per);
    const merged = mergeHashtags(s.hashtags, suggested);
    const added = merged.length - s.hashtags.length;
    localDirtyRef.current = true;
    act({ type: "studio/setHashtags", hashtags: merged });
    act({
      type: "ui/toast",
      text: added > 0 ? `Added ${added} suggested tag(s)` : "Suggested tags are already included",
    });
  }

  async function deleteDraftById(id: string): Promise<void> {
    if (!id) return;
    try {
      await deleteSyncedDraft(id);
      if (id === boundDraftId) {
        localDirtyRef.current = false;
        setExpectedUpdatedAt(undefined);
        setSaveConflict(false);
      }
      act({ type: "draft/clearDeleted", draftId: id });
      void refreshDrafts();
      act({ type: "ui/toast", text: "Draft deleted (calendar and library snapshots unchanged)" });
    } catch (err) {
      act({ type: "ui/toast", text: err instanceof Error ? err.message : "Failed to delete draft" });
    }
  }

  function applyQuickCraft(kind: "hook" | "tighten" | "sensory" | "cta"): void {
    if (inFlight) return;
    const base = String(s.body || "").trim();
    if (!base) {
      act({ type: "ui/toast", text: "Write or generate a draft first before applying Quick craft." });
      return;
    }
    if (!eng || !eng.engine_id) {
      setNoEngineNotice(true);
      act({
        type: "ui/toast",
        text: "No writing engine configured. Open Settings to connect a Local CLI or API provider.",
      });
      return;
    }
    setNoEngineNotice(false);
    setDraftError(null);
    const instructions: Record<typeof kind, string> = {
      hook: "Rewrite the opening of this draft to have a sharper, more compelling hook. Return only the full revised draft.",
      tighten: "Tighten this draft by removing filler words while keeping the core message and tone. Return only the full revised draft.",
      sensory: "Enrich this draft with concrete, natural sensory details that fit the tone. Return only the full revised draft.",
      cta: "End this draft with a clear, natural call to action that fits the audience. Return only the full revised draft.",
    };
    const prompt = `${instructions[kind]}\n\nCurrent draft:\n${base}`;
    startStudioGeneration(prompt, eng.kind, eng.engine_id, boundDraftId);
  }

  async function saveDraftToCore(): Promise<string | undefined> {
    if (savingDraft || editorReadOnly) return boundDraftId;
    setSavingDraft(true);
    setSaveConflict(false);
    try {
      if (boundDraftId) {
        const saved = await saveSyncedDraft({
          draft_id: boundDraftId,
          text: s.body,
          ...(expectedUpdatedAt ? { updated_at: expectedUpdatedAt } : {}),
        });
        setExpectedUpdatedAt(saved.updated_at);
        localDirtyRef.current = false;
        act({
          type: "studio/bindDraft",
          draftId: saved.draft_id,
          body: saved.text,
          title: s.customTitle || defaultTitleFromText(saved.text, s.title || "Untitled draft"),
        });
        act({ type: "ui/toast", text: "Draft saved" });
        return saved.draft_id;
      } else {
        const created = await createSyncedDraft({
          text: s.body,
          persona: per?.name,
          one_liner: s.customTitle || s.title || "",
        });
        setExpectedUpdatedAt(created.updated_at);
        localDirtyRef.current = false;
        act({
          type: "studio/bindDraft",
          draftId: created.draft_id,
          body: created.text,
          title: s.customTitle || defaultTitleFromText(created.text, s.title || "Untitled draft"),
        });
        void refreshDrafts();
        act({ type: "ui/toast", text: "Draft created and saved" });
        return created.draft_id;
      }
    } catch (err) {
      if (isDraftConflictError(err)) {
        setSaveConflict(true);
        act({ type: "ui/toast", text: "Save conflict detected. Load latest or overwrite with your edits." });
      } else {
        act({ type: "ui/toast", text: err instanceof Error ? err.message : "Failed to save draft" });
      }
      return undefined;
    } finally {
      setSavingDraft(false);
    }
  }

  async function loadLatestDraft(): Promise<void> {
    if (!boundDraftId) return;
    try {
      const latest = await readSyncedDraft(boundDraftId);
      setExpectedUpdatedAt(latest.updated_at);
      localDirtyRef.current = false;
      setSaveConflict(false);
      act({
        type: "studio/bindDraft",
        draftId: latest.draft_id,
        body: latest.text,
        title: s.customTitle || defaultTitleFromText(latest.text, s.title || "Untitled draft"),
      });
      act({ type: "ui/toast", text: "Loaded latest version" });
    } catch (err) {
      act({ type: "ui/toast", text: err instanceof Error ? err.message : "Failed to load latest draft" });
    }
  }

  async function overwriteWithMyEdits(): Promise<void> {
    if (!boundDraftId) return;
    setSavingDraft(true);
    try {
      const saved = await overwriteSyncedDraft(boundDraftId, s.body);
      setExpectedUpdatedAt(saved.updated_at);
      localDirtyRef.current = false;
      setSaveConflict(false);
      act({
        type: "studio/bindDraft",
        draftId: saved.draft_id,
        body: saved.text,
        title: s.customTitle || defaultTitleFromText(saved.text, s.title || "Untitled draft"),
      });
      act({ type: "ui/toast", text: "Overwrote draft with your edits" });
    } catch (err) {
      act({ type: "ui/toast", text: err instanceof Error ? err.message : "Failed to overwrite draft" });
    } finally {
      setSavingDraft(false);
    }
  }

  async function switchToDraft(nextDraftId: string): Promise<void> {
    if (!nextDraftId) {
      localDirtyRef.current = false;
      setExpectedUpdatedAt(undefined);
      setSaveConflict(false);
      act({ type: "studio/clearDraftBinding" });
      return;
    }
    try {
      const rec = await readSyncedDraft(nextDraftId);
      localDirtyRef.current = false;
      setExpectedUpdatedAt(rec.updated_at);
      setSaveConflict(false);
      act({
        type: "studio/bindDraft",
        draftId: rec.draft_id,
        body: rec.text,
        title: defaultTitleFromText(rec.text, rec.one_liner || "Untitled draft"),
        customTitle: undefined,
      });
    } catch (err) {
      act({ type: "ui/toast", text: err instanceof Error ? err.message : "Failed to switch draft" });
    }
  }

  async function deleteCurrentDraft(): Promise<void> {
    if (!boundDraftId) return;
    const id = boundDraftId;
    try {
      await deleteSyncedDraft(id);
      localDirtyRef.current = false;
      setExpectedUpdatedAt(undefined);
      setSaveConflict(false);
      act({ type: "draft/clearDeleted", draftId: id });
      void refreshDrafts();
      act({ type: "ui/toast", text: "Draft deleted (calendar and library snapshots unchanged)" });
    } catch (err) {
      act({ type: "ui/toast", text: err instanceof Error ? err.message : "Failed to delete draft" });
    }
  }

  function startStudioGeneration(prompt: string, engine: "cli" | "api", engineId: string, existingDraftId?: string): void {
    pendingGenRef.current = { prompt, targetDraftId: existingDraftId };
    setDraftError(null);
    streamRef.current = "";
    setStreamText("");
    setThinkingText("");
    let thinkingAcc = "";
    const activeProject = wb.projects?.find((p) => p.id === wb.activeProjectId);
    const contextBlock = buildGenerationContext({
      persona: per,
      memoryEntries: wb.settings.memoryEnabled === false ? [] : wb.settings.memoryEntries,
      projectId: wb.activeProjectId,
      projectBrief: activeProject?.brief,
      currentDraft: existingDraftId && s.body.trim() ? s.body : undefined,
    });
    const session = createDraftSession({
      engine,
      engineId,
      oneLiner: prompt,
      // CV-133: tightest selected destination drives core output contract.
      ...tightestPlatformTarget(selected),
      ...(contextBlock ? { persona: contextBlock } : {}),
      personaId: per?.id,
      projectId: wb.activeProjectId,
      memoryEnabled: wb.settings.memoryEnabled !== false,
      pollIntervalMs: 120,
      onPhase: (phase, snap) => {
        setDraftPhase(phase);
        const lockId = existingDraftId || snap.draftId;
        if (lockId) setDraftGenerating(lockId, phase === "queued" || phase === "waiting" || phase === "streaming");
      },
      onFrame: (frame) => {
        if (frame.kind === "thinking" && typeof frame.text === "string" && frame.text.length) {
          thinkingAcc += frame.text;
          setThinkingText(thinkingAcc);
        }
        // 本地 ref 累积；local state 只用于可见流式回显，不 dispatch reducer。
        if (frame.kind === "token" && typeof frame.text === "string" && frame.text.length) {
          streamRef.current += frame.text;
          setStreamText(streamRef.current);
        }
      },
      onSecretLocked: (lockedId) => {
        setUnlockEngineId(lockedId || engineId);
      },
      onError: (hint) => {
        setDraftError(hint);
        act({ type: "ui/toast", text: hint });
      },
      onTerminal: (snap) => {
        const lockId = existingDraftId || snap.draftId;
        if (lockId) setDraftGenerating(lockId, false);
        if (snap.phase === "succeeded") {
          act({ type: "history/checkpoint", label: "Generate draft" });
          const nextBody = stripCharCountAnnotations(snap.text || prompt);
          const nextTitle = s.customTitle || defaultTitleFromText(nextBody, prompt);
          streamRef.current = "";
          setStreamText("");
          setThinkingText("");
          localDirtyRef.current = false;
          if (existingDraftId) {
            void overwriteSyncedDraft(existingDraftId, nextBody)
              .then((saved) => {
                setExpectedUpdatedAt(saved.updated_at);
                act({
                  type: "studio/bindDraft",
                  draftId: existingDraftId,
                  title: nextTitle,
                  body: saved.text,
                });
              })
              .catch((err) => {
                setDraftError(err instanceof Error ? err.message : "Failed to save draft");
              });
          } else {
            act({ type: "studio/setTitle", title: nextTitle });
            act({ type: "studio/setBody", body: nextBody });
            if (snap.draftId) {
              act({
                type: "studio/bindDraft",
                draftId: snap.draftId,
                title: nextTitle,
                body: nextBody,
              });
              void readSyncedDraft(snap.draftId)
                .then((rec) => setExpectedUpdatedAt(rec.updated_at))
                .catch(() => {});
              void refreshDrafts();
            }
          }
        } else if (snap.phase === "cancelled") {
          act({ type: "ui/toast", text: `Stopped; kept ${snap.keptChars} characters` });
        } else if (snap.phase === "failed") {
          const msg = snap.error ?? "Generation failed. Retry or check engine settings.";
          setDraftError(msg);
          act({ type: "ui/toast", text: `${msg} (previous draft kept)` });
        }
      },
    });
    sessionRef.current = session;
    void session.start();
  }

  function generateDraft(): void {
    if (s.mode !== "write" || inFlight) return;
    const prompt = (genPrompts.write ?? "").trim();
    if (!prompt) {
      setDraftError("Enter a topic first");
      return;
    }
    if (!eng || !eng.engine_id) {
      setNoEngineNotice(true);
      return;
    }
    setNoEngineNotice(false);
    setDraftError(null);
    startStudioGeneration(prompt, eng.kind, eng.engine_id, boundDraftId);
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

  /// Both top and Distribute Confirm & Publish buttons share this flow.
  /// Auto-approve never skips the confirmation modal. Unsaved edits or missing
  /// draft bindings are saved first so server-side preflight checks real state.
  async function requestPublish(fromTop: boolean): Promise<void> {
    if (fromTop && s.rightTab !== "distribute") {
      act({ type: "studio/setRightTab", tab: "distribute" });
      setPublishHint("check destinations, then Confirm & Publish");
      return;
    }
    setPublishHint(null);
    if (selected.length === 0) {
      act({ type: "ui/toast", text: "Select at least one destination before publishing." });
      return;
    }
    let targetDraftId = boundDraftId;
    if (!targetDraftId || localDirtyRef.current) {
      targetDraftId = await saveDraftToCore();
      if (!targetDraftId) {
        return;
      }
    }
    setPublishTargetDraftId(targetDraftId);
    setPublishConfirm(true);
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
            <button type="button" className="pill-btn pill-outline pill-sm" data-testid="studioSaveToLibBtn" onClick={() => {
              // CV-74 任务18 / O-10=A：真实写 library 资产（非仅 toast，M26）。
              const stamps = Date.now();
              act({
                type: "asset/create",
                asset: {
                  id: `cv74-lib-${stamps}`,
                  projectId: wb.activeProjectId,
                  type: "write",
                  title: s.title || "Untitled draft",
                  body: s.body,
                  tags: s.hashtags.map((h) => h.replace(/^#/, "")),
                  author: per?.name ?? "Creator",
                  updated: "Just now",
                  pinned: false,
                  imageSrc: "",
                  w: 0,
                  h: 0,
                  alt: "",
                  origin: "creator",
                },
              });
              act({ type: "ui/toast", text: `Saved “${s.title || "Untitled draft"}” to Library` });
            }}>
              <UiIcon name="folder" size={13} /> Save to Library
            </button>
            <DialogTrigger id="calendarDialog" testid="studioScheduleBtn" className="pill-btn pill-sky pill-sm">
              <UiIcon name="calendar" size={13} /> Schedule
            </DialogTrigger>
            <button type="button" className="pill-btn pill-dark pill-sm" data-testid="studioTopPublishBtn" onClick={() => requestPublish(true)}>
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

      <div className="studio-grid" data-testid="studio-grid">
        <div className="od-stack" style={{ "--od-gap": "14px" } as React.CSSProperties}>
          {s.mode === "write" ? (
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
              <div className="od-cluster" style={{ "--od-gap": "6px", flexWrap: "wrap" } as React.CSSProperties}>
                <span id="studioWordCount" className="badge-pill badge-neutral" style={{ fontFamily: "var(--font-mono)" }}>
                  {wc} words · {readMin} min
                </span>
                {(() => {
                  const trimmedBody = s.body.trim();
                  const m = measureTightestTarget(trimmedBody, selected);
                  const breakdown = selected
                    .map((pid) => {
                      const pm = measureForPlatform(trimmedBody, pid);
                      return pm.limit !== undefined
                        ? `${pid}: ${pm.count}/${pm.limit} ${formatUnitLabel(pm.unit)}`
                        : `${pid}: ${pm.count} chars`;
                    })
                    .join(" · ");
                  return (
                    <>
                      <span
                        data-testid="studioCharLimitBadge"
                        className={`badge-pill ${m.over ? "badge-red" : "badge-neutral"}`}
                        style={{ fontFamily: "var(--font-mono)" }}
                        title={breakdown || "No destination selected"}
                      >
                        {m.limit !== undefined
                          ? `${m.platform ? `${m.platform}: ` : ""}${m.count} / ${m.limit}${m.over ? ` (+${m.overBy} over)` : ` (${m.remaining} left)`}`
                          : `${m.count} chars`}
                      </span>
                      {m.over ? (
                        <span className="od-cluster" data-testid="studioOverLimitActions" style={{ "--od-gap": "4px" } as React.CSSProperties}>
                          <button
                            type="button"
                            className="pill-btn pill-light pill-sm"
                            data-testid="studioTightenBtn"
                            onClick={() => applyQuickCraft("tighten")}
                          >
                            Tighten
                          </button>
                          <button
                            type="button"
                            className="pill-btn pill-sky pill-sm"
                            data-testid="studioSplitThreadBtn"
                            aria-expanded={splitPreviewOpen}
                            onClick={() => setSplitPreviewOpen((v) => !v)}
                          >
                            Split into Thread
                          </button>
                        </span>
                      ) : null}
                    </>
                  );
                })()}
              </div>
            </div>
            {splitPreviewOpen ? (() => {
              const target = measureTightestTarget(s.body.trim(), selected);
              const segments = target.limit !== undefined
                ? splitIntoThread(s.body, target.platform, target.limit)
                : [s.body.trim()].filter(Boolean);
              return (
                <div className="card-subtle od-stack" data-testid="studioSplitPreview" style={{ "--od-gap": "6px", fontSize: "12px" } as React.CSSProperties}>
                  <div className="od-row" style={{ justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                    <strong>Thread Split Preview ({segments.length} {segments.length === 1 ? "part" : "parts"}{target.platform ? ` · ${target.platform}` : ""})</strong>
                    <button type="button" className="pill-btn pill-outline pill-sm" data-testid="studioSplitCloseBtn" onClick={() => setSplitPreviewOpen(false)}>Close</button>
                  </div>
                  <div style={{ fontSize: "11px", color: "var(--ink-muted)" }}>
                    Original draft is unchanged. Copy individual parts to post as a thread.
                  </div>
                  {segments.map((seg, idx) => (
                    <div key={idx} className="od-row" data-testid={`studioSplitSegment-${idx}`} style={{ justifyContent: "space-between", alignItems: "flex-start", gap: "8px", padding: "6px 8px", borderRadius: "8px", border: "1px solid var(--rule-light)" }}>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ fontFamily: "var(--font-mono)", fontSize: "11px", color: "var(--ink-muted)", marginBottom: "2px" }}>
                          {idx + 1}/{segments.length} · {measureUnitCount(seg, target.unit)}{target.limit !== undefined ? ` / ${target.limit}` : ""} {formatUnitLabel(target.unit)}
                        </div>
                        <div style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{seg}</div>
                      </div>
                      <button
                        type="button"
                        className="pill-btn pill-light pill-sm"
                        data-testid={`studioSplitCopy-${idx}`}
                        onClick={() => {
                          if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
                            act({ type: "ui/toast", text: "Clipboard unavailable — copy this part manually." });
                            return;
                          }
                          navigator.clipboard.writeText(seg).then(
                            () => act({ type: "ui/toast", text: `Copied part ${idx + 1}/${segments.length}` }),
                            () => act({ type: "ui/toast", text: "Copy failed — copy this part manually." }),
                          );
                        }}
                      >
                        Copy
                      </button>
                    </div>
                  ))}
                </div>
              );
            })() : null}
            <div className="gen-drawer-card">
              <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
                <strong style={{ fontSize: "12.5px" }}>
                  <UiIcon name="sparkles" size={13} /> {boundDraftId ? "AI Refine / Rewrite Draft" : `Generate ${scenarioLabel.label} from Scratch`}
                </strong>
                <div className="od-cluster" style={{ gap: "6px" }}>
                  <span style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>Persona: {per?.name ?? "None"}</span>
                  <DarkSelect
                    className="select"
                    aria-label="Draft engine"
                    data-testid="studioEngineSelect"
                    style={{ width: "auto", padding: "3px 8px", fontSize: "11.5px" }}
                    value={eng?.engine_id ?? ""}
                    onChange={(e) => {
                      const nextId = e.target.value;
                      if (!nextId) return;
                      const row = engines.find((r) => r.engine_id === nextId);
                      if (row?.kind === "cli") {
                        void engineSetActive({ engine_id: nextId })
                          .then(() => {
                            act({ type: "home/setEngine", engineId: nextId });
                            notifyEnginesChanged();
                          })
                          .catch((err) => {
                            act({ type: "ui/toast", text: err instanceof Error ? err.message : "Failed to switch Local CLI" });
                          });
                        return;
                      }
                      act({ type: "home/setEngine", engineId: nextId });
                    }}
                  >
                    {engines.length ? engines.map((row) => (
                      <option key={row.engine_id} value={row.engine_id}>
                        {engineKindLabel(row)} · {engineDisplayName(row)}
                        {row.kind === "cli"
                          ? row.installed === false ? " — CLI not detected" : ""
                          : ` — ${apiKeyStatusLabel(row)}`}
                      </option>
                    )) : <option value="">No engine configured</option>}
                  </DarkSelect>
                </div>
              </div>
              <div className="field-hint" data-testid="studioEngineModeHint" style={{ margin: 0 }}>
                Current engine: {eng ? `${engineKindLabel(eng)} · ${engineDisplayName(eng)}` : "None"}. {ENGINE_MODE_HINT}
              </div>
              <div className="od-row" style={{ flexWrap: "wrap", gap: "8px" }}>
                <input
                  className="input"
                  id="studioWriteGenPrompt"
                  type="text"
                  value={genPrompts.write}
                  data-testid="studioWriteGenPrompt"
                  onChange={(e: ChangeEvent<HTMLInputElement>) => {
                    act({ type: "studio/setGenPrompt", mode: "write", text: e.target.value });
                    if (draftError === "Enter a topic first" && e.target.value.trim()) {
                      setDraftError(null);
                    }
                  }}
                  onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
                    if (e.key === "Enter") { e.preventDefault(); generateDraft(); }
                  }}
                  placeholder={boundDraftId ? "Describe how to refine the current draft..." : "Topic, premise, or scene (e.g. 'Rainy Kyoto walk with one 35mm prime')..."}
                  style={{ flex: 1, minWidth: 210 }}
                />
                <button type="button" className="pill-btn pill-dark pill-sm" id="studioWriteGenBtn" data-testid="studioGenerateDraftBtn" onClick={inFlight ? cancelDraft : generateDraft}>
                  <UiIcon name="bolt" size={12} /> {inFlight ? "Stop" : boundDraftId ? "Refine Draft" : "Generate Draft"}
                </button>
                {(draftPhase === "cancelled" || draftPhase === "failed") ? (
                  <button type="button" className="pill-btn pill-outline pill-sm" data-testid="studioRetryBtn" onClick={retryDraft}>Retry</button>
                ) : null}
              </div>
              {noEngineNotice ? (
                <div className="od-cluster" data-testid="studioNoEngineNotice" style={{ fontSize: "12px", color: "var(--ink-muted)", gap: "8px" }}>
                  <span>No writing engine configured yet. Add a local CLI or BYOK API engine in Settings.</span>
                  <button
                    type="button"
                    className="pill-btn pill-light pill-sm"
                    data-testid="studioGoSettingsBtn"
                    onClick={() => {
                      act({ type: "settings/setSection", section: "models", providerTab: "local-cli" });
                      act({ type: "nav/set", nav: "settings" });
                      navigateTo("settings");
                    }}
                  >
                    Open Settings
                  </button>
                </div>
              ) : null}
              <div className="od-row" data-testid="studioDraftStatus" style={{ fontSize: "11.5px", color: "var(--ink-muted)", minHeight: "16px", gap: "8px", flexWrap: "wrap" }}>
                {thinkingText && !streamText ? (
                  <span data-testid="studioDraftThinking" style={{ fontStyle: "italic", color: "var(--ink-subtle)" }}>
                    {thinkingText.slice(-160)}
                  </span>
                ) : null}
                {streamText ? <span data-testid="studioDraftStream">{streamText.slice(-120)}</span> : null}
                {draftError ? <span data-testid="studioDraftError">{draftError}</span> : null}
                {draftError && draftError !== "Enter a topic first" ? (
                  <button
                    type="button"
                    className="pill-btn pill-light pill-sm"
                    data-testid="studioDraftErrorSettingsBtn"
                    onClick={() => {
                      act({
                        type: "settings/setSection",
                        section: "models",
                        providerTab: eng?.kind === "api" ? "api-providers" : "local-cli",
                      });
                      act({ type: "nav/set", nav: "settings" });
                      navigateTo("settings");
                    }}
                  >
                    Open Settings
                  </button>
                ) : null}
                {inFlight ? <span data-testid="studioDraftPhase">{thinkingStatusLabel(draftPhase, Boolean(thinkingText), Boolean(streamText))}</span> : null}
                {(inFlight || thinkingText || streamText || draftError) ? (
                  <ThinkingPanelMeta
                    testIdPrefix="studioDraft"
                    personaName={per?.name}
                    memoryCount={(wb.settings.memoryEntries ?? []).length}
                  />
                ) : null}
              </div>
            </div>
            <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
              <div className="od-cluster" style={{ gap: "6px" }}>
                <DarkSelect
                  className="select"
                  aria-label="Switch saved draft"
                  data-testid="studioDraftSwitcher"
                  style={{ width: "auto", padding: "4px 8px", fontSize: "12px" }}
                  value={boundDraftId ?? ""}
                  onChange={(e) => { void switchToDraft(e.target.value); }}
                >
                  <option value="">New draft (unbound)</option>
                  {drafts.map((d) => (
                    <option key={d.draft_id} value={d.draft_id}>
                      {defaultTitleFromText(d.text, d.one_liner || d.draft_id).slice(0, 32)}
                    </option>
                  ))}
                </DarkSelect>
                <button
                  type="button"
                  className="pill-btn pill-light pill-sm"
                  data-testid="studioSaveDraftBtn"
                  disabled={savingDraft || editorReadOnly}
                  onClick={() => { void saveDraftToCore(); }}
                >
                  {savingDraft ? "Saving…" : "Save"}
                </button>
                {boundDraftId ? (
                  <button
                    type="button"
                    className="pill-btn pill-outline pill-sm"
                    data-testid="studioDeleteDraftBtn"
                    disabled={editorReadOnly}
                    onClick={() => { void deleteCurrentDraft(); }}
                  >
                    Delete Draft
                  </button>
                ) : null}
                {drafts.length > 0 ? (
                  <button
                    type="button"
                    className="pill-btn pill-outline pill-sm"
                    data-testid="studioManageDraftsBtn"
                    aria-expanded={manageDraftsOpen}
                    onClick={() => setManageDraftsOpen((v) => !v)}
                  >
                    Manage ({drafts.length})
                  </button>
                ) : null}
              </div>
              {boundDraftId && editorReadOnly ? (
                <span className="badge-pill badge-sky" data-testid="studioDraftReadOnlyBadge">Generating · Read-only</span>
              ) : null}
            </div>
            {manageDraftsOpen && drafts.length > 0 ? (
              <div className="card-subtle od-stack" data-testid="studioManageDraftsPanel" style={{ "--od-gap": "6px", maxHeight: "180px", overflowY: "auto" } as React.CSSProperties}>
                <div className="od-row" style={{ justifyContent: "space-between" }}>
                  <strong style={{ fontSize: "12px" }}>Saved drafts ({drafts.length})</strong>
                  <button type="button" className="pill-btn pill-light pill-sm" onClick={() => setManageDraftsOpen(false)}>Close</button>
                </div>
                {drafts.map((d) => (
                  <div key={d.draft_id} className="od-row" data-testid={`studioDraftRow-${d.draft_id}`} style={{ justifyContent: "space-between", gap: "8px", fontSize: "12px" }}>
                    <button
                      type="button"
                      className="pill-btn pill-light pill-sm od-truncate"
                      style={{ flex: 1, justifyContent: "flex-start", textAlign: "left" }}
                      onClick={() => {
                        void switchToDraft(d.draft_id);
                        setManageDraftsOpen(false);
                      }}
                    >
                      {defaultTitleFromText(d.text, d.one_liner || d.draft_id).slice(0, 42)}
                    </button>
                    <button
                      type="button"
                      className="pill-btn pill-danger pill-sm"
                      data-testid={`studioDeleteDraftRow-${d.draft_id}`}
                      aria-label={`Delete draft ${defaultTitleFromText(d.text, d.one_liner || d.draft_id)}`}
                      onClick={() => { void deleteDraftById(d.draft_id); }}
                    >
                      Delete
                    </button>
                  </div>
                ))}
              </div>
            ) : null}
            {syncedDraft.record?.interrupted ? (
              <div className="card-subtle od-row" data-testid="studioDraftInterrupted" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
                <span style={{ fontSize: "12px" }}>Previous generation was interrupted on restart; existing content was kept.</span>
                <div className="od-cluster" style={{ gap: "6px" }}>
                  <button type="button" className="pill-btn pill-light pill-sm" data-testid="studioInterruptedRetryBtn" onClick={generateDraft}>Retry</button>
                  <button type="button" className="pill-btn pill-outline pill-sm" data-testid="studioInterruptedDeleteBtn" onClick={() => { void deleteCurrentDraft(); }}>Delete</button>
                </div>
              </div>
            ) : null}
            {saveConflict ? (
              <div className="card-subtle od-row" data-testid="studioSaveConflict" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
                <span style={{ fontSize: "12px" }}>Newer changes were saved elsewhere. Choose how to proceed:</span>
                <div className="od-cluster" style={{ gap: "6px" }}>
                  <button type="button" className="pill-btn pill-light pill-sm" data-testid="studioConflictLoadLatest" onClick={() => { void loadLatestDraft(); }}>Load latest</button>
                  <button type="button" className="pill-btn pill-dark pill-sm" data-testid="studioConflictOverwrite" onClick={() => { void overwriteWithMyEdits(); }}>Keep mine & overwrite</button>
                </div>
              </div>
            ) : null}
            <div>
              <label className="field-label" htmlFor="studioTitleInput">Title / Hook</label>
              <input
                className="input"
                id="studioTitleInput"
                data-testid="studioTitleInput"
                type="text"
                readOnly={editorReadOnly}
                value={s.title}
                onChange={(e: ChangeEvent<HTMLInputElement>) => {
                  const title = e.target.value;
                  act({ type: "studio/setTitle", title });
                  if (boundDraftId) {
                    act({ type: "studio/bindDraft", draftId: boundDraftId, customTitle: title });
                  }
                }}
              />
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
              <textarea
                className="textarea"
                id="studioBodyInput"
                data-testid="studioBodyInput"
                rows={8}
                readOnly={editorReadOnly}
                placeholder="Write directly or generate a draft above..."
                value={s.body}
                onChange={(e: ChangeEvent<HTMLTextAreaElement>) => {
                  localDirtyRef.current = true;
                  act({ type: "studio/setBody", body: e.target.value });
                }}
              />
              {s.writeCraftOpen ? (
                <div className="od-cluster craft-row" data-testid="studioCraftRow" style={{ "--od-gap": "6px" } as React.CSSProperties}>
                  <span className="field-label" style={{ margin: 0 }}>Quick craft:</span>
                  {([
                    { id: "hook", label: "Hook" },
                    { id: "tighten", label: "Tighten" },
                    { id: "sensory", label: "Sensory" },
                    { id: "cta", label: "CTA" },
                  ] as const).map((c) => (
                    <button
                      type="button"
                      key={c.id}
                      className="pill-btn pill-light pill-sm"
                      data-testid={`studioQuickCraft-${c.id}`}
                      onClick={() => applyQuickCraft(c.id)}
                    >{c.label}</button>
                  ))}
                </div>
              ) : null}
            </div>
          </div>
          ) : null}

          {s.mode === "picture" ? (() => {
            const safeIdx = Math.min(activePicIdx, Math.max(0, gallery.length - 1));
            const activePic = gallery[safeIdx];
            const ratioMap: Record<string, string> = { natural: "auto", "1:1": "1 / 1", "4:5": "4 / 5", "16:9": "16 / 9" };
            const grades = [
              { id: "none", label: "Original", cls: "" },
              { id: "warm", label: "Warm Film", cls: "pic-grade-warm" },
              { id: "mono", label: "Noir B&W", cls: "pic-grade-mono" },
              { id: "crisp", label: "Crisp Editorial", cls: "pic-grade-crisp" },
              { id: "dusk", label: "Blue Hour", cls: "pic-grade-dusk" },
            ];
            const filterCss = picCompareOriginal
              ? "none"
              : `brightness(${picBrightness}%) contrast(${picContrast}%)${picGrade === "warm" ? " sepia(0.18) saturate(1.18)" : picGrade === "mono" ? " grayscale(1)" : picGrade === "crisp" ? " saturate(1.12)" : picGrade === "dusk" ? " hue-rotate(-8deg) saturate(1.15)" : ""}`;
            return (
              <div className="card od-stack" style={{ "--od-gap": "12px" } as React.CSSProperties} data-testid="studioPictureStage">
                <div className="gen-drawer-card">
                  <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
                    <strong style={{ fontSize: "12.5px" }}>
                      <UiIcon name="sparkles" size={13} /> Multi-photo carousel ({gallery.length}/6)
                    </strong>
                    <div className="od-cluster" style={{ "--od-gap": "6px" } as React.CSSProperties}>
                      <button type="button" className="pill-btn pill-light pill-sm" onClick={() => act({ type: "ui/toast", text: "Choose local images via Library to add slides." })}>
                        <UiIcon name="upload" size={12} /> Upload photos
                      </button>
                      <button type="button" className="pill-btn pill-light pill-sm" onClick={() => act({ type: "ui/openDialog", id: "pickerDialog", payload: { target: "studio-pic" } })}>
                        + From Library
                      </button>
                    </div>
                  </div>
                  <div className="od-row" style={{ flexWrap: "wrap", gap: "8px" }}>
                    <input className="input" data-testid="studioPicGenPrompt" value={genPrompts.picture ?? ""} placeholder="Describe new visual or improvement..." style={{ flex: 1, minWidth: 190 }} onChange={(e: ChangeEvent<HTMLInputElement>) => act({ type: "studio/setGenPrompt", mode: "picture", text: e.target.value })} />
                    <DarkSelect className="select" aria-label="Visual style" style={{ width: "auto", padding: "7px 10px", fontSize: "12.5px" }} value={picGrade} onChange={(e) => setPicGrade(e.target.value)}>
                      {grades.map((g) => <option key={g.id} value={g.id}>{g.label}</option>)}
                    </DarkSelect>
                    <button type="button" className="pill-btn pill-sky pill-sm" data-testid="studioPicReplaceGenBtn" onClick={() => act({ type: "studio/setTitle", title: (genPrompts.picture ?? "").slice(0, 60) || s.title })}>Replace Active</button>
                  </div>
                </div>
                <div className="pic-gallery-strip">
                  {gallery.map((pic, idx) => (
                    <button
                      type="button"
                      key={pic.id}
                      className={`pic-thumb-slot${idx === safeIdx ? " active" : ""}`}
                      data-testid={`studioPicSlot-${idx}`}
                      onClick={() => setActivePicIdx(idx)}
                      style={{ textAlign: "left" }}
                    >
                      {pic.imageSrc ? (
                        <img src={pic.imageSrc} alt={pic.alt || pic.title} className="od-media od-media-cover" style={{ "--od-ratio": "4 / 3", borderRadius: "8px" } as React.CSSProperties} />
                      ) : null}
                      <span className="od-truncate" style={{ fontSize: "11px", fontWeight: 700 }}>{idx === 0 ? "Cover · " : `${idx + 1}. `}{pic.title}</span>
                      <span style={{ fontSize: "10px", color: "var(--ink-muted)" }}>{pic.ratio || "natural"}</span>
                    </button>
                  ))}
                </div>
                {activePic ? (
                  <>
                    <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
                      <div>
                        <strong>{activePic.title}</strong>
                        <div style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>{activePic.note || "Active frame"}</div>
                      </div>
                      <div className="od-cluster" style={{ "--od-gap": "5px" } as React.CSSProperties}>
                        {(["natural", "1:1", "4:5", "16:9"] as const).map((r) => (
                          <button type="button" key={r} className={`pill-btn pill-sm ${picRatio === r ? "pill-dark" : "pill-light"}`} onClick={() => setPicRatio(r)}>{r}</button>
                        ))}
                        <button type="button" className={`pill-btn pill-sm ${picSafeGuide ? "pill-sky" : "pill-outline"}`} onClick={() => setPicSafeGuide((v) => !v)}>Safe Guide</button>
                      </div>
                    </div>
                    <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "6px" }}>
                      <div className="od-cluster" style={{ "--od-gap": "5px" } as React.CSSProperties}>
                        {grades.map((g) => (
                          <button type="button" key={g.id} className={`pill-btn pill-sm ${picGrade === g.id ? "pill-sky" : "pill-outline"}`} onClick={() => setPicGrade(g.id)}>{g.label}</button>
                        ))}
                      </div>
                      <button type="button" className={`pill-btn pill-sm ${picCompareOriginal ? "pill-dark" : "pill-light"}`} onClick={() => setPicCompareOriginal((v) => !v)}>
                        {picCompareOriginal ? "Showing Original" : "Compare Original"}
                      </button>
                    </div>
                    <div className="stage-frame" style={{ maxWidth: 440, margin: "0 auto", width: "100%" }}>
                      {activePic.imageSrc ? (
                        <img
                          src={activePic.imageSrc}
                          alt={activePic.alt || activePic.title}
                          className={`od-media ${picRatio === "natural" ? "" : "od-media-cover"}`}
                          style={{ "--od-ratio": ratioMap[picRatio] ?? "auto", filter: filterCss } as React.CSSProperties}
                        />
                      ) : (
                        <div style={{ padding: "48px 20px", textAlign: "center", color: "var(--ink-muted)", fontSize: "12.5px" }}>{activePic.title}</div>
                      )}
                      {picOverlayOn && !picCompareOriginal ? (
                        <div style={{ position: "absolute", inset: "12%", display: "flex", alignItems: "flex-end", pointerEvents: "none" }}>
                          <div style={{ background: "rgba(17,19,24,0.78)", color: "#fff", padding: "9px 13px", borderRadius: 10, fontSize: 14, fontWeight: 700 }}>
                            {picOverlayText || s.title.slice(0, 46)}
                          </div>
                        </div>
                      ) : null}
                      {picSafeGuide ? (
                        <div className="safe-guide-overlay"><span className="safe-guide-tag">Central Safe Zone</span></div>
                      ) : null}
                    </div>
                    <div className="cards-2col">
                      <div>
                        <label className="field-label" htmlFor="studioPicBrightRange">Brightness ({picBrightness}%)</label>
                        <input id="studioPicBrightRange" type="range" min={75} max={125} value={picBrightness} onChange={(e) => setPicBrightness(Number(e.target.value))} style={{ width: "100%" }} />
                      </div>
                      <div>
                        <label className="field-label" htmlFor="studioPicContrastRange">Contrast ({picContrast}%)</label>
                        <input id="studioPicContrastRange" type="range" min={80} max={130} value={picContrast} onChange={(e) => setPicContrast(Number(e.target.value))} style={{ width: "100%" }} />
                      </div>
                    </div>
                    <div className="card-subtle od-stack" style={{ "--od-gap": "8px" } as React.CSSProperties}>
                      <div className="od-row" style={{ justifyContent: "space-between" }}>
                        <strong style={{ fontSize: "12.5px" }}>Safe-Area Cover Headline</strong>
                        <button type="button" className={`pill-btn pill-sm ${picOverlayOn ? "pill-dark" : "pill-outline"}`} onClick={() => setPicOverlayOn((v) => !v)}>
                          {picOverlayOn ? "Overlay On" : "Add Cover Text"}
                        </button>
                      </div>
                      <input className="input" type="text" value={picOverlayText} onChange={(e) => setPicOverlayText(e.target.value)} placeholder="Headline inside 70% safe zone..." style={{ padding: "6px 10px", fontSize: "12.5px" }} />
                    </div>
                  </>
                ) : null}
              </div>
            );
          })() : null}
          {s.mode === "video" ? (() => {
            const shots = s.videoShots ?? [];
            const firstThumb = gallery[0]?.imageSrc ?? "";
            return (
              <div className="card od-stack" style={{ "--od-gap": "12px" } as React.CSSProperties} data-testid="studioVideoStage">
                <div className="gen-drawer-card">
                  <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
                    <strong style={{ fontSize: "12.5px" }}>
                      <UiIcon name="sparkles" size={13} /> Storyboard Generator
                    </strong>
                    <div className="od-cluster" style={{ "--od-gap": "6px" } as React.CSSProperties}>
                      <button type="button" className="pill-btn pill-light pill-sm" onClick={() => act({ type: "studio/setGenPrompt", mode: "video", text: (s.body || s.title).slice(0, 140) })}>Pull from Draft</button>
                      <button type="button" className="pill-btn pill-light pill-sm" onClick={() => act({ type: "ui/openDialog", id: "pickerDialog", payload: { target: "studio-vid" } })}>Swap Clip</button>
                    </div>
                  </div>
                  <div className="od-row" style={{ flexWrap: "wrap", gap: "8px" }}>
                    <input className="input" data-testid="studioVidGenPrompt" value={genPrompts.video ?? ""} placeholder="Describe cuts &amp; character outfit continuity..." style={{ flex: 1, minWidth: 200 }} onChange={(e: ChangeEvent<HTMLInputElement>) => act({ type: "studio/setGenPrompt", mode: "video", text: e.target.value })} />
                  </div>
                </div>
                <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
                  <strong>Video Storyboard ({shots.length} shots)</strong>
                  <div className="od-cluster" style={{ "--od-gap": "6px" } as React.CSSProperties}>
                    <button type="button" className="pill-btn pill-light pill-sm" onClick={() => {
                      const nextIdx = shots.length;
                      act({
                        type: "studio/setVideoShots",
                        shots: [...shots, { id: `vs-${Date.now()}`, time: `0:${String(Math.min(59, nextIdx * 8)).padStart(2, "0")}`, label: `${String(nextIdx + 1).padStart(2, "0")} · New Cut`, prompt: "Consistent lighting and wardrobe framing", stable: false }],
                      });
                    }}>+ Shot</button>
                  </div>
                </div>
                <div className="stage-frame">
                  {firstThumb ? (
                    <img src={firstThumb} alt={shots[0]?.label || "Storyboard preview"} className="od-media" style={{ maxHeight: 280, objectFit: "contain", margin: "0 auto" }} />
                  ) : (
                    <div style={{ padding: "56px 20px", textAlign: "center", color: "var(--ink-muted)", fontSize: "12.5px" }}>Storyboard preview</div>
                  )}
                  <div style={{ position: "absolute", bottom: 10, left: 12, right: 12, background: "rgba(17,19,24,0.78)", color: "#fff", padding: "7px 11px", borderRadius: 10, fontSize: "12.5px" }}>
                    {shots[0] ? `${shots[0].time} · ${shots[0].label}` : "0:00 · Opening hook"}
                  </div>
                </div>
                <div className="od-stack" style={{ "--od-gap": "6px" } as React.CSSProperties}>
                  {shots.map((sh, idx) => (
                    <div key={sh.id} className={`card-subtle video-shot-row od-row${idx === 0 ? " active-shot" : ""}`} data-testid={`studioShot-${idx}`} style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "8px", padding: "8px 10px" }}>
                      <div className="od-cluster" style={{ "--od-gap": "6px", flex: "1 1 260px" } as React.CSSProperties}>
                        <span className="kbd-chip">{sh.time}</span>
                        <input className="input" data-testid={`studioShotLabel-${idx}`} value={sh.label} style={{ width: 140, padding: "3px 7px", fontSize: 12, fontWeight: 700 }} aria-label="Shot label" onChange={(e: ChangeEvent<HTMLInputElement>) => {
                          const next = shots.map((x, i) => (i === idx ? { ...x, label: e.target.value } : x));
                          act({ type: "studio/setVideoShots", shots: next });
                        }} />
                        <input className="input" value={sh.prompt} style={{ flex: 1, minWidth: 130, padding: "3px 7px", fontSize: 11.5, color: "var(--ink-muted)" }} aria-label="Shot prompt" onChange={(e: ChangeEvent<HTMLInputElement>) => {
                          const next = shots.map((x, i) => (i === idx ? { ...x, prompt: e.target.value } : x));
                          act({ type: "studio/setVideoShots", shots: next });
                        }} />
                      </div>
                      <button type="button" className={`pill-btn pill-sm ${sh.stable ? "pill-sky" : "pill-danger"}`} style={{ padding: "3px 9px", fontSize: 11 }} data-testid={`studioShotToggle-${idx}`} onClick={() => {
                        const next = shots.map((x, i) => (i === idx ? { ...x, stable: !x.stable } : x));
                        act({ type: "studio/setVideoShots", shots: next });
                      }}>{sh.stable ? "Stable" : "Re-roll"}</button>
                    </div>
                  ))}
                </div>
              </div>
            );
          })() : null}
          {s.mode === "audio" ? (() => {
            const wave = [30, 50, 75, 45, 85, 65, 50, 88, 72, 54, 80, 44];
            return (
              <div className="card od-stack" style={{ "--od-gap": "12px" } as React.CSSProperties} data-testid="studioAudioStage">
                <div className="gen-drawer-card">
                  <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
                    <strong style={{ fontSize: "12.5px" }}>
                      <UiIcon name="sparkles" size={13} /> Voiceover Generator
                    </strong>
                    <div className="od-cluster" style={{ "--od-gap": "6px" } as React.CSSProperties}>
                      <button type="button" className="pill-btn pill-light pill-sm" onClick={() => act({ type: "studio/setAudioTranscript", text: s.body || s.title })}>Read Draft</button>
                      <button type="button" className="pill-btn pill-light pill-sm" onClick={() => act({ type: "ui/openDialog", id: "pickerDialog", payload: { target: "studio-aud" } })}>+ From Library</button>
                    </div>
                  </div>
                  <div className="od-row" style={{ flexWrap: "wrap", gap: "8px" }}>
                    <input className="input" data-testid="studioAudGenPrompt" value={genPrompts.audio ?? ""} placeholder="Topic or spoken narration cue..." style={{ flex: 1, minWidth: 170 }} onChange={(e: ChangeEvent<HTMLInputElement>) => act({ type: "studio/setGenPrompt", mode: "audio", text: e.target.value })} />
                    <DarkSelect className="select" aria-label="Voice preset" style={{ width: "auto", padding: "7px 10px", fontSize: "12.5px" }} value={audVoice} onChange={(e) => setAudVoice(e.target.value)}>
                      {["Warm Studio Host", "Calm Documentary", "Crisp Tech Brief", "Late-Night Storyteller"].map((v) => <option key={v} value={v}>{v}</option>)}
                    </DarkSelect>
                    <DarkSelect className="select" aria-label="Playback pace" style={{ width: "auto", padding: "7px 10px", fontSize: "12.5px" }} value={audSpeed} onChange={(e) => setAudSpeed(e.target.value)}>
                      {["0.9x", "1.0x", "1.15x"].map((sp) => <option key={sp} value={sp}>{sp}</option>)}
                    </DarkSelect>
                  </div>
                </div>
                <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
                  <div>
                    <strong>Audio narration</strong>{" "}
                    <span className="badge-pill badge-sky">{audVoice} · {audSpeed}</span>
                  </div>
                  <span className="badge-pill badge-active">-16 LUFS Master</span>
                </div>
                <div className="waveform-bars">
                  {wave.map((v, wi) => (
                    <div key={wi} className={`waveform-bar${wi < 4 ? " played" : ""}`} style={{ height: `${v}%` }} />
                  ))}
                </div>
                <textarea className="textarea" data-testid="studioAudioTranscript" rows={3} aria-label="Voiceover transcript" value={s.audioTranscript ?? ""} onChange={(e: ChangeEvent<HTMLTextAreaElement>) => act({ type: "studio/setAudioTranscript", text: e.target.value })} />
              </div>
            );
          })() : null}
          {s.mode === "music" ? (() => {
            const wave = [36, 48, 64, 72, 58, 84, 90, 76, 62, 88, 94, 80];
            const bpm = s.musicBpm ?? 88;
            return (
              <div className="card od-stack" style={{ "--od-gap": "12px" } as React.CSSProperties} data-testid="studioMusicStage">
                <div className="gen-drawer-card">
                  <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
                    <strong style={{ fontSize: "12.5px" }}>
                      <UiIcon name="sparkles" size={13} /> Compose Music Score
                    </strong>
                    <div className="od-cluster" style={{ "--od-gap": "6px" } as React.CSSProperties}>
                      <button type="button" className="pill-btn pill-light pill-sm" onClick={() => act({ type: "ui/openDialog", id: "pickerDialog", payload: { target: "studio-mus" } })}>+ From Library</button>
                      <DarkSelect className="select" aria-label="Music mood" style={{ width: "auto", padding: "5px 8px", fontSize: "12px" }} value={musMood} onChange={(e) => setMusMood(e.target.value)}>
                        {["Lo-Fi Warmth", "Felt Piano Ambient", "Analog Synth Pulse", "Acoustic Morning"].map((m) => <option key={m} value={m}>{m}</option>)}
                      </DarkSelect>
                      <DarkSelect className="select" aria-label="Musical key" style={{ width: "auto", padding: "5px 8px", fontSize: "12px" }} value={musKey} onChange={(e) => setMusKey(e.target.value)}>
                        {["Fmaj7", "Cmin", "Am7", "Dmaj9"].map((k) => <option key={k} value={k}>{k}</option>)}
                      </DarkSelect>
                    </div>
                  </div>
                  <div className="od-row" style={{ flexWrap: "wrap", gap: "8px" }}>
                    <input className="input" data-testid="studioMusGenPrompt" value={genPrompts.music ?? ""} placeholder="Describe instruments, tempo &amp; scene sync..." style={{ flex: 1, minWidth: 170 }} onChange={(e: ChangeEvent<HTMLInputElement>) => act({ type: "studio/setGenPrompt", mode: "music", text: e.target.value })} />
                    <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "12px" }}>
                      BPM <input type="range" min={60} max={140} data-testid="studioMusBpmRange" value={bpm} style={{ width: 80 }} onChange={(e: ChangeEvent<HTMLInputElement>) => act({ type: "studio/setMusicParams", patch: { musicBpm: Number(e.target.value) } })} />
                      <strong style={{ fontFamily: "var(--font-mono)" }}>{bpm}</strong>
                    </label>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "12px", cursor: "pointer" }}>
                      <input type="checkbox" checked={musDuck} onChange={(e) => setMusDuck(e.target.checked)} /> Duck -12 dB
                    </label>
                  </div>
                </div>
                <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
                  <div>
                    <strong>Score preview</strong>{" "}
                    <span className="badge-pill badge-sky">{bpm} BPM · {musMood} · {musKey}</span>
                  </div>
                  <span className="badge-pill badge-neutral">{musDuck ? "-12 dB Sidechain Active" : "Full Stem"}</span>
                </div>
                <div className="waveform-bars">
                  {wave.map((v, wi) => (
                    <div key={wi} className={`waveform-bar${wi < 5 ? " played" : ""}`} style={{ height: `${v}%` }} />
                  ))}
                </div>
                <div className="dual-track-box">
                  <div className="od-row" style={{ justifyContent: "space-between", fontSize: "11px", fontWeight: 700 }}>
                    <span>Dual-Track Mix · Voiceover vs BGM Ducking</span>
                    <span style={{ color: "var(--sky-ink)" }}>{musDuck ? "-12 dB Sidechain Active" : "Full Stem"}</span>
                  </div>
                  <div className="duck-envelope">
                    {wave.map((v, wi) => {
                      const ducked = wi >= 2 && wi <= 8;
                      return (
                        <span key={wi} className={ducked ? "ducked" : ""} style={{ height: `${ducked && musDuck ? Math.max(22, Math.round(v * 0.4)) : Math.max(30, v)}%` }} />
                      );
                    })}
                  </div>
                </div>
                <textarea className="textarea" rows={2} aria-label="Music prompt" value={s.musicPrompt ?? ""} onChange={(e: ChangeEvent<HTMLTextAreaElement>) => act({ type: "studio/setMusicParams", patch: { musicPrompt: e.target.value } })} />
              </div>
            );
          })() : null}
        </div>

        <div className="card od-stack" style={{ "--od-gap": "12px" } as React.CSSProperties}>
          <div className="seg-tabs studio-right-tabs" role="tablist" aria-label="Studio panel" style={{ width: "100%" }} data-testid="studio-seg-tabs">
            {(["distribute", "previews", "checks", "copilot"] as const).map((tab) => {
              const activeRightTab = s.rightTab || "distribute";
              const isActive = activeRightTab === tab;
              const label = tab === "distribute" ? "Distribute" : tab === "previews" ? "Previews" : tab === "checks" ? "Checks" : "Copilot";
              return (
                <button
                  key={tab}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  className={`seg-tab${isActive ? " active is-active" : ""}`}
                  style={{ flex: 1 }}
                  data-testid={`studioTab-${tab}`}
                  onClick={() => act({ type: "studio/setRightTab", tab })}
                >
                  {label}
                </button>
              );
            })}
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
              {/* CV-74 任务13 / O-5=A：合规档下拉 + 标题建议按钮（原型 :5043/:5061-5063）。
                  lastChecks 是 Record<string, boolean>，合规档以字符串值写入 profile 键（spread 读回同源）。 */}
              <div className="od-cluster" style={{ "--od-gap": "6px" } as React.CSSProperties}>
                <label className="field-label" style={{ margin: 0 }} htmlFor="studioComplianceProfile">Compliance profile</label>
                <DarkSelect
                  id="studioComplianceProfile"
                  data-testid="studioComplianceProfile"
                  className="select"
                  value={String((s.lastChecks as Record<string, unknown> | null)?.complianceProfile ?? "general")}
                  onChange={(e: ChangeEvent<HTMLSelectElement>) => act({
                    type: "studio/setLastChecks",
                    checks: { ...(s.lastChecks ?? {}), complianceProfile: e.target.value } as unknown as Record<string, boolean>,
                  })}
                >
                  <option value="general">General</option>
                  <option value="brand-safe">Brand safe</option>
                  <option value="strict">Strict</option>
                </DarkSelect>
                <button
                  type="button"
                  className="pill-btn pill-light pill-sm"
                  data-testid="studioTitleSuggestBtn"
                  onClick={() => act({ type: "studio/setTitle", title: `${s.title || "Untitled"} · suggested hook` })}
                >Suggest title</button>
              </div>
            </div>
          ) : null}
          {s.rightTab === "copilot" ? (
            <div className="card od-stack" data-testid="studioCopilotPanel">
              <strong>Craft Copilot · {typeLabel(s.mode)}</strong>
              <div className="od-cluster">
                {["Tighten the hook", "Suggest #hashtags", "Add a CTA"].map((label) => (
                  <button
                    type="button"
                    key={label}
                    className="pill-btn pill-light pill-sm"
                    data-testid={`studioCopilotChip-${label}`}
                    onClick={() => {
                      if (label === "Suggest #hashtags") {
                        applySuggestHashtags();
                      } else if (label === "Tighten the hook") {
                        applyQuickCraft("tighten");
                      } else if (label === "Add a CTA") {
                        applyQuickCraft("cta");
                      }
                    }}
                  >
                    {label}
                  </button>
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
                  <span className="badge-pill badge-active" title="Publishing always requires confirmation">
                    <UiIcon name="lock" size={10} /> Manual approval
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
                      addTag(e.currentTarget.value);
                      e.currentTarget.value = "";
                    }
                  }}
                />
                <button type="button" className="pill-btn pill-light pill-sm" data-testid="studioAddTagBtn" onClick={(e: React.MouseEvent<HTMLButtonElement>) => {
                  const input = e.currentTarget.parentElement?.querySelector<HTMLInputElement>('[data-testid="studioTagInput"]');
                  if (input) { addTag(input.value); input.value = ""; }
                }}>+ Add</button>
                <button type="button" className="pill-btn pill-outline pill-sm" data-testid="studioToggleTagPlaceBtn" aria-pressed={hashtagPlacement === "inline"} onClick={() => act({
                  type: "studio/setHashtagPlacement",
                  placement: hashtagPlacement === "footer" ? "inline" : "footer",
                })}>{hashtagPlacement === "inline" ? "Inline" : "Footer"} tags</button>
                <button type="button" className="pill-btn pill-outline pill-sm" data-testid="studioSuggestTagsBtn" onClick={applySuggestHashtags}>Suggest</button>
              </div>
              {/* CV-74 任务14 / O-11=A：位置口径预览（inline 同行追加 / footer 换行）。 */}
              <div className="dist-plan-meta" data-testid="studioTagPlacementPreview" style={{ whiteSpace: "pre-line" }}>
                {hashtagPlacement === "inline"
                  ? `${s.body} ${s.hashtags.join(" ")}`.trim()
                  : s.hashtags.length
                    ? `${s.body.trim()}\n\n${s.hashtags.join(" ")}`.trim()
                    : `${s.body}`.trim()}
              </div>
              <div className="dist-plan-meta">
                <span>
                  <UiIcon name="calendar" size={11} />{" "}
                  {selected.length
                    ? `${selected.length} item${selected.length === 1 ? "" : "s"} · 1 per destination · today`
                    : "No destinations picked yet"}
                </span>
                <span>
                  <UiIcon name="plug" size={11} /> {connectedChannels.length} connected · {soon.length} coming soon
                </span>
              </div>
            </div>

            <div className="od-stack" style={{ "--od-gap": "6px" } as React.CSSProperties}>
              <div className="field-label" style={{ margin: 0 }}>Destinations ({per?.name ?? "No persona"})</div>
              <div className="od-cluster" style={{ "--od-gap": "5px" } as React.CSSProperties}>
                {destinationChoices.map((d) => {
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
                <button
                  type="button"
                  className="pill-btn pill-outline pill-sm"
                  data-testid="studioAddPlatformBtn"
                  style={{ padding: "4px 9px", fontSize: "11.5px" }}
                  onClick={() => {
                    act({ type: "nav/set", nav: "persona" });
                    navigateTo("persona");
                  }}
                >
                  <UiIcon name="plus" size={11} /> Add platform
                </button>
              </div>
              {/* CV-74 任务15 / O-6=A,F3：Auto-Adapt Copy 写 platformOverrides（M23）。 */}
              <button type="button" className="pill-btn pill-sky pill-sm" data-testid="studioAutoAdaptBtn" onClick={autoAdaptCopy}>
                <UiIcon name="sparkles" size={11} /> Auto-Adapt Copy
              </button>
            </div>
            {/* CV-139: per-platform signal strategy, UI-only, never into copy. */}
            <PlatformSignalCards descriptors={selected.map((id) => socialCtx?.getDescriptor(id)).filter((d): d is NonNullable<typeof d> => Boolean(d))} />

            {/* CV-74 任务15 / O-6=A：目的地覆盖文案编辑（写回 platformOverrides，可见）。 */}
            {selected.length ? (
              <div className="od-stack" style={{ "--od-gap": "5px" } as React.CSSProperties} data-testid="studioOverrideEditors">
                {selected.map((id) => (
                  <label key={id} className="od-row" style={{ gap: "8px", fontSize: "11.5px" }}>
                    <span style={{ minWidth: 96 }}>{PLATFORM_SHORT[id] ?? id} copy</span>
                    <input
                      className="input"
                      data-testid={`studioOverrideEdit-${id}`}
                      value={extra.platformOverrides?.[id] ?? ""}
                      placeholder={`Adapted copy for ${PLATFORM_TITLE[id] ?? id}`}
                      onChange={(e: ChangeEvent<HTMLInputElement>) => setOverrideCopy(id, e.target.value)}
                    />
                  </label>
                ))}
              </div>
            ) : null}

            <div className="od-stack" style={{ "--od-gap": "7px" } as React.CSSProperties}>
              {selected.length ? (
                selected.map((id) => {
                  const st = distributeStatusFor(id);
                  const isLiveChannel = isPlatformLiveConnectable(id);
                  const isConnected = isPlatformLiveConnected(id, bluesky, xState, socialCtx?.accounts);
                  const chanAcct = socialCtx?.accounts[id];
                  const chanStatus =
                    id === "x"
                      ? xState.status
                      : id === "bluesky"
                        ? bluesky.status
                        : (chanAcct?.status ?? "disconnected");
                  const chanHandle =
                    id === "x"
                      ? xState.handle
                      : id === "bluesky"
                        ? bluesky.handle
                        : (chanAcct?.handle ?? null);
                  const chanLabel =
                    socialCtx?.getDescriptor(id)?.display_name ?? PLATFORM_TITLE[id] ?? id;
                  const handleText = isLiveChannel
                    ? chanHandle
                      ? `@${chanHandle}`
                      : chanStatus === "expired"
                        ? `${chanLabel} authorization expired`
                        : chanStatus === "unreachable"
                          ? `${chanLabel} unreachable`
                          : "Not connected"
                    : "Coming soon";
                  const badgeCls = st.state === "published" ? "badge-active" : st.state === "scheduled" ? "badge-sky" : "badge-neutral";
                  return (
                    <div className="card-subtle od-stack" style={{ "--od-gap": "4px" } as React.CSSProperties} key={id}>
                      <div className="od-row" style={{ justifyContent: "space-between", gap: "8px" }}>
                        <div className="od-row" style={{ "--od-gap": "8px", minWidth: 0 } as React.CSSProperties}>
                          <PlatformMark id={id} size={12} />
                          <div style={{ minWidth: 0 }}>
                            <div className="od-truncate" style={{ fontSize: "12.5px", fontWeight: 700 }}>{PLATFORM_TITLE[id] ?? id}</div>
                            <div className="od-truncate" style={{ fontSize: "11px", color: "var(--ink-muted)" }} data-testid={`studio-dest-handle-${id}`}>{handleText}</div>
                          </div>
                        </div>
                        <div className="od-cluster" style={{ "--od-gap": "4px" } as React.CSSProperties}>
                          <span className={`badge-pill ${isConnected ? "badge-active" : isLiveChannel ? (chanStatus === "expired" ? "badge-amber" : "badge-neutral") : "badge-soon"}`}>
                            {isConnected
                              ? "Connected"
                              : isLiveChannel
                                ? chanStatus === "expired"
                                  ? "Expired"
                                  : chanStatus === "unreachable"
                                    ? "Unreachable"
                                    : "Disconnected"
                                : "Coming soon"}
                          </span>
                          <span className={`badge-pill ${badgeCls}`} data-testid={`studio-dest-status-${id}`}>{st.label}</span>
                        </div>
                      </div>
                      <div style={{ fontSize: "11px", color: "var(--ink-subtle)" }}>
                        <UiIcon name="plug" size={10} />{" "}
                        {isLiveChannel
                          ? `Publishes live through your connected ${chanLabel} account after confirmation.`
                          : "Live publishing not yet supported — not sent."}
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
                  <button
                    type="button"
                    className="pill-btn pill-light pill-sm"
                    data-testid="studioSeeAllPlatformsBtn"
                    style={{ padding: "2px 8px", fontSize: "11px" }}
                    onClick={() => {
                      act({ type: "nav/set", nav: "persona" });
                      navigateTo("persona");
                    }}
                  >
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
                  These channels are coming soon. Connected platforms above support live publishing.
                </span>
              </div>
            ) : null}

            <label className="card-subtle od-row" style={{ justifyContent: "space-between", gap: "10px", cursor: "pointer" }}>
              <span>
                <strong style={{ display: "block", fontSize: "12.5px" }}>Auto-approve preference</strong>
                <span style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>
                  Publishing always requires confirmation before anything is sent live.
                </span>
              </span>
              <input type="checkbox" checked={auto} data-testid="studioAutoApprove" onChange={(e: ChangeEvent<HTMLInputElement>) => act({ type: "studio/setAutoApprove", value: e.target.checked })} />
            </label>

            <div className="od-stack" style={{ "--od-gap": "7px", paddingTop: "10px", borderTop: "1px solid var(--rule-soft)" } as React.CSSProperties}>
              <button type="button" className="pill-btn pill-dark" style={{ justifyContent: "center" }} disabled={selected.length === 0 || savingDraft} data-testid="studioPublishBtn" onClick={() => void requestPublish(false)}>
                <UiIcon name="bolt" size={13} /> Confirm &amp; Publish
              </button>
              <div className="od-row" style={{ gap: "6px", justifyContent: "center", flexWrap: "wrap" }}>
                <button type="button" className="pill-btn pill-light pill-sm" data-testid="studioDryRunBtn" onClick={() => {
                  // CV-74 任务20 / O-10=A：写 lastDryRun（非仅 toast，M28）。
                  const value = `${selected.length} destination(s) · ${new Date().toISOString()}`;
                  setDryRunOpen((v) => !v);
                  act({ type: "studio/setLastDryRun", value });
                  act({ type: "ui/toast", text: `Dry run: ${selected.length} destination(s) (no post sent)` });
                }}>Dry run</button>
                <button type="button" className="pill-btn pill-light pill-sm" data-testid="studioPrepareDraftsBtn" onClick={() => {
                  // CV-74 任务20 / O-10=A：无已连接目的地时拒绝（原型 :8737）；有目的地写日历草稿 + preparedAt（非仅 toast）。
                  if (selected.length === 0) {
                    act({ type: "ui/toast", text: "Pick at least one destination first" });
                    return;
                  }
                  const stamps = Date.now();
                  const preparedAt = new Date(stamps).toISOString();
                  selected.forEach((id, i) => {
                    act({
                      type: "calendar/upsertEvent",
                      event: {
                        id: `cv74-draft-${stamps}-${i}`,
                        date: wb.calendar.todayIso || "2026-12-21",
                        time: "09:00",
                        title: s.title || "Untitled post",
                        body: (extra.platformOverrides?.[id] || s.body),
                        status: "draft",
                        personaId: wb.activePersonaId,
                        platforms: [id],
                        hashtags: [...s.hashtags],
                        bundleSummary: `Draft slot · ${s.title || "Untitled post"}`,
                        projectId: wb.activeProjectId,
                        assetIds: [],
                      },
                      createLibraryAsset: false,
                    });
                  });
                  act({ type: "studio/setPreparedAt", value: preparedAt });
                  act({ type: "ui/toast", text: "Prepared as drafts" });
                }}>
                  <UiIcon name="calendar" size={12} /> Prepare as drafts
                </button>
                <button type="button" className="pill-btn pill-light pill-sm" data-testid="studioScheduleInsteadBtn" onClick={() => act({ type: "ui/openDialog", id: "calendarDialog", payload: { title: s.title } })}>
                  <UiIcon name="calendar" size={12} /> Schedule instead
                </button>
                <DialogTrigger id="promoteWorkflowDialog" testid="studioPromoteWorkflowBtn" className="pill-btn pill-sky pill-sm">
                  <UiIcon name="workflow" size={12} /> Save as Workflow
                </DialogTrigger>
              </div>
              {dryRunOpen ? (
                <div
                  className="card-subtle od-stack"
                  data-testid="studioDryRunPreview"
                  style={{ "--od-gap": "6px", fontSize: "12px", marginTop: "6px" } as React.CSSProperties}
                >
                  <strong>Preflight check (preview only — no post sent)</strong>
                  {selected.length === 0 ? (
                    <div style={{ color: "var(--ink-muted)" }}>No destinations selected. Pick at least one channel above.</div>
                  ) : selected.map((pid) => {
                    const dest = MOCK_DESTINATIONS.find((d) => d.id === pid);
                    const live = isPlatformLiveConnected(pid, bluesky, xState, socialCtx?.accounts);
                    const m = measureForPlatform(s.body.trim(), pid);
                    return (
                      <div key={pid} className="od-row" style={{ justifyContent: "space-between", gap: "8px" }}>
                        <span>{dest ? dest.id : pid}</span>
                        <span className="od-cluster" style={{ "--od-gap": "6px" } as React.CSSProperties}>
                          <span className={`badge-pill ${live ? "badge-active" : "badge-neutral"}`}>{live ? "Connected" : "Not connected"}</span>
                          {m.limit !== undefined ? (
                            <span className={`badge-pill ${m.over ? "badge-red" : "badge-neutral"}`}>{m.count}/{m.limit} {formatUnitLabel(m.unit)}{m.over ? ` (+${m.overBy} over)` : ""}</span>
                          ) : (
                            <span className="badge-pill badge-neutral">{m.count} chars</span>
                          )}
                        </span>
                      </div>
                    );
                  })}
                </div>
              ) : null}
              <div style={{ fontSize: "11px", color: "var(--ink-subtle)", textAlign: "center" }}>
                Confirm &amp; Publish always asks you to confirm before sending live.
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* CV-74 任务19 / T24：非 distribute tab 顶部入口提示（本步不发布，M32）。 */}
      {publishHint ? (
        <div className="field-hint" data-testid="studioPublishHint" role="status">{publishHint}</div>
      ) : null}

      {/* CV-74 任务19 / T24：二次确认 modal（local 态，复用 ui/Modal.tsx 三关闭路径）。
          与 ui.openDialog / #accountFlyout 互斥：仅 publishConfirm 时挂载（INV-13）。 */}
      {publishConfirm ? (
        <PublishConfirmModal
          id="studioPublishConfirm"
          title="Confirm & Publish"
          platforms={selected}
          draftId={publishTargetDraftId ?? boundDraftId}
          postTitle={s.title || "Untitled post"}
          previewText={effectivePublishText}
          previewTextByPlatform={previewTextByPlatform}
          usingPlatformOverride={usingBlueskyOverride}
          overridePlatforms={overridePlatforms}
          onClose={() => setPublishConfirm(false)}
          onPublished={(res) => {
            void refreshPublishHistory(publishTargetDraftId ?? boundDraftId);
            const label = res.platform === "x" ? "X" : "Bluesky";
            act({ type: "ui/toast", text: `Published to ${label}` });
          }}
          onPlatformPublished={(platform) => {
            void refreshPublishHistory(publishTargetDraftId ?? boundDraftId);
            const label = platform === "x" ? "X" : "Bluesky";
            act({ type: "ui/toast", text: `Published to ${label}` });
          }}
        />
      ) : null}
      <SecretUnlockModal
        engineId={unlockEngineId}
        onCancel={() => setUnlockEngineId(null)}
        onUnlocked={() => {
          const targetId = unlockEngineId;
          setUnlockEngineId(null);
          notifyEnginesChanged();
          const pending = pendingGenRef.current;
          if (targetId && pending) {
            startStudioGeneration(pending.prompt, "api", targetId, pending.targetDraftId);
          }
        }}
      />
    </div>
  );

  return (
    <PageFrame
      id="studio"
      title="Studio"
      subtitle="Draft and preview per destination · nothing goes live until you confirm"
      badge={wb.projects.find((p) => p.id === wb.activeProjectId)?.name}
    >
      <PageStates
        {...stateFlags(state, ERROR)}
        emptyTitle="No content layers yet: pick a mode to start writing, generating images, or storyboarding."
        emptyBody="No channels connected yet. Connect channels in Persona to publish."
        emptyActions={<ActionButton id="studio-empty-persona">Connect channels in Persona</ActionButton>}
        skeleton={<SkeletonStudio />}
      >
        {populated}
      </PageStates>
    </PageFrame>
  );
}
