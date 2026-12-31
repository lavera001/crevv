/**
 * home.tsx — Home 页（原型 renderHome() 默认态的原样移植）
 *
 * 负责：线程 chip 条、hero（persona 切换 / 标题 / 四站点路径）、会话流、
 * composer（意图 seg-tabs / 输入框 / 工具条与三个弹出层）与三态。
 * 不负责：样式（home.css.ts）；真实的发送 / 线程写回 / bridge；核心状态条
 * （components/pages.tsx 的旧 HomePage 保留给 AC 测试）。
 * 存在理由：Home 是默认落地页，DOM 结构与类名照搬原型，皮肤的级联才能一致。
 * fix1（B1-F1/F2/F6）：composer 附件行、占位文案按原型渲染结果、Studio 快捷 chip 文案、
 * Destinations 脚注按原型目的地总表计算。
 * 测试契约保留：home-hero / home-path / home-step-<id> / chat-stream /
 * composer-card / home-skeleton / 空态文案 / homePickLibraryBtn / homePathWorkflowBtn。
 * 数据全部来自 bridge-contract.draft.ts 的 mock。
 */

import { normalizeLanguageCode } from "../../lib/language";
import { useCallback, useEffect, useRef, useState, type ChangeEvent, type DragEvent, type KeyboardEvent } from "react";
import { HOME_STEPS } from "../../nav";
import { ThinkingPanelMeta } from "../ThinkingPanel";
import { MOCK_DESTINATIONS, type CanvasBoard } from "../../bridge-contract.draft";
import { createInitialWorkbenchData } from "../state/initial";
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
import type { WorkbenchAction } from "../state/actions";
import type { ChatThreadWithExtra, ProjectWithPersona } from "../state/types";
import { PageStates } from "../ui/PageStates";
import { PublishConfirmModal } from "../ui/PublishConfirmModal";
import { SecretUnlockModal } from "../ui/SecretUnlockModal";
import { DialogTrigger } from "../dialogs/Trigger";
import { PLATFORM_NAME, PlatformMark, UiIcon } from "../icons";
import { navigateTo } from "../navigate";
// CV-54 T1 X01：草稿生成会话只经 draftSession → bridge；本地 state/ref 承载流式帧。
import {
  createDraftSession, type DraftPhase, type DraftSessionController,
} from "../../lib/draftSession";
import {
  buildGenerationContext,
  stripCharCountAnnotations,
  thinkingStatusLabel,
} from "../../lib/generationContext";
import {
  clearActiveGeneration,
  patchActiveGeneration,
  setActiveGeneration,
} from "../../lib/activeGeneration";
import { engineConfigSave, engineSetActive, type EngineListRow } from "../../bridge";
import {
  apiKeyStatusLabel,
  ENGINE_MODE_HINT,
  engineDisplayName,
  engineKindLabel,
  engineModelLabel,
  engineStatusDotKind,
  notifyEnginesChanged,
  selectActiveEngine,
  useAvailableEngines,
  useCliModels,
  useCliTestStates,
} from "../../lib/engines";
import {
  defaultTitleFromText,
  deleteSyncedDraft,
  getSyncedDraft,
  readSyncedDraft,
  setDraftGenerating,
  useDraftDeletion,
  useSyncedDraft,
} from "../../lib/draftSync";
import {
  isMediaForm,
  makeUniqueNodeId,
  normalizeDraftForm,
  resolveArtifactUrl,
  resolveAutoForm,
  setPendingFocusNode,
  unconfiguredMediaMessage,
  type DraftArtifactWire,
  type DraftForm,
} from "../../lib/draftMedia";
import { ActionButton, Block, PageFrame, stateFlags, type ViewState } from "./shared";

const ERROR = "Failed to load conversations: make sure crevv-core is running";

/// 原型 typeLabel()：Studio 模式的展示名。
function typeLabel(kind: string): string {
  const labels: Record<string, string> = { write: "Draft", picture: "Image", video: "Video", audio: "Audio", music: "Music" };
  return labels[kind] ?? kind;
}

function SkeletonHome() {
  return (
    <div data-testid="home-skeleton" className="home-stage">
      <div className="home-thread-bar">
        <div className="thread-chips">
          <Block w={90} h={24} id="skeleton-thread-1" />
          <Block w={90} h={24} id="skeleton-thread-2" />
          <Block w={90} h={24} id="skeleton-thread-3" />
        </div>
      </div>
      <Block w="55%" h={32} id="skeleton-hero" />
      <div className="home-path">
        {HOME_STEPS.map((step) => <Block key={step.id} w="100%" h={64} />)}
      </div>
      <Block w="80%" h={48} />
      <Block w="100%" h={56} id="skeleton-composer" />
    </div>
  );
}

/// 原型 COMPLIANCE_PROFILES (:1880-1885)：本地合规词表检查，零出网。
const COMPLIANCE_PROFILES: Array<{ id: string; label: string; banned: string[] }> = [
  { id: "cn-xhs", label: "RedNote / Xiaohongshu", banned: ["100%", "guaranteed", "best ever", "miracle", "secret link", "free money", "#1", "最", "第一", "绝对"] },
  { id: "cn-wechat", label: "WeChat / Channels", banned: ["instant profit", "click immediately", "guaranteed", "miracle", "第一", "绝对"] },
  { id: "cn-douyin", label: "Douyin / Short Video", banned: ["100%", "top 1", "secret link", "free money", "最", "绝对"] },
  { id: "global", label: "Global (IG / X / YT / LinkedIn)", banned: ["guaranteed return", "free money", "miracle cure"] },
];

function formatTagsText(tags: string[]): string {
  return (tags || []).map((t) => (t.startsWith("#") ? t : `#${t}`)).join(" ");
}

function normalizeTag(raw: string): string {
  const cleaned = raw.trim().replace(/^#+/, "").replace(/\s+/g, "");
  return cleaned ? `#${cleaned}` : "";
}

/// CV-73 H17-3（Hy4-N3）：blob: 预览 URL 在写入 store 前即剥离为空串，
/// 令 serialize→hydrate 往返后 previewUrl === ""（原型 :2651）。
function normalizePreviewUrl(url: string | undefined): string {
  return url && url.startsWith("blob:") ? "" : url ?? "";
}

/// CV-73 H17：CV-52 5MB 上限（MAX_ARCHIVE_BYTES）——单文件超限不加入附件。
const MAX_LOCAL_FILE_BYTES = 5 * 1024 * 1024;

/// H28-2（D-4 选项 A，待裁定）：从消息建关联 project + board + thread，id 调用方生成。
function buildProjectFromMessage(msg: { text: string; draft?: { title?: string } }, seq: number, workspaceId: string, personaId: string): {
  project: ProjectWithPersona;
  board: CanvasBoard;
  thread: ChatThreadWithExtra;
} {
  const id = `prj-msg-${seq}`;
  const title = (msg.draft?.title ?? msg.text.slice(0, 40)).trim() || "Untitled project";
  const boardId = `brd-msg-${seq}`;
  const threadId = `th-msg-${seq}`;
  return {
    project: {
      id,
      workspaceId,
      personaId,
      name: title,
      icon: "workflow",
      updated: "Just now",
      threadId,
      boardId,
      habit: "write",
      brief: msg.text,
    },
    board: {
      id: boardId,
      workspaceId,
      name: `${title} Board`,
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
    thread: {
      id: threadId,
      workspaceId,
      title,
      updated: "Just now",
      messages: [{ id: `m-msg-${seq}`, role: "ai", text: msg.text }],
    },
  };
}

function suggestHashtagsForContext(text = "", mode = "write", per?: { tagline?: string }, language = "EN"): string[] {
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

type Popover = "plus" | "atref" | "engine" | null;

export function HomeView({ state = "populated" }: { state?: ViewState }) {
  // CV-50：有 Provider 时读写共享 store；无 Provider（纯视觉单测）降级 MOCK，外观零漂移。
  const store = useWorkbenchDataOptional();
  const dispatch = useWorkbenchDispatchOptional();
  const socialCtx = useSocialStatusOptional();
  const bluesky = useBlueskyState();
  const xState = useXState();
  // CV-50：有 Provider 读 store；无 Provider（纯视觉单测）降级为 MOCK 本身，
  // 保留原型默认态全部字段（workflows / homeLocalFiles / homeLinkedTools / engine 等），外观零漂移。
  // 两个 optional hook 在无 Provider 时返回 null；所有写回经 dispatch?.() 安全空转。
  const { engines } = useAvailableEngines();
  const cliTestStates = useCliTestStates();
  const emptyFallback = createInitialWorkbenchData();
  const wb = (store ?? emptyFallback) as unknown as typeof emptyFallback;
  const act = (a: WorkbenchAction) => dispatch?.(a);
  /// CV-50：导航同时写回共享 activeNav（navigateTo 在无外壳单测中静默忽略）。
  const go = (nav: Parameters<typeof navigateTo>[0]) => { act({ type: "nav/set", nav }); navigateTo(nav); };
  const per = wb.personas.find((p) => p.id === wb.activePersonaId) ?? wb.personas[0] ?? undefined;
  const eng = selectActiveEngine(engines, wb.homeEngineId);
  const savedCliEngines = engines.filter((e) => e.kind === "cli");
  const apiEngines = engines.filter((e) => e.kind === "api");
  const engDotKind = engineStatusDotKind(eng, cliTestStates);
  const [popover, setPopover] = useState<Popover>(null);
  const [homeModelSearch, setHomeModelSearch] = useState("");
  const engCliId =
    eng?.kind === "cli"
      ? eng.cli_id || (eng.engine_id.startsWith("cli-") ? eng.engine_id.slice(4) : eng.engine_id)
      : null;
  const homeCliModels = useCliModels({
    cliId: engCliId,
    enabled: popover === "engine" && Boolean(engCliId) && eng?.supported !== false,
  });
  const homeAvailableModels = (() => {
    const live = homeCliModels.source === "cli" ? homeCliModels.models : [];
    const fallback = eng?.builtin_models ?? [];
    const base = live.length ? live : fallback;
    const current = eng?.model?.trim() ?? "";
    return Array.from(new Set([...base, ...(current ? [current] : [])]));
  })();
  const homeModelQuery = homeModelSearch.trim().toLowerCase();
  const homeFilteredModels = homeModelQuery
    ? homeAvailableModels.filter((m) => m.toLowerCase().includes(homeModelQuery))
    : homeAvailableModels;

  const projectThreadIds = new Set(wb.projects.map((p) => p.threadId).filter(Boolean));
  const visibleThreads = (wb.chatThreads ?? []).filter(
    (t) => (!t.workspaceId || t.workspaceId === wb.activeWorkspaceId) && !projectThreadIds.has(t.id),
  );
  const activeThreadId = store ? (wb.activeThreadId ?? "") : (visibleThreads[0]?.id ?? "");
  // MOCK 容器不含 homeComposerIntent；无 Provider 时回退原型默认 quick，外观零漂移。
  const intent = wb.homeComposerIntent ?? "quick";
  const [renameOpen, setRenameOpen] = useState(false);
  // H04：受控改名输入（原型 :8114）；旧值随线程切换重置，杜绝跨线程串写（INV-73-02）。
  const [renameText, setRenameText] = useState("");
  const [homePlanArmed, setHomePlanArmed] = useState(false);
  const [qpArmedId, setQpArmedId] = useState<string | null>(null);
  const [qpPublishModal, setQpPublishModal] = useState<{
    msgId: string;
    draftId: string;
    title: string;
    body: string;
    platforms: string[];
    hashtags: string[];
    artifacts?: DraftArtifactWire[];
  } | null>(null);
  const qpTagInputsRef = useRef<Record<string, HTMLInputElement | null>>({});
  const planSeqRef = useRef(0);
  const qpPublishSeqRef = useRef(0);
  // CV-54 T1（AC-1/13/15/16）：Home 生成会话态；流式帧只写本地 ref/state，不进 reducer。
  const [genPhase, setGenPhase] = useState<DraftPhase>("idle");
  const [genStream, setGenStream] = useState("");
  const [genThinking, setGenThinking] = useState("");
  const [genFinal, setGenFinal] = useState<string | null>(null);
  const [genError, setGenError] = useState<string | null>(null);
  const [genDraftId, setGenDraftId] = useState<string | null>(null);
  const [genElapsedSec, setGenElapsedSec] = useState(0);
  const [genStalled, setGenStalled] = useState(false);
  const [genProgressHint, setGenProgressHint] = useState<string | null>(null);
  const [genEngineLabel, setGenEngineLabel] = useState("");
  const [noEngineNotice, setNoEngineNotice] = useState(false);
  const [unlockTarget, setUnlockTarget] = useState<{ id: string; kind: "engine" | "media" } | null>(null);
  const genStreamRef = useRef("");
  const genThinkingRef = useRef("");
  const genSessionRef = useRef<DraftSessionController | null>(null);
  const genInputRef = useRef("");
  const genMessageIdRef = useRef<string | null>(null);
  const genFormRef = useRef<DraftForm>("text");
  const syncedGenDraft = useSyncedDraft(genDraftId ?? undefined);
  const handleDraftDeleted = useCallback((deletedId: string) => {
    setGenDraftId((prev) => (prev === deletedId ? null : prev));
    if (dispatch) dispatch({ type: "draft/clearDeleted", draftId: deletedId });
  }, [dispatch]);
  useDraftDeletion(handleDraftDeleted);

  // CV-73：reply 序号 ref（INV-73-11 唯一 id 来源）。
  const replySeqRef = useRef(0);

  // H16-1 / H21-2（INV-73-08）：三弹窗互斥由单一 popover 状态保证；Escape 与点击外部均关闭。
  useEffect(() => {
    if (!popover) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") setPopover(null);
    };
    const onOutside = (event: Event) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest?.(".pop-anchor")) return;
      setPopover(null);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onOutside, true);
    document.addEventListener("mousedown", onOutside, true);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onOutside, true);
      document.removeEventListener("mousedown", onOutside, true);
    };
  }, [popover]);

  useEffect(() => {
    if (!homePlanArmed && qpArmedId === null) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (homePlanArmed) {
        const insideHomeBtn = target?.closest?.('[data-testid="homePublishBtn"]');
        const insideSummary = target?.closest?.('[data-testid="homePlanSummary"]');
        if (!insideHomeBtn && !insideSummary) setHomePlanArmed(false);
      }
      if (qpArmedId !== null) {
        const insideQpBtn = target?.closest?.(`[data-testid="qp-publish-${qpArmedId}"]`);
        if (!insideQpBtn) setQpArmedId(null);
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [homePlanArmed, qpArmedId]);

  // An empty activeThreadId means Home's dialog is freshly cleared (e.g. after launching a new project).
  const thread: ChatThreadWithExtra | undefined = activeThreadId
    ? (wb.chatThreads ?? []).find((t) => t.id === activeThreadId) ?? visibleThreads.find((t) => t.id === activeThreadId)
    : undefined;
  const lastBoundMsgDraftId = [...(thread?.messages ?? [])].reverse().find((m) => m.draftId)?.draftId ?? null;
  useEffect(() => {
    if (!genDraftId && lastBoundMsgDraftId) {
      setGenDraftId(lastBoundMsgDraftId);
    }
  }, [genDraftId, lastBoundMsgDraftId]);
  useEffect(() => {
    if (eng) setNoEngineNotice(false);
  }, [eng]);

  // H04-4 / H05-3（INV-73-02）：切线程/删线程时关闭改名行，避免把旧线程草稿写到新线程。
  useEffect(() => {
    setRenameOpen(false);
    setRenameText("");
  }, [activeThreadId]);

  /// H14/H15：Enter 与 Send 共用。intent=project 时按原型创建项目空间。
  /// CV-54 T1：CV-71 合入后共享热点已串行；此处仅追加 X01 生成接线（sendMessage 与
  /// homeSendBtn 分区），不改发布按钮与 quick-post 卡分区。用户消息仍走 chat/send（零回归），
  /// 随后已配置引擎时走 draftGenerate → 乐观占位 → 流式本地回显 → 终态一次写回。
  function sendMessage() {
    if (!dispatch) return;
    const text = (wb.homeComposerDraft ?? "").trim();
    if (!text) return;
    const ts = Date.now();
    const msg = { id: `m-${ts}`, role: "user" as const, text };
    const createProjectAndOpen = () => {
      const prjId = `prj-${ts}`;
      const newThreadId = `th-${ts}`;
      const newBoardId = `brd-${ts}`;
      const name = text.slice(0, 40);
      const newProject: ProjectWithPersona = {
        id: prjId,
        name,
        threadId: newThreadId,
        workspaceId: wb.activeWorkspaceId,
        personaId: wb.activePersonaId,
        brief: text,
        icon: "folder",
        updated: "Just now",
        boardId: newBoardId,
        habit: "write",
      };
      const newThread: ChatThreadWithExtra = {
        id: newThreadId,
        workspaceId: wb.activeWorkspaceId,
        title: name,
        updated: "Just now",
        messages: [msg],
      };
      const newBoard: CanvasBoard = {
        id: newBoardId,
        workspaceId: wb.activeWorkspaceId,
        name: `${name} Board`,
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
      act({
        type: "chat/send",
        message: msg,
        intent: "project",
        project: newProject,
        projectThread: newThread,
        board: newBoard,
      });
      act({ type: "ui/toast", text: `Created project "${name}"` });
      go("project");
      return { prjId, newThreadId };
    };
    const { prjId, newThreadId } = createProjectAndOpen();
    if (intent === "project") {
      // Reset any local draft streaming feedback so Home stays clean.
      setGenStream("");
      setGenFinal(null);
      setGenError(null);
      setGenPhase("idle");
    }
    // Infer target form from input text locally (never requires a manual selector).
    const resolvedForm: DraftForm = resolveAutoForm(text, []);
    // Media generation uses the media provider config; text uses writing engines.
    if (isMediaForm(resolvedForm)) {
      const mediaConfigs = wb.settings.mediaConfigs ?? {};
      const mediaMatch = Object.values(mediaConfigs).find(
        (c) => c.form === resolvedForm && c.configured && Boolean(c.key_mask),
      );
      if (!mediaMatch) {
        const hint = unconfiguredMediaMessage(resolvedForm);
        setGenError(hint);
        setGenFinal(null);
        setGenStream("");
        act({ type: "chat/updateMessage", messageId: msg.id, patch: { form: resolvedForm, genStatus: "failed", genError: hint } });
        act({ type: "ui/toast", text: hint });
        return;
      }
      setNoEngineNotice(false);
      genMessageIdRef.current = msg.id;
      act({ type: "chat/updateMessage", messageId: msg.id, patch: { form: resolvedForm, genStatus: "running" } });
      startHomeGeneration(text, "api", mediaMatch.provider_id, msg.id, resolvedForm, { projectId: prjId, threadId: newThreadId });
      return;
    }
    // Only invoke draft.generate when a real engine from engine.list is configured.
    if (!eng || !eng.engine_id) {
      const hint = engines.length
        ? "Select a Local CLI or API engine before generating."
        : "No writing engine configured yet. Add a local CLI or BYOK API engine in Settings.";
      setNoEngineNotice(true);
      setGenError(null);
      setGenFinal(null);
      setGenStream("");
      act({ type: "chat/updateMessage", messageId: msg.id, patch: { genStatus: "failed", genError: hint } });
      return;
    }
    setNoEngineNotice(false);
    genMessageIdRef.current = msg.id;
    act({ type: "chat/updateMessage", messageId: msg.id, patch: { genStatus: "running" } });
    startHomeGeneration(text, eng.kind, eng.engine_id, msg.id, "text", { projectId: prjId, threadId: newThreadId });
  }

  function startHomeGeneration(
    text: string,
    engine: "cli" | "api",
    engineId: string,
    msgId?: string | null,
    form: DraftForm = "text",
    target?: { projectId?: string; threadId?: string },
  ) {
    genInputRef.current = text;
    genFormRef.current = form;
    genStreamRef.current = "";
    genThinkingRef.current = "";
    const targetRow = engines.find((e) => e.engine_id === engineId);
    const label = targetRow
      ? `${engineDisplayName(targetRow)}${targetRow.kind === "cli" ? ` (${engineModelLabel(targetRow, homeCliModels.models)})` : targetRow.model ? ` (${targetRow.model})` : ""}`
      : engineId;
    setGenEngineLabel(label);
    setGenElapsedSec(0);
    setGenStalled(false);
    setGenProgressHint(null);
    setGenStream("");
    setGenThinking("");
    setGenFinal(null);
    setGenError(null);
    const activePrjId = target?.projectId;
    const contextBlock =
      form === "text"
        ? buildGenerationContext({
            persona: per,
            memoryEntries: wb.settings.memoryEntries,
            projectId: activePrjId,
            projectBrief: text,
            messages: thread?.messages,
          })
        : undefined;
    const session = createDraftSession({
      engine,
      engineId,
      oneLiner: text,
      persona: contextBlock,
      form,
      pollIntervalMs: 120,
      onPhase: (p, snap) => {
        setGenPhase(p);
        if (snap.progressHint) setGenProgressHint(snap.progressHint);
        if (activePrjId) {
          patchActiveGeneration(activePrjId, {
            phase: p,
            ...(snap.progressHint ? { progressHint: snap.progressHint } : {}),
          });
        }
        if (snap.draftId) {
          setDraftGenerating(snap.draftId, p === "queued" || p === "waiting" || p === "streaming");
        }
      },
      onFrame: (frame, snap) => {
        if (snap.progressHint) setGenProgressHint(snap.progressHint);
        if (frame.kind === "thinking" && typeof frame.text === "string" && frame.text.length) {
          setGenStalled(false);
          genThinkingRef.current += frame.text;
          setGenThinking(genThinkingRef.current);
          if (activePrjId) {
            patchActiveGeneration(activePrjId, {
              stalled: false,
              thinkingText: genThinkingRef.current,
              ...(snap.progressHint ? { progressHint: snap.progressHint } : {}),
            });
          }
        }
        if (frame.kind === "token" && typeof frame.text === "string" && frame.text.length) {
          setGenStalled(false);
          genStreamRef.current += frame.text;
          setGenStream(genStreamRef.current); // 只写本地，绝不 dispatch reducer
          if (activePrjId) {
            patchActiveGeneration(activePrjId, {
              stalled: false,
              streamText: genStreamRef.current,
              ...(snap.progressHint ? { progressHint: snap.progressHint } : {}),
            });
          }
        }
      },
      onStall: () => {
        setGenStalled(true);
        if (activePrjId) patchActiveGeneration(activePrjId, { stalled: true });
      },
      onSecretLocked: (lockedId, info) => {
        setUnlockTarget({
          id: lockedId || engineId,
          kind: info?.isMedia || isMediaForm(form) ? "media" : "engine",
        });
      },
      onTerminal: (snap) => {
        if (activePrjId) clearActiveGeneration(activePrjId);
        if (snap.draftId) setDraftGenerating(snap.draftId, false);
        if (snap.phase === "succeeded") {
          const rawFinal = snap.text || genStreamRef.current;
          const finalText = form === "text" ? stripCharCountAnnotations(rawFinal) : rawFinal;
          setGenFinal(finalText);
          genStreamRef.current = "";
          genThinkingRef.current = "";
          setGenStream("");
          setGenThinking("");
          if (snap.draftId) {
            setGenDraftId(snap.draftId);
            if (msgId) {
              act({ type: "chat/attachDraftId", messageId: msgId, draftId: snap.draftId });
              act({
                type: "chat/updateMessage",
                messageId: msgId,
                patch: {
                  form: snap.form ?? form,
                  genStatus: "succeeded",
                  genError: undefined,
                  ...(snap.artifacts && snap.artifacts.length > 0 ? { artifacts: snap.artifacts } : {}),
                },
              });
            }
            if (target?.projectId) {
              act({
                type: "studio/bindDraft",
                projectId: target.projectId,
                draftId: snap.draftId,
                ...(finalText ? { title: defaultTitleFromText(finalText), body: finalText } : {}),
              });
            }
            if (target?.threadId && finalText) {
              act({
                type: "chat/send",
                message: {
                  id: `m-ai-${Date.now()}`,
                  role: "ai",
                  text: finalText,
                  draftId: snap.draftId,
                  ...(snap.artifacts && snap.artifacts.length > 0 ? { artifacts: snap.artifacts } : {}),
                },
                intent: "quick",
                threadId: target.threadId,
              });
            }
            void readSyncedDraft(snap.draftId).catch(() => {});
          }
        } else if (snap.phase === "cancelled") {
          if (msgId) act({ type: "chat/updateMessage", messageId: msgId, patch: { genStatus: "cancelled", genError: undefined } });
          setGenError(`Stopped; kept ${snap.keptChars} characters`);
        } else if (snap.phase === "failed") {
          const message = snap.error ?? "Generation failed. Retry or check engine settings.";
          if (msgId) act({ type: "chat/updateMessage", messageId: msgId, patch: { genStatus: "failed", genError: message } });
          if (target?.projectId) {
            act({ type: "ui/toast", text: `Could not generate: ${message}` });
          }
          setGenError(message);
        }
      },
    });
    genSessionRef.current = session;
    if (activePrjId) {
      setActiveGeneration(activePrjId, {
        projectId: activePrjId,
        threadId: target?.threadId,
        msgId: msgId ?? null,
        phase: "queued",
        engineLabel: label,
        streamText: "",
        thinkingText: "",
        progressHint: null,
        error: null,
        stalled: false,
        startedAt: Date.now(),
        cancel: () => {
          void session.cancel();
        },
      });
    }
    void session.start();
  }

  function openDraftInStudio(draftId: string) {
    const text = syncedGenDraft.record?.text ?? genFinal ?? "";
    act({
      type: "studio/bindDraft",
      draftId,
      ...(text ? { title: defaultTitleFromText(text), body: text } : {}),
    });
    act({ type: "studio/setMode", mode: "write" });
    go("studio");
  }

  async function selectCliEngine(target: EngineListRow) {
    setPopover(null);
    try {
      await engineSetActive({ engine_id: target.engine_id });
      act({ type: "home/setEngine", engineId: target.engine_id });
      notifyEnginesChanged();
    } catch (err) {
      act({ type: "ui/toast", text: err instanceof Error ? err.message : "Failed to switch Local CLI" });
    }
  }

  function cancelGeneration() {
    void genSessionRef.current?.cancel();
  }

  async function updateCliModel(target: EngineListRow, nextModel: string) {
    setPopover(null);
    const cliId = target.cli_id || (target.engine_id.startsWith("cli-") ? target.engine_id.slice(4) : undefined);
    try {
      await engineConfigSave({
        kind: "cli",
        engine_id: target.engine_id,
        ...(cliId ? { cli_id: cliId } : {}),
        model: nextModel,
      });
      notifyEnginesChanged();
    } catch (err) {
      act({ type: "ui/toast", text: err instanceof Error ? err.message : "Failed to update model" });
    }
  }

  function retryMessageGeneration(msgText: string, msgId: string) {
    if (!eng || !eng.engine_id) {
      setNoEngineNotice(true);
      return;
    }
    act({ type: "chat/updateMessage", messageId: msgId, patch: { genError: undefined, genStatus: "running" } });
    genMessageIdRef.current = msgId;
    startHomeGeneration(msgText, eng.kind, eng.engine_id, msgId, "text");
  }

  function openExecutionSettings() {
    setPopover(null);
    act({ type: "settings/setSection", section: "models", providerTab: eng?.kind === "api" ? "api-providers" : "local-cli" });
    go("settings");
  }

  function retryGeneration() {
    const text = genInputRef.current;
    if (!text) return;
    setGenError(null);
    setGenFinal(null);
    genStreamRef.current = "";
    setGenStream("");
    void genSessionRef.current?.retry();
  }
  const genInFlight = genPhase === "queued" || genPhase === "waiting" || genPhase === "streaming";
  useEffect(() => {
    if (!genInFlight) return;
    const id = setInterval(() => {
      setGenElapsedSec((sec) => sec + 1);
    }, 1000);
    return () => clearInterval(id);
  }, [genInFlight]);
  const studio = wb.studio;
  const personaAccounts = per?.accounts ?? {};
  const connectedPlats = MOCK_DESTINATIONS.filter((d) => isPlatformLiveConnected(d.id, bluesky, xState, socialCtx?.accounts)).map((d) => d.id);
  const homeTargets = studio.selectedPlatforms.filter((id) => isPlatformLiveConnected(id, bluesky, xState, socialCtx?.accounts));
  const homeSoonCount = MOCK_DESTINATIONS.filter((d) => !isPlatformLiveConnectable(d.id)).length;
  const homeAdapters = connectedPlats.length;
  const savedCliCount = engines.filter((e) => e.kind === "cli").length;
  const savedApiCount = engines.filter((e) => e.kind === "api").length;
  const anyLiveConnected = connectedPlats.length > 0;
  const homeLayerCount = Object.values(studio.bundleLayers).filter(Boolean).length;
  const gated = wb.workflows.filter((w) => w.steps.some((s) => s.kind === "approval" && s.enabled)).length;
  const mcpServers = wb.settings.mcpServers;
  const activePlugins = wb.plugins.filter((p) => p.enabled);

  const populated = (
    <div className="home-stage">
      <div className="home-thread-bar">
        <div className="thread-chips">
          {visibleThreads.map((th) => {
            const linkedPrj = wb.projects.find((p) => p.threadId === th.id);
            return (
              <button
                type="button"
                key={th.id}
                className={`thread-chip${thread?.id === th.id ? " active" : ""}`}
                data-testid={thread?.id === th.id ? "home-thread-active" : `home-thread-${th.id}`}
                onClick={() => act({ type: "home/selectThread", threadId: th.id })}
              >
                <span>{th.title}</span>
                {linkedPrj ? <span className="badge-pill badge-sky thread-chip-badge">Project</span> : null}
              </button>
            );
          })}
          <button
            type="button"
            className="pill-btn pill-light pill-sm"
            data-testid="homeNewThreadBtn"
            onClick={() => {
              if (!dispatch) return;
              const id = `th-${Date.now()}`;
              act({
                type: "chat/threadCreate",
                thread: {
                  id,
                  workspaceId: wb.activeWorkspaceId,
                  title: `New Draft ${wb.chatThreads.length + 1}`,
                  updated: "Just now",
                  messages: [{ id: `m-${Date.now()}`, role: "ai", text: "New conversation started." }],
                },
              });
            }}
          >
            <UiIcon name="plus" size={12} /> New Thread
          </button>
        </div>
        {renameOpen && thread ? (
          <div className="od-cluster home-thread-actions" data-testid="homeRenameRow">
            <input
              className="input"
              data-testid="homeRenameThreadInput"
              value={renameText}
              onChange={(e) => setRenameText(e.target.value)}
              aria-label="Rename thread"
            />
            <button
              type="button"
              className="pill-btn pill-dark pill-sm"
              data-testid="homeSaveThreadNameBtn"
              onClick={() => {
                // H04-1/2/3：trim + 截断 42（原型 :8114），空/纯空白保留原标题；
                // reducer 亦做同守卫，此处的受控值为唯一真相源（INV-73-02）。
                const title = renameText.trim().slice(0, 42);
                if (title) act({ type: "chat/threadRename", threadId: thread.id, title });
                setRenameOpen(false);
                setRenameText("");
              }}
            >
              Save
            </button>
          </div>
        ) : null}
        <div className="od-cluster home-thread-actions">
          <button
            type="button"
            className="pill-btn pill-light pill-sm"
            data-testid="homeRenameThreadBtn"
            onClick={() => {
              setRenameText(thread?.title ?? "");
              setRenameOpen(true);
            }}
          >
            <UiIcon name="edit" size={12} /> Rename
          </button>
          {visibleThreads.length > 1 ? (
            <button
              type="button"
              className="pill-btn pill-outline pill-sm"
              data-testid="homeDeleteThreadBtn"
              onClick={() => {
                if (!thread || !dispatch) return;
                // H05-1/3：一步直接删（D-7 选项 A，待裁定），无二次确认；删时立即关改名行。
                const fallback = visibleThreads.find((t) => t.id !== thread.id);
                setRenameOpen(false);
                setRenameText("");
                if (fallback) act({ type: "chat/threadDelete", threadId: thread.id, fallbackId: fallback.id });
              }}
            >
              <UiIcon name="trash" size={12} /> Delete
            </button>
          ) : null}
        </div>
      </div>

      <div className="home-hero" data-testid="home-hero">
        <div className="od-cluster home-persona-row">
          {wb.personas.map((p) => (
            <button
              type="button"
              key={p.id}
              className={`pill-btn pill-sm home-persona-pill ${p.id === wb.activePersonaId ? "pill-dark" : "pill-light"}`}
              data-testid={`home-persona-${p.id}`}
              onClick={() => act({ type: "persona/setActive", personaId: p.id })}
            >
              <span className="persona-chip-dot">{p.initial ?? p.name.slice(0, 1)}</span>
              <span>{p.name}</span>
            </button>
          ))}
        </div>
        <h2 className="home-hero-title">Your Publishing Workbench</h2>
        <p className="home-hero-sub">Connect your own CLIs and your own API keys. Keys stay on this device. Create, send to your channels, then turn the steps into a workflow you own.</p>
        <div
          className="od-cluster"
          data-testid="homeFirstHint"
          style={{
            justifyContent: "center",
            gap: "6px",
            marginTop: "6px",
            fontSize: "12px",
            color: "var(--ink-muted)",
          }}
        >
          <span>Start here: pick a Persona in the sidebar under crevv, type a topic below, then move Project → Studio → Calendar → Workflows.</span>
          <button
            type="button"
            className="home-path-linkbtn"
            data-testid="homeHintPersonaBtn"
            onClick={() => go("persona")}
          >
            Persona ›
          </button>
          <button
            type="button"
            className="home-path-linkbtn"
            data-testid="homeHintSettingsBtn"
            onClick={() => {
              act({ type: "settings/setSection", section: "models", providerTab: "local-cli" });
              go("settings");
            }}
          >
            Engines ›
          </button>
        </div>
        {!wb.homeOnboardingDismissed ? (
        <div className="home-onboarding-guide" data-testid="home-onboarding-guide">
        <div style={{ display: "flex", justifyContent: "flex-end", marginTop: "10px", maxWidth: "950px", marginInline: "auto" }}>
          <button
            type="button"
            className="home-path-linkbtn"
            data-testid="homeDismissOnboardingBtn"
            onClick={() => act({ type: "home/dismissOnboarding" })}
          >
            Dismiss guide
          </button>
        </div>
        <div className="home-path" data-testid="home-path">
          <button
            type="button"
            className="home-path-node"
            data-testid="home-step-tools"
            data-home-step="connect"
            onClick={() => {
              // H07-1：Step1 同步 settings.section/models + providerTab/local-cli 并走 go("settings")。
              act({ type: "settings/setSection", section: "models", providerTab: "local-cli" });
              go("settings");
            }}
          >
            <span className="home-path-head">
              <span className="home-path-num">1</span>
              <span className="home-path-label">{HOME_STEPS[0].label}</span>
            </span>
            <strong className="home-path-value od-truncate">{engineDisplayName(eng, "No engine")}</strong>
            <span className="home-path-sub">
              {savedCliCount} CLI{savedCliCount === 1 ? "" : "s"} · {savedApiCount} API · {homeAdapters} account{homeAdapters === 1 ? "" : "s"}
            </span>
          </button>
          <span className="home-path-link" aria-hidden="true"></span>
          <button
            type="button"
            className="home-path-node"
            data-testid="home-step-draft"
            data-home-step="create"
            onClick={() => {
              act({ type: "studio/setRightTab", tab: "distribute" });
              go("studio");
            }}
          >
            <span className="home-path-head">
              <span className="home-path-num">2</span>
              <span className="home-path-label">{typeLabel("write")}</span>
            </span>
            <strong className="home-path-value od-truncate" title={studio.title || "Untitled draft"}>{studio.title || "Untitled draft"}</strong>
            <span className="home-path-sub">
              {typeLabel(studio.mode)} · {homeLayerCount} layer{homeLayerCount === 1 ? "" : "s"}
            </span>
          </button>
          <span className="home-path-link" aria-hidden="true"></span>
          <div className="home-path-node home-path-final" data-home-step="distribute">
            <button
              type="button"
              className="home-path-node home-path-final"
              data-testid="home-step-destinations"
              style={{ display: "grid", gap: "4px", textAlign: "inherit", background: "transparent", border: 0, padding: 0, cursor: "pointer", width: "100%", color: "inherit", minHeight: 0, borderRadius: 0 }}
              onClick={() => {
                // H07-3：Step3 逐字 toast（原型 :8042-8050）。
                act({ type: "studio/setRightTab", tab: "distribute" });
                go("studio");
                act({ type: "ui/toast", text: "Pick your destinations, then Confirm & Publish" });
              }}
            >
              <span className="home-path-head">
                <span className="home-path-num">3</span>
                <span className="home-path-label">Destinations</span>
              </span>
              <span className="home-path-chips">
                {homeTargets.length ? homeTargets.slice(0, 6).map((id) => <PlatformMark key={id} id={id} size={14} />) : <UiIcon name="plus" size={14} />}
              </span>
              <span className="home-path-sub">
                {homeTargets.length} chosen · {connectedPlats.length} connected
                <br />
                <span className="home-path-subtle">{homeSoonCount} more coming soon</span>
              </span>
            </button>
            {!anyLiveConnected ? (
              <span className="home-path-foot">
                <button
                  type="button"
                  className="home-path-linkbtn"
                  data-testid="homeStepConnectBlueskyBtn"
                  onClick={() => go("persona")}
                >
                  Connect Bluesky or X in Persona ›
                </button>
              </span>
            ) : null}
          </div>
          <span className="home-path-link" aria-hidden="true"></span>
          <div className="home-path-node home-path-final" data-testid="home-step-finalise">
            <span className="home-path-head">
              <span className="home-path-num">4</span>
              <span className="home-path-label">Finalise</span>
              <span className="badge-pill badge-active home-final-badge">Manual approval</span>
            </span>
            <button
              type="button"
              className="pill-btn pill-dark pill-sm home-publish-btn"
              disabled={!homeTargets.length}
              data-testid="homePublishBtn"
              data-armed={homePlanArmed ? "true" : "false"}
              aria-pressed={homePlanArmed}
              onClick={() => {
                if (!homeTargets.length) return;
                setHomePlanArmed(true);
              }}
            >
              <UiIcon name="bolt" size={12} /> {homePlanArmed ? "Confirm below ↓" : "Save Draft Plan"}
            </button>
            {!homeTargets.length ? (
              <span className="home-path-sub" data-testid="homePublishDisabledHint">
                Connect and select Bluesky or X first
              </span>
            ) : null}
            <span className="home-path-foot">
              <button
                type="button"
                className="home-path-linkbtn"
                data-testid="homeOpenStudioPublishBtn"
                onClick={() => {
                  act({ type: "studio/setRightTab", tab: "distribute" });
                  go("studio");
                }}
              >
                Open in Studio to publish ›
              </button>
              <DialogTrigger id="promoteWorkflowDialog" testid="homePathWorkflowBtn" className="home-path-linkbtn">
                <UiIcon name="workflow" size={11} /> Save as Workflow
              </DialogTrigger>
              <span className="home-path-sub home-path-foot-sub">
                {gated === wb.workflows.length ? `${wb.workflows.length} workflow${wb.workflows.length === 1 ? "" : "s"}` : `${wb.workflows.length - gated} of ${wb.workflows.length} without a gate`}
              </span>
            </span>
          </div>
        </div>
        </div>
        ) : null}
        {homePlanArmed ? (
          <div className="home-plan-summary" data-testid="homePlanSummary">
            <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
              <div>
                <strong style={{ fontSize: "12.5px" }}>
                  Distribution plan · {(studio.title || "Untitled post").slice(0, 30)}
                </strong>
                <div style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>
                  {homeTargets.length} item{homeTargets.length === 1 ? "" : "s"} · 1 per destination · today
                </div>
              </div>
              <span className="badge-pill badge-active">Manual approval</span>
            </div>
            <div className="od-cluster">
              {homeTargets.map((id) => (
                <span key={id} className="badge-pill badge-active">
                  {PLATFORM_NAME[id] ?? id}
                </span>
              ))}
            </div>
            <div className="od-cluster">
              <button
                type="button"
                className="pill-btn pill-dark pill-sm"
                data-testid="homePlanConfirmBtn"
                onClick={() => {
                  planSeqRef.current += 1;
                  const planId = `plan-${Date.now()}-${planSeqRef.current}`;
                  act({
                    type: "campaign/create",
                    campaign: {
                      id: planId,
                      name: studio.title || "Untitled post",
                      kind: "distribution",
                      startDate: new Date().toISOString().slice(0, 10),
                      days: 1,
                      perDay: 1,
                      platforms: homeTargets,
                      personaId: per?.id ?? "",
                      autoApprove: Boolean((studio as { autoApprove?: boolean }).autoApprove),
                      status: "draft",
                      assetIds: [],
                    },
                  });
                  setHomePlanArmed(false);
                  act({
                    type: "ui/toast",
                    text: "Saved distribution plan as draft — not yet published. Open in Studio to publish live.",
                  });
                }}
              >
                Save as Draft Plan
              </button>
              <button
                type="button"
                className="pill-btn pill-light pill-sm"
                data-testid="homePlanDraftBtn"
                onClick={() => setHomePlanArmed(false)}
              >
                Keep as drafts
              </button>
              <button
                type="button"
                className="pill-btn pill-outline pill-sm"
                data-testid="homePlanCancelBtn"
                onClick={() => setHomePlanArmed(false)}
              >
                Cancel
              </button>
            </div>
            <span style={{ fontSize: 11, color: "var(--ink-subtle)" }}>
              Nothing has been sent yet. This saves a local draft plan — open in Studio to publish live.
            </span>
          </div>
        ) : null}
        <div className="od-cluster home-studio-quick">
          <span className="home-studio-quick-label">Or start in Studio:</span>
          {(["write", "picture", "video", "music"] as const).map((mode) => (
            <button
              type="button"
              key={mode}
              className="pill-btn pill-light pill-sm home-quick-pill"
              data-testid={`homeQuickStudio-${mode}`}
              onClick={() => {
                act({ type: "studio/setMode", mode: mode as "write" | "picture" | "video" | "audio" | "music", rightTab: "previews" });
                go("studio");
              }}
            >
              <UiIcon name={mode === "write" ? "edit" : mode === "picture" ? "image" : mode === "video" ? "film" : "music"} size={12} />
              {/* 原型这里手写 Draft / Images / Video / Audio，不走 typeLabel()。 */}
              {mode === "write" ? "Draft" : mode === "picture" ? "Images" : mode === "video" ? "Video" : "Audio"}
            </button>
          ))}
        </div>
      </div>

      <div className="chat-stream" data-testid="chat-stream">
        {(thread?.messages ?? []).map((msg, index) => {
          const qp = (msg as { quickPost?: { title: string; body: string; hashtags: string[]; mediaId: string; platforms: string[]; published: boolean } }).quickPost;
          const patchQp = (patch: Partial<NonNullable<typeof qp>>) => {
            if (!qp) return;
            act({ type: "quickpost/update", messageId: msg.id, patch: { quickPost: { ...qp, ...patch } } });
          };
          return (
            <div key={msg.id} className={`chat-msg ${msg.role}`}>
              <div className="chat-bubble od-stack" data-testid={`chat-bubble-${index + 1}`}>
                <div>{msg.text}</div>
                {msg.genError ? (
                  <div className="chat-msg-error" data-testid={`chat-msg-error-${msg.id}`}>
                    <span>{msg.genError}</span>
                    {msg.role === "user" ? (
                      <button
                        type="button"
                        className="pill-btn pill-light pill-sm"
                        data-testid={`chat-msg-retry-${msg.id}`}
                        onClick={() => retryMessageGeneration(msg.text, msg.id)}
                      >
                        Retry
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="pill-btn pill-light pill-sm"
                      data-testid={`chat-msg-settings-${msg.id}`}
                      onClick={openExecutionSettings}
                    >
                      Open execution settings
                    </button>
                  </div>
                ) : null}
                {qp ? (() => {
                  const qpLang = wb.settings?.general?.language ?? "EN";
                  const addTagFromInput = () => {
                    const input = qpTagInputsRef.current[msg.id];
                    const norm = normalizeTag(input?.value ?? "");
                    if (norm && !qp.hashtags.includes(norm)) {
                      patchQp({ hashtags: [...qp.hashtags, norm] });
                    }
                    if (input) input.value = "";
                  };
                  const togglePlatform = (pid: string) => {
                    const next = qp.platforms.includes(pid)
                      ? qp.platforms.filter((p) => p !== pid)
                      : [...qp.platforms, pid];
                    patchQp({ platforms: next });
                  };
                  const platChoices = Array.from(new Set([...connectedPlats, ...qp.platforms])).slice(0, 5);
                  const picAssets = wb.library.filter((a) => a.type === "picture");
                  const xLen = `${qp.body}\n${formatTagsText(qp.hashtags)}`.trim().length;
                  const complianceId = (per as { complianceDefault?: string } | undefined)?.complianceDefault || "global";
                  const profile = COMPLIANCE_PROFILES.find((c) => c.id === complianceId) ?? COMPLIANCE_PROFILES[COMPLIANCE_PROFILES.length - 1];
                  const hay = `${qp.title} ${qp.body}`.toLowerCase();
                  const claimFlags = profile.banned.filter((w) => hay.includes(w.toLowerCase()));
                  const isQpArmed = qpArmedId === msg.id;
                  return (
                  <div className="quickpost-card od-stack" data-testid={`quickpost-card-${msg.id}`}>
                    <div className="od-cluster">
                      {platChoices.map((pid) => {
                        const active = qp.platforms.includes(pid);
                        return (
                          <button
                            key={pid}
                            type="button"
                            className={`pill-btn pill-sm ${active ? "pill-dark" : "pill-light"}`}
                            data-testid={`qp-toggle-plat-${msg.id}-${pid}`}
                            data-active={active ? "1" : "0"}
                            aria-pressed={active}
                            onClick={() => togglePlatform(pid)}
                          >
                            {pid}
                          </button>
                        );
                      })}
                      {qp.platforms.includes("x") ? (
                        <span className="badge-pill badge-active" data-testid={`qp-x-counter-${msg.id}`}>
                          X {xLen}/280{xLen > 280 ? " (thread)" : ""}
                        </span>
                      ) : null}
                      <span className="badge-pill badge-active" data-testid={`qp-compliance-${msg.id}`}>
                        {claimFlags.length ? `${claimFlags.length} claim flag${claimFlags.length === 1 ? "" : "s"}` : "No claim flags"}
                      </span>
                    </div>
                    <input
                      className="input"
                      data-testid={`qp-title-${msg.id}`}
                      value={qp.title}
                      onChange={(e) => patchQp({ title: e.target.value })}
                      aria-label="Quick post title"
                    />
                    <textarea
                      className="textarea"
                      data-testid={`qp-body-${msg.id}`}
                      rows={3}
                      value={qp.body}
                      onChange={(e) => patchQp({ body: e.target.value })}
                      aria-label="Quick post copy"
                    />
                    <div className="od-cluster">
                      {qp.hashtags.map((tag) => (
                        <span key={tag} className="hashtag-pill">
                          {tag}
                          <button
                            type="button"
                            aria-label="Remove hashtag"
                            data-testid={`qp-rm-tag-${msg.id}-${tag}`}
                            onClick={() => patchQp({ hashtags: qp.hashtags.filter((t) => t !== tag) })}
                          >
                            ×
                          </button>
                        </span>
                      ))}
                      <input
                        className="input"
                        ref={(el) => { qpTagInputsRef.current[msg.id] = el; }}
                        data-testid={`qp-tag-input-${msg.id}`}
                        placeholder="+ #tag"
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            addTagFromInput();
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="pill-btn pill-light pill-sm"
                        data-testid={`qp-add-tag-${msg.id}`}
                        onClick={addTagFromInput}
                      >
                        Add tag
                      </button>
                      <button
                        type="button"
                        className="pill-btn pill-light pill-sm"
                        data-testid={`qp-suggest-tags-${msg.id}`}
                        onClick={() => patchQp({ hashtags: suggestHashtagsForContext(qp.body, "write", per, qpLang) })}
                      >
                        Suggest
                      </button>
                    </div>
                    <div className="od-cluster">
                      <button
                        type="button"
                        className="pill-btn pill-light pill-sm"
                        data-testid={`qp-swap-pic-${msg.id}`}
                        onClick={() => {
                          if (!picAssets.length) {
                            act({ type: "ui/toast", text: "No images in Library yet — add a picture first." });
                            return;
                          }
                          const curIdx = picAssets.findIndex((a) => a.id === qp.mediaId);
                          const nextAsset = picAssets[(curIdx + 1) % picAssets.length];
                          patchQp({ mediaId: nextAsset.id });
                        }}
                      >
                        {qp.mediaId ? "Swap photo" : "Attach photo"}
                      </button>
                      {qp.mediaId ? (
                        <button
                          type="button"
                          className="pill-btn pill-outline pill-sm"
                          data-testid={`qp-clear-pic-${msg.id}`}
                          onClick={() => patchQp({ mediaId: "" })}
                        >
                          Clear photo
                        </button>
                      ) : null}
                    </div>
                    <div className="od-cluster">
                      <button
                        type="button"
                        className="pill-btn pill-dark pill-sm"
                        data-testid={`qp-publish-${msg.id}`}
                        data-armed={isQpArmed ? "true" : "false"}
                        aria-pressed={isQpArmed}
                        onClick={() => {
                          if (!isQpArmed) {
                            setQpArmedId(msg.id);
                            return;
                          }
                          setQpArmedId(null);
                          const boundDraftId = msg.draftId;
                          const targetsLive = qp.platforms.some((p) => isPlatformLiveConnectable(p));
                          if (boundDraftId && targetsLive) {
                            setQpPublishModal({
                              msgId: msg.id,
                              draftId: boundDraftId,
                              title: qp.title || "Quick Post",
                              body: qp.body,
                              platforms: [...qp.platforms],
                              hashtags: [...qp.hashtags],
                              artifacts: msg.artifacts && msg.artifacts.length > 0 ? msg.artifacts : undefined,
                            });
                            return;
                          }
                          act({
                            type: "ui/toast",
                            text: "Not yet published — open in Studio to save a draft and publish to Bluesky or X.",
                          });
                        }}
                      >
                        {isQpArmed ? "Confirm & publish?" : qp.published ? "Publish again" : "Confirm & Publish"}
                      </button>
                      {(!msg.draftId || !qp.platforms.some((p) => isPlatformLiveConnectable(p))) ? (
                        <button
                          type="button"
                          className="pill-btn pill-light pill-sm"
                          data-testid={`qp-open-studio-${msg.id}`}
                          onClick={() => {
                            act({ type: "studio/setTitle", title: qp.title });
                            act({ type: "studio/setBody", body: qp.body });
                            act({ type: "studio/setHashtags", hashtags: [...qp.hashtags] });
                            act({ type: "studio/setRightTab", tab: "distribute" });
                            go("studio");
                          }}
                        >
                          Open in Studio
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="pill-btn pill-sky pill-sm"
                        data-testid={`qp-schedule-${msg.id}`}
                        onClick={() =>
                          act({
                            type: "ui/openDialog",
                            id: "calendarDialog",
                            payload: {
                              title: qp.title,
                              body: qp.body,
                              platforms: [...qp.platforms],
                              hashtags: [...qp.hashtags],
                            },
                          })
                        }
                      >
                        Schedule
                      </button>
                    </div>
                  </div>
                  );
                })() : null}
                {msg.angles?.map((ang, ai) => (
                  <button
                    key={ai}
                    type="button"
                    className="pill-btn pill-light pill-sm"
                    data-testid={`reply-angle-${msg.id}-${ai}`}
                    onClick={() => {
                      // H28-1：优先继承 msg.draft，回落 ang.label + ["instagram","x"]；补 toast（M-73-H28a）。
                      const draft = msg.draft;
                      act({
                        type: "reply/toQuickPost",
                        id: `qp-${Date.now()}-${ai}`,
                        messageId: msg.id,
                        quickPost: {
                          title: draft?.title ?? ang.label,
                          body: draft?.body ?? ang.body,
                          hashtags: draft?.hashtags ? [...draft.hashtags] : [],
                          mediaId: draft?.mediaId ?? "",
                          platforms: draft?.platforms ? [...draft.platforms] : [],
                          published: false,
                        },
                      });
                      act({ type: "ui/toast", text: "Created Quick Post from angle" });
                    }}
                  >
                    {ang.label} → Quick Post
                  </button>
                )) ?? null}
                {(() => {
                  const syncedRec = msg.draftId ? getSyncedDraft(msg.draftId)?.record : undefined;
                  const msgArtifacts: DraftArtifactWire[] =
                    (syncedRec?.artifacts && syncedRec.artifacts.length > 0 ? syncedRec.artifacts : msg.artifacts) ?? [];
                  const effectiveStatus = syncedRec?.status ?? msg.genStatus;
                  const isSucceededDraft = Boolean(msg.draftId && effectiveStatus === "succeeded");
                  const hasMediaArtifacts = msgArtifacts.length > 0;
                  const showActions = Boolean(
                    qp || msg.draft || (msg.angles && msg.angles.length) || hasMediaArtifacts || isSucceededDraft,
                  );
                  const sendToCanvas = () => {
                    if (!dispatch) return;
                    if (effectiveStatus && effectiveStatus !== "succeeded") {
                      act({ type: "ui/toast", text: "Generation has not succeeded yet; cannot send to Canvas" });
                      return;
                    }
                    const effectiveForm = normalizeDraftForm(msgArtifacts[0]?.form ?? syncedRec?.form ?? msg.form);
                    if (isMediaForm(effectiveForm) && msgArtifacts.length === 0) {
                      act({ type: "ui/toast", text: "Media artifact is not ready yet; cannot send to Canvas" });
                      return;
                    }
                    // Ensure target board exists (fallback to first board; create default if zero boards).
                    const boardsList = wb.canvas.boards ?? [];
                    let targetBoard =
                      boardsList.find((b) => b.id === wb.canvas.activeBoardId) ?? boardsList[0];
                    if (!targetBoard) {
                      const existingBoardIds = new Set(boardsList.map((b) => b.id));
                      let newBoardId = `brd-${Date.now().toString(36)}`;
                      if (existingBoardIds.has(newBoardId)) {
                        newBoardId = `brd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
                      }
                      if (!dispatch || !newBoardId.trim() || existingBoardIds.has(newBoardId)) {
                        act({ type: "ui/toast", text: "Unable to create a default board. Create a board in Canvas first." });
                        return;
                      }
                      const createdBoard: CanvasBoard = {
                        id: newBoardId,
                        workspaceId: wb.activeWorkspaceId,
                        name: "Main Board",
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
                      act({ type: "canvas/createBoard", board: createdBoard });
                      targetBoard = createdBoard;
                    }
                    const existingIds = new Set((targetBoard.nodes ?? []).map((n) => n.id));
                    const nodeId = makeUniqueNodeId(existingIds);
                    act({
                      type: "reply/toCanvas",
                      messageId: msg.id,
                      nodeId,
                      form: effectiveForm,
                      targetBoardId: targetBoard.id,
                      ...(msgArtifacts.length > 0 ? { artifacts: msgArtifacts } : {}),
                    });
                    setPendingFocusNode(targetBoard.id, nodeId);
                    go("canvas");
                  };
                  return (
                    <>
                      {msgArtifacts.length > 0 ? (
                        <div className="od-stack" data-testid={`chat-artifacts-${msg.id}`} style={{ "--od-gap": "6px", marginTop: "6px" } as React.CSSProperties}>
                          {msgArtifacts.map((art) => {
                            const url = resolveArtifactUrl(art);
                            if (!url) return <span key={art.artifact_id} className="badge-pill badge-neutral">Artifact file unavailable</span>;
                            if (art.form === "image") {
                              return <img key={art.artifact_id} src={url} alt={msg.text || "Generated image"} data-testid={`chat-artifact-img-${art.artifact_id}`} style={{ maxWidth: "280px", borderRadius: "8px" }} />;
                            }
                            if (art.form === "video") {
                              return <video key={art.artifact_id} src={url} controls data-testid={`chat-artifact-video-${art.artifact_id}`} style={{ maxWidth: "320px", borderRadius: "8px" }} />;
                            }
                            return (
                              <div key={art.artifact_id} className="od-stack" style={{ "--od-gap": "4px" } as React.CSSProperties}>
                                <span className="badge-pill badge-sky">{art.form === "music" ? "Music" : "Voice"}</span>
                                <audio src={url} controls data-testid={`chat-artifact-audio-${art.artifact_id}`} />
                              </div>
                            );
                          })}
                        </div>
                      ) : null}
                      {showActions ? (
                        <div className="od-cluster" style={{ "--od-gap": "8px", paddingTop: "4px" } as React.CSSProperties}>
                          {qp || msg.draft || (msg.angles && msg.angles.length) ? (
                            <>
                              <button
                                type="button"
                                className="pill-btn pill-light pill-sm"
                                data-testid={`reply-to-project-${msg.id}`}
                                onClick={() => {
                                  if (!dispatch) return;
                                  replySeqRef.current += 1;
                                  const built = buildProjectFromMessage(msg, replySeqRef.current, wb.activeWorkspaceId, wb.activePersonaId);
                                  act({ type: "reply/toProject", messageId: msg.id, ...built });
                                  go("project");
                                  act({ type: "ui/toast", text: `Created & opened project: "${built.project.name}"` });
                                }}
                              >
                                {qp ? "Open as Project" : "Start New Project"}
                              </button>
                              <button
                                type="button"
                                className="pill-btn pill-light pill-sm"
                                data-testid={`reply-to-studio-${msg.id}`}
                                onClick={() => {
                                  act({ type: "reply/toStudio", messageId: msg.id });
                                  go("studio");
                                }}
                              >
                                {qp ? "Expand in Studio" : "Draft in Studio"}
                              </button>
                            </>
                          ) : null}
                          <button
                            type="button"
                            className="pill-btn pill-light pill-sm"
                            data-testid={`reply-to-canvas-${msg.id}`}
                            onClick={sendToCanvas}
                          >
                            Send to Canvas
                          </button>
                        </div>
                      ) : null}
                    </>
                  );
                })()}
              </div>
            </div>
          );
        })}
      </div>

      <div className="composer-card" data-testid="composer-card">
        <div className="home-intent-bar">
          <div className="seg-tabs home-intent-tabs">
            <button type="button" className={`seg-tab${intent === "quick" ? " active" : ""}`} data-testid="homeIntentQuick" onClick={() => act({ type: "home/setIntent", intent: "quick" })}>
              <UiIcon name="bolt" size={13} /> Quick Post
            </button>
            <button type="button" className={`seg-tab${intent === "project" ? " active" : ""}`} data-testid="homeIntentProject" onClick={() => act({ type: "home/setIntent", intent: "project" })}>
              <UiIcon name="workflow" size={13} /> Start New Project
            </button>
          </div>
          <span className="home-intent-hint">
            {intent === "project"
              ? "Creates a new project (Canvas + Studio), generates an initial draft, and opens it"
              : "Drafts a short post with #hashtags — review it, then Confirm & Publish"}
          </span>
        </div>

        {/* 原型的附件行：有已关联工具 / 附件时才渲染（默认态带一条 MCP）。
            CV-50：local file chip 复用同一行，保持 composer-card 子元素顺序
            home-intent-bar → od-cluster → composer-textarea 零漂移。 */}
        {((wb.homeLocalFiles ?? []).length || (wb.homeLinkedTools ?? []).length || (wb.chatAttachedIds ?? []).length) ? (
          <div className="od-cluster home-attach-row" data-testid="home-attach-row">
            {/* H20-3：Library 素材 chip 与移除 ×（原型 :8140-8143）。 */}
            {(wb.chatAttachedIds ?? []).map((assetId) => {
              const asset = wb.library.find((a) => a.id === assetId);
              return (
                <span key={assetId} className="attach-chip" data-testid={`homeAttachedAsset-${assetId}`}>
                  <UiIcon name="image" size={12} /> {asset?.title ?? assetId}
                  <button
                    type="button"
                    aria-label="Remove attachment"
                    data-testid={`homeRemoveAttach-${assetId}`}
                    onClick={() => act({ type: "chat/detachAsset", assetId })}
                  >
                    ×
                  </button>
                </span>
              );
            })}
            {(wb.homeLocalFiles ?? []).map((f) => (
              <span key={f.id} className="attach-chip" data-testid={`homeLocalFile-${f.id}`}>
                <UiIcon name="upload" size={12} /> {f.name}
                <button
                  type="button"
                  aria-label="Remove file"
                  data-testid={`homeRemoveLocalFile-${f.id}`}
                  onClick={() => act({ type: "chat/removeLocalFile", id: f.id })}
                >
                  ×
                </button>
              </span>
            ))}
            {(wb.homeLinkedTools ?? []).map((tl) => (
              <span key={`${tl.kind}:${tl.id}`} className="attach-chip home-linked-tool">
                <UiIcon name="plug" size={12} /> {tl.name}
                <button
                  type="button"
                  aria-label="Unlink tool"
                  data-testid={`homeUnlinkTool-${tl.kind}-${tl.id}`}
                  onClick={() => act({ type: "chat/unlinkTool", kind: tl.kind, id: tl.id })}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        ) : null}

        <textarea
          className="composer-textarea"
          data-testid="composer-input"
          rows={2}
          /* D-1 按选项 A 执行，待 Victoria 裁定：Quick Post placeholder 修全为完整意图串（原型 :3697）。 */
          placeholder={intent === "project" ? "Describe a campaign, article series, novel chapter, or video to start a new project..." : 'Draft a quick post idea (e.g. "Share 2 tips on shooting with one 35mm prime on X and RedNote")...'}
          value={wb.homeComposerDraft ?? ""}
          onChange={(e: ChangeEvent<HTMLTextAreaElement>) => {
            const text = e.target.value;
            act({ type: "home/setComposerDraft", text });
            // H13-3 / H21-3：末尾 @ 自动开引用弹窗（不抢焦点；DOM 光标保持在末尾）。
            if (text.endsWith("@") && popover !== "atref") setPopover("atref");
          }}
          onKeyDown={(e: KeyboardEvent<HTMLTextAreaElement>) => {
            // H14-1/2/3：普通 Enter 与 Send 同路径；Shift+Enter、IME 组合态、keyCode 229 不发送。
            if (e.key !== "Enter") return;
            if (e.shiftKey || e.nativeEvent.isComposing || (e as KeyboardEvent<HTMLTextAreaElement> & { keyCode?: number }).keyCode === 229) return;
            e.preventDefault();
            sendMessage();
          }}
          onDragOver={(e: DragEvent<HTMLTextAreaElement>) => e.preventDefault()}
          onDrop={(e: DragEvent<HTMLTextAreaElement>) => {
            e.preventDefault();
            const file = e.dataTransfer.files[0];
            if (file) act({ type: "chat/addLocalFile", file: { id: `lf-${Date.now()}`, name: file.name, previewUrl: "", kind: file.type || "file" } });
          }}
        ></textarea>

        {/* CV-54 T1 X01：生成占位/流式/终态/错误反馈（本地态，终稿不写 reducer）。 */}
        {noEngineNotice ? (
          <div className="home-gen-feedback od-cluster" data-testid="homeNoEngineNotice" style={{ fontSize: "12px", padding: "6px 2px", color: "var(--ink-muted)", gap: "8px" }}>
            <span>No writing engine configured yet. Add a local CLI or BYOK API engine in Settings.</span>
            <button
              type="button"
              className="pill-btn pill-light pill-sm"
              data-testid="homeGoSettingsBtn"
              onClick={() => {
                act({ type: "settings/setSection", section: "models", providerTab: "local-cli" });
                go("settings");
              }}
            >
              Open Settings
            </button>
          </div>
        ) : null}
        {(genInFlight || genStream || genFinal || genError || (genDraftId && syncedGenDraft.record)) ? (
          <div className="home-gen-feedback od-cluster" data-testid="homeGenFeedback" style={{ fontSize: "11.5px", padding: "6px 2px", minHeight: "16px", color: "var(--ink-muted)", gap: "8px", flexWrap: "wrap" }}>
            {genInFlight ? (
              <span data-testid="homeGenPhase">
                {genPhase === "queued"
                  ? "Queued..."
                  : genPhase === "waiting"
                    ? `${thinkingStatusLabel(genPhase, Boolean(genThinking), Boolean(genStream))} ${genEngineLabel || "engine"} · ${genElapsedSec}s${genStalled ? " · Taking longer than usual — you can Stop or switch engine." : ""}`
                    : `Streaming from ${genEngineLabel || "engine"} · ${genElapsedSec}s...`}
                {genProgressHint && genProgressHint !== "Generating" ? ` (${genProgressHint})` : ""}
              </span>
            ) : null}
            {genThinking && !genStream && !genFinal ? (
              <span data-testid="homeGenThinking" style={{ fontStyle: "italic", color: "var(--ink-subtle)" }}>
                {genThinking.slice(-160)}
              </span>
            ) : null}
            {genStream && !genFinal ? <span data-testid="homeGenStream">{genStream.slice(-140)}</span> : null}
            {(() => {
              const displayFinal = (genDraftId && syncedGenDraft.record?.status === "succeeded" ? syncedGenDraft.record.text : null) ?? genFinal;
              return displayFinal ? (
                <span data-testid="homeGenFinal" className="badge-pill badge-active">Draft generated · {displayFinal.slice(0, 40)}</span>
              ) : null;
            })()}
            {genDraftId && syncedGenDraft.record?.interrupted ? (
              <>
                <span data-testid="homeGenInterrupted">Previous generation was interrupted on restart; existing content was kept</span>
                <button
                  type="button"
                  className="pill-btn pill-outline pill-sm"
                  data-testid="homeGenInterruptedDelete"
                  onClick={() => {
                    const id = genDraftId;
                    void deleteSyncedDraft(id).then(() => {
                      act({ type: "draft/clearDeleted", draftId: id });
                      setGenDraftId(null);
                      setGenFinal(null);
                    }).catch(() => {});
                  }}
                >
                  Delete
                </button>
              </>
            ) : null}
            {genDraftId && !syncedGenDraft.deleted ? (
              <button
                type="button"
                className="pill-btn pill-light pill-sm"
                data-testid="homeOpenDraftInStudioBtn"
                onClick={() => openDraftInStudio(genDraftId)}
              >
                Open in Studio
              </button>
            ) : null}
            {genError ? <span data-testid="homeGenError">{genError}</span> : null}
            {genError ? <button type="button" className="pill-btn pill-light pill-sm" data-testid="homeGenRetry" onClick={retryGeneration}>Retry</button> : null}
            {genError ? (
              <button
                type="button"
                className="pill-btn pill-light pill-sm"
                data-testid="homeGenOpenSettingsBtn"
                onClick={() => {
                  act({
                    type: "settings/setSection",
                    section: "models",
                    providerTab: eng?.kind === "api" ? "api-providers" : "local-cli",
                  });
                  go("settings");
                }}
              >
                Open Settings
              </button>
            ) : null}
            <ThinkingPanelMeta
              testIdPrefix="homeGen"
              personaName={per?.name}
              memoryCount={(wb.settings.memoryEntries ?? []).length}
            />
          </div>
        ) : null}

        <div className="composer-toolbar">
          {/* H17-1：#homeLocalFileInput 常驻弹窗外，避免关窗后 change 丢失（原型 :3706/:9802）。 */}
          <input
            type="file"
            id="homeLocalFileInput"
            data-testid="homeLocalFileInput"
            multiple
            hidden
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []).filter((f) => f.size <= MAX_LOCAL_FILE_BYTES);
              files.forEach((file, i) =>
                act({
                  type: "chat/addLocalFile",
                  file: {
                    id: `lf-${Date.now()}-${i}`,
                    name: file.name,
                    // D-3 选项 A：previewUrl 用归一化剥离 blob:；size/excerpt 为可选扩展位。
                    previewUrl: normalizePreviewUrl((file as File & { previewUrl?: string }).previewUrl),
                    kind: file.type || "file",
                    size: file.size,
                  },
                }),
              );
              if (files.length) {
                act({ type: "ui/toast", text: `Attached ${files.length} local file(s)` });
              }
              e.target.value = "";
            }}
          />
          <div className="od-cluster composer-tools">
            <span className="pop-anchor">
              <button type="button" className="pill-btn pill-light pill-sm" data-testid="homePlusMenuBtn" aria-expanded={popover === "plus"} onClick={() => setPopover(popover === "plus" ? null : "plus")}>
                <UiIcon name="plus" size={14} /> Attach / Connect
              </button>
              {popover === "plus" ? (
                <div className="composer-popover" data-testid="homePlusPopover">
                  <div className="field-label popover-label">Files &amp; Assets</div>
                  <button
                    type="button"
                    className="popover-option"
                    data-testid="homeUploadComputerBtn"
                    onClick={() => {
                      // H17-1：先关弹窗再 .click()（原型 :3774-3790）。
                      setPopover(null);
                      document.getElementById("homeLocalFileInput")?.click();
                    }}
                  >
                    <span><UiIcon name="upload" size={14} /> Upload from computer...</span>
                    <span className="kbd-chip">Local</span>
                  </button>
                  <span onClick={() => setPopover(null)}>
                    <DialogTrigger id="pickerDialog" testid="homePickLibraryBtn" className="popover-option">
                      <span><UiIcon name="folder" size={14} /> Attach from Library...</span>
                      <span className="kbd-chip">{wb.library.length}</span>
                    </DialogTrigger>
                  </span>
                  <div className="field-label popover-label popover-label-gap">MCP Servers &amp; Plugins</div>
                  {mcpServers.map((m) => {
                    // D-6 按选项 A 执行，待 Victoria 裁定：MCP/Plugin/Channel 三类 Link/Linked 双向切换。
                    const linked = (wb.homeLinkedTools ?? []).some((t) => t.kind === "mcp" && t.id === m.id);
                    return (
                      <button
                        type="button"
                        key={m.id}
                        className={`popover-option${linked ? " active" : ""}`}
                        data-testid={`homeLinkTool-${m.id}`}
                        data-linked={linked ? "1" : "0"}
                        onClick={() =>
                          act(linked
                            ? { type: "chat/unlinkTool", kind: "mcp", id: m.id }
                            : { type: "chat/linkTool", tool: { kind: "mcp", id: m.id, name: m.name } })
                        }
                      >
                        <span>{m.name}</span>
                        <span className="badge-pill badge-neutral">{linked ? "Linked" : "Link"}</span>
                      </button>
                    );
                  })}
                  {activePlugins.slice(0, 4).map((p) => {
                    const linked = (wb.homeLinkedTools ?? []).some((t) => t.kind === "plugin" && t.id === p.id);
                    return (
                      <button
                        type="button"
                        key={p.id}
                        className={`popover-option${linked ? " active" : ""}`}
                        data-testid={`homeLinkTool-plugin-${p.id}`}
                        data-linked={linked ? "1" : "0"}
                        onClick={() =>
                          act(linked
                            ? { type: "chat/unlinkTool", kind: "plugin", id: p.id }
                            : { type: "chat/linkTool", tool: { kind: "plugin", id: p.id, name: p.name } })
                        }
                      >
                        <span>{p.name}</span>
                        <span className="badge-pill badge-neutral">{linked ? "Linked" : "Link"}</span>
                      </button>
                    );
                  })}
                  <div className="field-label popover-label popover-label-gap">Connected Channels ({per?.name ?? "No persona"})</div>
                  {connectedPlats.map((cid) => {
                    const linked = (wb.homeLinkedTools ?? []).some((t) => t.kind === "connector" && t.id === cid);
                    return (
                      <button
                        type="button"
                        key={cid}
                        className={`popover-option${linked ? " active" : ""}`}
                        data-testid={`homeLinkTool-connector-${cid}`}
                        data-linked={linked ? "1" : "0"}
                        onClick={() =>
                          act(linked
                            ? { type: "chat/unlinkTool", kind: "connector", id: cid }
                            : { type: "chat/linkTool", tool: { kind: "connector", id: cid, name: PLATFORM_NAME[cid] ?? cid } })
                        }
                      >
                        <span>{PLATFORM_NAME[cid] ?? cid} ({personaAccounts[cid]?.handle})</span>
                        <span className="badge-pill badge-neutral">{linked ? "Linked" : "Link"}</span>
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </span>
            <span className="pop-anchor">
              <button type="button" className="pill-btn pill-outline pill-sm" data-testid="homeAtRefBtn" aria-expanded={popover === "atref"} onClick={() => setPopover(popover === "atref" ? null : "atref")}>
                <UiIcon name="at" size={13} /> Reference
              </button>
              {popover === "atref" ? (
                <div className="composer-popover" data-testid="homeAtPopover">
                  <div className="field-label popover-label">Quick @ Reference Library Assets &amp; Skills</div>
                  {wb.library.slice(0, 6).map((it) => (
                    <button
                      type="button"
                      key={it.id}
                      className="popover-option"
                      data-testid={`homeInsertRef-${it.id}`}
                      onClick={() => {
                        act({ type: "chat/attachAsset", assetId: it.id });
                        setPopover(null);
                      }}
                    >
                      <span className="od-truncate">@{it.title}</span>
                      <span className="badge-pill badge-neutral">{typeLabel(it.type)}</span>
                    </button>
                  ))}
                  <div className="field-label popover-label popover-label-gap">Active Skills</div>
                  {wb.canvas.skills.filter((s) => s.enabled).map((sk) => (
                    <button
                      type="button"
                      key={sk.id}
                      className="popover-option"
                      data-testid={`homeInsertSkill-${sk.id}`}
                      onClick={() => {
                        // H22-2（原型 :8126）：`${draft} /${sk.name}`.trim() + ' '。
                        const draft = wb.homeComposerDraft ?? "";
                        const next = `${draft} /${sk.name}`.trim() + " ";
                        act({ type: "home/setComposerDraft", text: next });
                        setPopover(null);
                        (document.querySelector('[data-testid="composer-input"]') as HTMLTextAreaElement | null)?.focus();
                      }}
                    >
                      <span className="od-truncate">/{sk.name}</span>
                      <span className="badge-pill badge-sky">Skill</span>
                    </button>
                  ))}
                </div>
              ) : null}
            </span>
          </div>
          <div className="od-cluster composer-send">
            <span className="pop-anchor">
              <button
                type="button"
                className="pill-btn pill-outline pill-sm engine-capsule"
                data-testid="homeEnginePickerBtn"
                aria-expanded={popover === "engine"}
                title={eng ? engineDisplayName(eng) : engines.length ? "Select engine" : "No engine configured"}
                onClick={() => setPopover(popover === "engine" ? null : "engine")}
              >
                {eng ? (
                  <>
                    <span className={`engine-dot engine-dot-${engDotKind}`} data-testid="homeEngineStatusDot" data-status={engDotKind} />
                    <UiIcon name={eng.kind === "cli" ? "terminal" : "sparkles"} size={12} />
                    <span className="badge-pill badge-neutral" data-testid="homeEngineKindBadge" style={{ padding: "1px 5px", fontSize: "10px", lineHeight: 1.2 }}>
                      {engineKindLabel(eng)}
                    </span>
                    <span className="engine-capsule-label">
                      {eng.kind === "cli" ? engineModelLabel(eng, homeCliModels.models) : (eng.model?.trim() || engineDisplayName(eng))}
                    </span>
                  </>
                ) : (
                  <span>{engines.length ? "Select engine" : "No engine configured"}</span>
                )}
              </button>
              {popover === "engine" ? (
                <div className="composer-popover align-right" data-testid="homeEnginePopover">
                  {savedCliEngines.length ? (
                    <>
                      <div className="field-label popover-label">Local CLI engines</div>
                      {savedCliEngines.map((e) => {
                        const selected = e.engine_id === eng?.engine_id;
                        const rawModel = e.model?.trim() ?? "";
                        const explicitModel =
                          rawModel &&
                          !rawModel.toLowerCase().includes("cli default") &&
                          rawModel.toLowerCase() !== "default"
                            ? rawModel
                            : "";
                        return (
                          <button
                            type="button"
                            key={e.engine_id}
                            className={`popover-option${selected ? " active" : ""} engine-option`}
                            data-testid={`homeEngineOption-${e.engine_id}`}
                            onClick={() => { void selectCliEngine(e); }}
                          >
                            <div className="od-row engine-option-head">
                              <strong>{engineDisplayName(e)}</strong>
                              <span className={`badge-pill ${selected ? "badge-active" : "badge-neutral"}`}>
                                {engineKindLabel(e)}{explicitModel ? ` · ${explicitModel}` : ""}
                              </span>
                            </div>
                            <span className="engine-option-desc">{selected ? "Active" : e.installed === false ? "CLI not detected" : "Local CLI"}</span>
                          </button>
                        );
                      })}
                    </>
                  ) : null}
                  {eng?.kind === "cli" ? (
                    <>
                      {savedCliEngines.length ? <div className="popover-divider" /> : null}
                      <div className="field-label popover-label">
                        {engineDisplayName(eng)} models
                        {homeCliModels.source === "cli"
                          ? ` (${homeAvailableModels.length})`
                          : homeCliModels.refreshing
                            ? " · Refreshing…"
                            : ""}
                      </div>
                      {homeAvailableModels.length > 8 || homeModelQuery ? (
                        <input
                          type="search"
                          className="input"
                          data-testid="homeModelSearch"
                          aria-label={`Search ${engineDisplayName(eng)} models`}
                          placeholder={`Filter ${homeAvailableModels.length} models…`}
                          value={homeModelSearch}
                          onChange={(e) => setHomeModelSearch(e.target.value)}
                          style={{ margin: "0 8px 6px", width: "calc(100% - 16px)", fontSize: "12px", padding: "5px 8px" }}
                        />
                      ) : null}
                      <div style={{ maxHeight: "240px", overflowY: "auto" }}>
                        <button
                          type="button"
                          className={`popover-option${!eng.model?.trim() ? " active" : ""}`}
                          data-testid="homeModelOption-default"
                          onClick={() => { void updateCliModel(eng, ""); }}
                        >
                          <span>Default (CLI config)</span>
                          {!eng.model?.trim() ? <span>✓</span> : null}
                        </button>
                        {homeFilteredModels.map((modelId) => {
                          const selected = eng.model?.trim() === modelId;
                          return (
                            <button
                              type="button"
                              key={modelId}
                              className={`popover-option${selected ? " active" : ""}`}
                              data-testid={`homeModelOption-${modelId}`}
                              onClick={() => { void updateCliModel(eng, modelId); }}
                            >
                              <span className="od-truncate">{modelId}</span>
                              {selected ? <span>✓</span> : null}
                            </button>
                          );
                        })}
                      </div>
                    </>
                  ) : null}
                  {apiEngines.length ? (
                    <>
                      <div className="popover-divider" />
                      <div className="field-label popover-label">API engines</div>
                      {apiEngines.map((e) => {
                        const selected = e.engine_id === eng?.engine_id;
                        return (
                          <button
                            type="button"
                            key={e.engine_id}
                            className={`popover-option${selected ? " active" : ""} engine-option`}
                            data-testid={`homeEngineOption-${e.engine_id}`}
                            onClick={() => {
                              act({ type: "home/setEngine", engineId: e.engine_id });
                              setPopover(null);
                            }}
                          >
                            <div className="od-row engine-option-head">
                              <strong>{engineDisplayName(e)}</strong>
                              <span className={`badge-pill ${selected ? "badge-active" : "badge-neutral"}`}>{engineKindLabel(e)}{e.model ? ` · ${e.model}` : ""}</span>
                            </div>
                            <span className="engine-option-desc">{apiKeyStatusLabel(e)}</span>
                          </button>
                        );
                      })}
                    </>
                  ) : null}
                  <div className="popover-divider" />
                  <div className="field-hint" data-testid="homeEngineModeHint" style={{ margin: "2px 4px 6px", lineHeight: 1.4 }}>
                    {ENGINE_MODE_HINT}
                  </div>
                  <button
                    type="button"
                    className="popover-option"
                    data-testid="homeOpenExecSettings"
                    onClick={openExecutionSettings}
                  >
                    <span>Open execution settings</span>
                    <UiIcon name="sliders" size={12} />
                  </button>
                </div>
              ) : null}
            </span>
            <button type="button" className="pill-btn pill-dark pill-sm" data-testid="homeSendBtn" data-home-gen-action={genInFlight ? "cancel" : "generate"} onClick={genInFlight ? cancelGeneration : sendMessage}>
              {genInFlight ? "Stop" : intent === "project" ? "Start New Project ›" : "Draft Quick Post"}
            </button>
          </div>
        </div>
      </div>
      <SecretUnlockModal
        engineId={unlockTarget?.id ?? null}
        targetKind={unlockTarget?.kind ?? "engine"}
        onCancel={() => setUnlockTarget(null)}
        onUnlocked={() => {
          const targetEngineId = unlockTarget?.id;
          setUnlockTarget(null);
          notifyEnginesChanged();
          if (genInputRef.current && targetEngineId) {
            startHomeGeneration(genInputRef.current, "api", targetEngineId, genMessageIdRef.current, genFormRef.current);
          }
        }}
      />
      {qpPublishModal ? (
        <PublishConfirmModal
          id="homeQuickPostPublishConfirm"
          title="Confirm & Publish"
          platforms={qpPublishModal.platforms}
          draftId={qpPublishModal.draftId}
          postTitle={qpPublishModal.title}
          previewText={qpPublishModal.body}
          mediaArtifacts={qpPublishModal.artifacts ?? []}
          onClose={() => setQpPublishModal(null)}
          onPublished={(res) => {
            qpPublishSeqRef.current += 1;
            const eventId = `ev-qp-${Date.now()}-${qpPublishSeqRef.current}`;
            const label = res.platform === "x" ? "X" : "Bluesky";
            act({
              type: "calendar/upsertEvent",
              createLibraryAsset: true,
              newAssetId: `lib-${eventId}`,
              event: {
                id: eventId,
                date: wb.calendar.todayIso,
                time: "18:00",
                title: qpPublishModal.title,
                body: qpPublishModal.body,
                status: "published",
                personaId: per?.id ?? "",
                platforms: [res.platform || "bluesky"],
                hashtags: [...qpPublishModal.hashtags],
                bundleSummary: "Quick Post",
                projectId: wb.activeProjectId,
                assetIds: [],
              },
            });
            act({ type: "ui/toast", text: `Quick Post published to ${label}` });
          }}
          onPlatformPublished={(platform) => {
            const label = platform === "x" ? "X" : "Bluesky";
            act({ type: "ui/toast", text: `Quick Post published to ${label}` });
          }}
        />
      ) : null}
    </div>
  );

  return (
    <PageFrame id="home" title="Home" subtitle="Connect your tools, create, distribute to your own channels, then automate the steps">
      <PageStates
        {...stateFlags(state, ERROR)}
        emptyTitle="No conversations yet"
        emptyBody="Write your first idea, or start a Quick Post or new project below."
        emptyActions={
          <>
            <ActionButton id="home-empty-start">Start creating</ActionButton>
            <ActionButton id="home-empty-new-thread">New thread</ActionButton>
          </>
        }
        skeleton={<SkeletonHome />}
      >
        {populated}
      </PageStates>
    </PageFrame>
  );
}
