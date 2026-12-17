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
  CanvasState,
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
}

/** 持久化部分：CV-52 负责写入与恢复。字段名与参考总状态一致。 */
export interface WorkbenchData {
  // 导航与外壳
  activeNav: PageId;
  sidebarCollapsed: boolean;
  recentExpanded: boolean;
  // 工作区 / 项目 / 人设
  workspaces: Workspace[];
  projects: Project[];
  personas: Persona[];
  activeWorkspaceId: string;
  activeProjectId: string;
  activePersonaId: string;
  // Home
  chatThreads: ChatThread[];
  activeThreadId: string;
  homeComposerDraft: string;
  homeComposerIntent: "quick" | "project";
  homeEngineId: string;
  homeLinkedTools: Array<{ kind: string; id: string; name: string }>;
  chatAttachedIds: string[];
  homeLocalFiles: HomeLocalFile[];
  // Studio（按项目保存，切换项目时交换）
  studio: StudioMediaState;
  studioByProject: Record<string, StudioMediaState>;
  // Canvas
  canvas: CanvasState;
  // Library
  library: LibraryAsset[];
  libraryProjectFilter: string;
  libraryViewMode: "grid" | "list";
  librarySearch: string;
  librarySelectedIds: string[];
  // Calendar / Campaigns / Workflows
  calendar: CalendarState;
  plans: Campaign[];
  activePlanId: string;
  workflows: Workflow[];
  activeWorkflowId: string;
  workflowRunStep: number;
  closedLoop: ClosedLoopState;
  // Community / Plugins / Settings
  community: CommunityTemplate[];
  plugins: PluginEntry[];
  settings: SettingsState;
  notifications: NotificationEntry[];
}

/** 会话内 UI 临时态：不持久化，不进撤销栈。 */
export interface WorkbenchUi {
  openDialog: DialogId | null;
  dialogPayload: Record<string, unknown> | null;
  accountFlyoutOpen: boolean;
  homePopover: "attach" | "reference" | "engine" | null;
  canvasSkillOpen: boolean;
  selectedWireId: string;
  toast: { id: number; text: string } | null;
  pendingConfirms: Record<string, number>;
  /// CV-60 M06：Plugins 页分类筛选与搜索词（会话临时态，不入撤销栈、不持久化）。
  pluginsFilter: string;
  pluginsSearch: string;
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
  canvas: CanvasState;
  library: LibraryAsset[];
  calendar: CalendarState;
  workflows: Workflow[];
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
