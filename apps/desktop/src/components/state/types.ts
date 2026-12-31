/**
 * types.ts — 共享工作台状态模型（SPEC-DESKTOP-STATE-001 §4）
 *
 * 负责：WorkbenchData（持久化文档数据）、WorkbenchUi（会话内临时态）、
 * 撤销快照与 store 形状、CV-52 的 PersistedWorkbench、CV-54 的异步占位类型。
 * 不负责：action 契约与 reducer（actions.ts / reducer.ts）；React 集成
 * （WorkbenchProvider.tsx）；不读写 localStorage、不调用桥接。
 * 存在理由：CV-48～CV-52 各卡只接线不再造状态，实体类型一律 import type
 * 复用冻结的 bridge-contract.draft.ts，本文件只定义容器形状。
 */

import type {
  CalendarState,
  Campaign,
  CanvasBoard,
  CanvasState,
  ChatMessage,
  ChatThread,
  ClosedLoopState,
  CommunityTemplate,
  HomeLocalFile,
  LibraryAsset,
  NotificationEntry,
  Persona,
  PluginEntry,
  Project,
  SettingsState,
  StudioState,
  Workflow,
  WorkflowStep,
  Workspace,
} from "../../bridge-contract.draft";
import type { PageId } from "../../nav";
import type { DialogId } from "../dialogs/ids";

/** 持久化 schema 版本；CV-52 逐版迁移用。 */
export const WORKBENCH_SCHEMA_VERSION = 1 as const;

/**
 * CV-49：在冻结的 StudioState 上追加三个可选媒体引用 id（原型 studio.videoId/
 * audioId/musicId）。冻结文件 bridge-contract.draft.ts 不改；只在本容器类型扩展，
 * 字段只追加不改既有语义。all StudioState 值结构上兼容本类型（新增字段可选）。
 */
export interface StudioMediaState extends StudioState {
  videoId?: string;
  audioId?: string;
  musicId?: string;
  // CV-50 T20/T21：分发计划名与自动批准开关（原型 studio.distributionPlan.name/autoApprove）。
  planName?: string;
  autoApprove?: boolean;
  // CV-73 H28-3（Muse-N4：无条件断言）：草稿送 Studio 时携带的图片 mediaId。
  // 冻结契约 StudioState 不新增字段，只在容器扩展上追加可选位。
  mediaId?: string;
  // Core draft binding (sole source of truth lives in core drafts/drafts.json).
  draftId?: string;
  // Optional user-edited title override stored on workbench binding.
  customTitle?: string;
}

/** CanvasNode extended with optional draft binding, media form/engine, artifacts, and upstream refs. */
export type CanvasNodeWithDraft = import("../../bridge-contract.draft").CanvasNode & {
  draftId?: string;
  localPreviewUrl?: string;
  /** User-selected target content form; defaults to node kind's initial form when omitted. */
  targetForm?: import("../../lib/draftMedia").DraftForm;
  /** Node-local engine/provider id; never mutates global homeEngineId. */
  engineId?: string;
  /** Actual form of the latest succeeded artifact attached to this node. */
  form?: import("../../lib/draftMedia").DraftForm;
  /** Host-verified media artifacts attached to this node. */
  artifacts?: import("../../lib/draftMedia").DraftArtifactWire[];
  /** Referenced upstream node ids saved by composer @ mentions. */
  referencedNodeIds?: string[];
};

/** CanvasBoard extended with optional selected frame id. */
export interface CanvasBoardWithFrame extends CanvasBoard {
  selectedFrameId?: string;
}

/** CanvasState whose boards carry optional frame selection state. */
export interface CanvasStateWithFrames extends Omit<CanvasState, "boards"> {
  boards: CanvasBoardWithFrame[];
}

export type CalendarScheduleRunStatus =
  | "due"
  | "awaiting_confirmation"
  | "executing"
  | "succeeded"
  | "failed"
  | "missed"
  | "canceled";

export type CalendarScheduleRunTrigger =
  | "on_time"
  | "startup_catch_up"
  | "manual_retry"
  | "manual_review";

export type CalendarScheduleRunOutcome = CalendarScheduleRunStatus | "superseded";

export interface CalendarScheduleRunManualAction {
  trigger: "manual_retry" | "manual_review";
  at: string;
}

export interface CalendarScheduleRunPreflightSummary {
  ok: boolean;
  blocking: string[];
  warnings: string[];
}

/** Current scheduled execution state attached to a calendar event (sole source of truth). */
export interface CalendarScheduleRunState {
  state: CalendarScheduleRunStatus;
  occurrenceKey: string;
  dueAtLocal: string;
  updatedAt: string;
  attempts: number;
  reasonCode?: string;
  reason?: string;
  failureKind?: string;
  idempotencyKey?: string;
  recordId?: string;
  publishedUrl?: string;
  runId: string;
  needsReconcile?: boolean;
}

/** Persisted audit entry stored in calendar.scheduleRuns (capped at 500 entries). */
export interface CalendarScheduleRunLogEntry {
  runId: string;
  eventId: string;
  eventTitle: string;
  occurrenceKey: string;
  dueAtLocal: string;
  trigger: CalendarScheduleRunTrigger;
  startedAt: string;
  finishedAt?: string;
  outcome: CalendarScheduleRunOutcome;
  preflight?: CalendarScheduleRunPreflightSummary;
  failureKind?: string;
  reasonCode?: string;
  reason?: string;
  publishedUrl?: string;
  attempts: number;
  manualActions?: CalendarScheduleRunManualAction[];
  eventDeleted?: boolean;
}

/** CalendarEvent extended with optional core draftId binding, cross-module links, and scheduled execution state. */
export type CalendarEventWithDraft = import("../../bridge-contract.draft").CalendarEvent & {
  draftId?: string;
  sourceBoardId?: string;
  workflowId?: string;
  scheduleRun?: CalendarScheduleRunState;
};

/** CalendarState extended with optional schedule execution log entries. */
export interface CalendarStateWithScheduleRuns extends Omit<CalendarState, "events"> {
  events: CalendarEventWithDraft[];
  scheduleRuns?: CalendarScheduleRunLogEntry[];
}

/**
 * CV-50：ChatMessage 的 Quick Post 结果卡扩展。冻结的 ChatMessage 只有 id/role/text，
 * 本扩展只在容器内追加可选字段（与 StudioMediaState 同理），不改冻结契约。
 */
export interface ChatMessageExtra {
  quickPost?: {
    title: string;
    body: string;
    hashtags: string[];
    mediaId: string;
    platforms: string[];
    published: boolean;
  };
  angles?: Array<{ label: string; body: string }>;
  // CV-73 H28：原型 msg.draft（Quick Post 草稿载体）；优先于 angle 生成 QP。
  draft?: {
    title: string;
    body: string;
    hashtags?: string[];
    mediaId?: string;
    platforms?: string[];
  };
  // Bound core draft id for Home/Project messages.
  draftId?: string;
  // Content form and verified media artifacts attached to this message.
  form?: import("../../lib/draftMedia").DraftForm;
  artifacts?: import("../../lib/draftMedia").DraftArtifactWire[];
  genStatus?: "running" | "succeeded" | "failed" | "cancelled";
  genError?: string;
}

export type ChatMessageWithExtra = ChatMessage & ChatMessageExtra;

/**
 * CV-73 H17（D-3 按选项 A 执行，待 Victoria 裁定）：在冻结的 HomeLocalFile
 * 契约上追加可选 size/excerpt，沿用 ChatMessageExtra 先例——只在容器类型扩展，
 * 不改冻结文件 bridge-contract.draft.ts。
 */
export interface HomeLocalFileExtra {
  size?: number;
  excerpt?: string;
}

export type HomeLocalFileWithExtra = HomeLocalFile & HomeLocalFileExtra;

/** CV-50：线程消息的 messages 数组元素带 Quick Post / angles 扩展。 */
export type ChatThreadWithExtra = Omit<ChatThread, "messages"> & { messages: ChatMessageWithExtra[] };

/**
 * CV-76 W04：在冻结的 ClosedLoopState 上追加可选 appliedInsightIds（已应用洞察 id 集合）。
 * 沿用 StudioMediaState / ChatMessageExtra 先例——只在容器类型扩展，不改冻结契约
 * bridge-contract.draft.ts；所有 ClosedLoopState 值结构上兼容本类型（新增字段可选）。
 */
export interface ClosedLoopStateExtra extends ClosedLoopState {
  appliedInsightIds?: string[];
}

/**
 * CV-76 M05/E18：在冻结的 SettingsState 上追加可选本地分享/自检 marker 字段。
 * 沿用容器扩展先例——不改冻结契约 bridge-contract.draft.ts；
 * marker 只承载本地可断言状态（id/description/count），零真实外部 API。
 */
export interface SettingsStateExtra extends SettingsState {
  lastShare?: { id: string; description: string; at: string };
  lastSelfCheck?: { passed: number; failed: number; at: string };
  /** CV-76 D-2：媒体 provider 掩码态（明文只留组件内存，绝不入 store）。 */
  mediaConfigured?: boolean;
  mediaKeyMask?: string;
  mediaBaseUrl?: string;
  mediaModel?: string;
  /** Non-sensitive per-provider media configs (never stores plaintext keys). */
  mediaConfigs?: Record<string, import("../../lib/draftMedia").MediaProviderConfigEntry>;
  /** CV-76 E12：营销地区选择 store 写回（含 saved 标记）。 */
  marketingRegions?: { defaultRegion: string; manualRegions: string[] };
}

/** Project 扩展：绑定所属 personaId（不改冻结契约 bridge-contract.draft.ts）。 */
export interface ProjectWithPersona extends Project {
  personaId?: string;
}

/** Workspace 扩展：绑定默认对应的 personaId。 */
export interface WorkspaceWithPersona extends Workspace {
  personaId?: string;
}

/** Persona 扩展：绑定默认对应的 workspaceId（Space）。 */
export interface PersonaWithWorkspace extends Persona {
  workspaceId?: string;
}

export type WorkflowStepStatus = "waiting" | "running" | "succeeded" | "failed" | "cancelled";

export type WorkflowRunStatus =
  | "running"
  | "waiting_confirmation"
  | "failed"
  | "cancelled"
  | "succeeded";

/** WorkflowStep extended with optional media form, source lineage, and DAG upstreams. */
export interface WorkflowStepWithMedia extends WorkflowStep {
  form?: import("../../lib/draftMedia").DraftForm;
  sourceNodeId?: string;
  sourceBoardId?: string;
  upstreamStepIds?: string[];
}

export interface WorkflowStepRunRecord {
  stepId: string;
  kind: string;
  title: string;
  status: WorkflowStepStatus;
  error?: string;
  draftId?: string;
  form?: import("../../lib/draftMedia").DraftForm;
  artifacts?: import("../../lib/draftMedia").DraftArtifactWire[];
  sourceNodeId?: string;
  startedAt?: string;
  finishedAt?: string;
  output?: string;
  warning?: string;
  recordId?: string;
  publishedUrl?: string;
  failureKind?: string;
  idempotencyKey?: string;
}

export interface WorkflowPendingPublish {
  draftId: string;
  platform: string;
  createdAt: string;
  /** All succeeded media artifacts produced in this run (shown in confirmation, never uploaded as post body). */
  artifacts?: import("../../lib/draftMedia").DraftArtifactWire[];
  /** True when the run has succeeded media artifacts and zero text craft drafts. */
  pureMedia?: boolean;
  recordId?: string;
  publishedUrl?: string;
  failureKind?: string;
  idempotencyKey?: string;
}

export interface WorkflowRunRecord {
  runId: string;
  startedAt: string;
  finishedAt?: string;
  status: WorkflowRunStatus;
  steps: WorkflowStepRunRecord[];
  pendingPublish?: WorkflowPendingPublish | null;
  approvedAt?: string;
}

/** Workflow extended with optional lastRunRecord and media step extensions (never modifies frozen contract). */
export interface WorkflowWithRun extends Omit<Workflow, "steps"> {
  steps: WorkflowStepWithMedia[];
  lastRunRecord?: WorkflowRunRecord | null;
}

/** 持久化部分：CV-52 负责写入与恢复。字段名与参考总状态一致。 */
export interface WorkbenchData {
  // 导航与外壳
  activeNav: PageId;
  sidebarCollapsed: boolean;
  recentExpanded: boolean;
  // 工作区 / 项目 / 人设
  workspaces: WorkspaceWithPersona[];
  projects: ProjectWithPersona[];
  personas: PersonaWithWorkspace[];
  activeWorkspaceId: string;
  activeProjectId: string;
  activePersonaId: string;
  // Home
  chatThreads: ChatThreadWithExtra[];
  activeThreadId: string;
  homeComposerDraft: string;
  homeComposerIntent: "quick" | "project";
  homeEngineId: string;
  homeOnboardingDismissed?: boolean;
  homeLinkedTools: Array<{ kind: string; id: string; name: string }>;
  chatAttachedIds: string[];
  homeLocalFiles: HomeLocalFile[];
  // Studio（按项目保存，切换项目时交换）
  studio: StudioMediaState;
  studioByProject: Record<string, StudioMediaState>;
  // Canvas
  canvas: CanvasStateWithFrames;
  // Library
  library: LibraryAsset[];
  libraryProjectFilter: string;
  libraryViewMode: "grid" | "list";
  libraryFilter: string;
  libraryScheduleFilter: string;
  libraryPinnedOnly: boolean;
  librarySearch: string;
  librarySelectedIds: string[];
  /// CV-75 L05（D-6 选项 A）：排序下拉写回（原型 state.librarySort；冻结 WorkbenchState
  /// 已有同名字段，本容器以可选字段承接，不设默认值 → 缺省回落 "recent"）。
  librarySort?: string;
  /// CV-50 L12：当前试听中的音频/乐谱资产 id（null=未在播；与原型 libAuditionId
  /// 单实例语义一致——同一 id 再点即停，换 id 即切换）。
  libraryPlayingId: string | null;
  // Calendar / Campaigns / Workflows
  calendar: CalendarStateWithScheduleRuns;
  plans: Campaign[];
  activePlanId: string;
  workflows: WorkflowWithRun[];
  activeWorkflowId: string;
  workflowRunStep: number;
  closedLoop: ClosedLoopStateExtra;
  // Community / Plugins / Settings
  community: CommunityTemplate[];
  communityFilter: string;
  communitySearch: string;
  communitySavedOnly: boolean;
  communitySort: "remixes" | "newest";
  plugins: PluginEntry[];
  settings: SettingsStateExtra;
  notifications: NotificationEntry[];
}

/** 会话内 UI 临时态：不持久化，不进撤销栈。 */
export interface WorkbenchUi {
  openDialog: DialogId | null;
  dialogPayload: Record<string, unknown> | null;
  accountFlyoutOpen: boolean;
  /** CV-53 P1：窄屏侧栏抽屉开合（会话临时态，不持久化、不入撤销快照）。
   *  可选：白名单禁改的 localSave.ts / 既有测试另有手工构造 WorkbenchUi 字面量。 */
  mobileNavOpen?: boolean;
  homePopover: "attach" | "reference" | "engine" | null;
  canvasSkillOpen: boolean;
  /// CV-75 V20（D-13 选项 A）：Skill 面板搜索词（会话临时态，不入撤销栈、不持久化）。
  canvasSkillQuery?: string;
  selectedWireId: string;
  toast: { id: number; text: string } | null;
  pendingConfirms: Record<string, number>;
  /// CV-60 M06：Plugins 页分类筛选与搜索词（会话临时态，不入撤销栈、不持久化）。
  pluginsFilter: string;
  pluginsSearch: string;
  /// CV-50 W07：工作流「更多」菜单开合（会话临时态，不入撤销栈）。
  workflowMoreOpen: boolean;
}

export interface HistoryEntry {
  label: string;
  snapshot: UndoSnapshot;
}

/** 与参考 pushUndoSnapshot 一致：只快照文档数据，不含 ui / 筛选 / 选中态。 */
export interface UndoSnapshot {
  activeProjectId: string;
  projects: Project[];
  studio: StudioMediaState;
  studioByProject: Record<string, StudioMediaState>;
  canvas: CanvasStateWithFrames;
  library: LibraryAsset[];
  calendar: CalendarStateWithScheduleRuns;
  workflows: WorkflowWithRun[];
}

export interface WorkbenchStore {
  data: WorkbenchData;
  ui: WorkbenchUi;
  /** 上限 25（参考 undoStack 同值）。 */
  past: HistoryEntry[];
  future: HistoryEntry[];
  /** 撤销 / 重做后置位；实际保存由 CV-52 决定。 */
  dirty: boolean;
  hydrated: boolean;
}

/** CV-54 异步动作的占位结果（只定义形状，不接桥接）。 */
export type AsyncJobState =
  | { status: "idle" }
  | { status: "running"; jobId: string; startedAt: number }
  | { status: "done"; jobId: string }
  | { status: "error"; jobId: string; message: string }
  | { status: "cancelled"; jobId: string };

/** CV-54 生成结果占位：CV-47 只定义类型边界。 */
export type DraftResultPlaceholder = { jobId: string; kind: string; body: string };
