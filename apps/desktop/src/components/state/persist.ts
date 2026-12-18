/**
 * persist.ts — 序列化 / 水合纯函数（SPEC-DESKTOP-STATE-001 §7，给 CV-52）
 *
 * 负责：store → PersistedWorkbench（不含 ui/past/future）；raw → data 的
 * 校验与逐版迁移，无法解析返回 null（调用方回落初始值，不抛到界面）。
 * 不负责：localStorage 读写（CV-52 只调这里的纯函数）；auth 片段（存储键
 * crevv_v3_workbench 中已有 auth 字段由 CV-52 单独保留）。
 * 存在理由：版本迁移与坏输入的容错必须是纯函数才可测；CV-47 只交付接口。
 */

import type { WorkbenchData, WorkbenchStore } from "./types";

export const WORKBENCH_SCHEMA_VERSION = 1 as const;

/** 给 CV-52 的持久化包络。 */
export interface PersistedWorkbench {
  schemaVersion: number;
  savedAt: string;
  data: WorkbenchData;
}

export function serializeWorkbench(store: WorkbenchStore): PersistedWorkbench {
  return {
    schemaVersion: WORKBENCH_SCHEMA_VERSION,
    savedAt: "",
    data: store.data,
  };
}

/**
 * raw（已 JSON.parse 的任意值）→ data。规则：
 * - 非对象 / 缺 data 或 schemaVersion → null；
 * - schemaVersion 高于当前 → null（未知未来版本不猜）；
 * - 等于当前版本 → data 原样（migrated=false）；
 * - 低于当前版本 → 逐版补默认字段后返回（migrated=true）。
 * 结构校验只做「必需字段存在」级别，不逐项 deep-validate（调用方回落初始值）。
 */
export function hydrateWorkbench(raw: unknown): { data: WorkbenchData; migrated: boolean } | null {
  if (typeof raw !== "object" || raw === null) return null;
  const envelope = raw as { schemaVersion?: unknown; data?: unknown };
  if (typeof envelope.schemaVersion !== "number") return null;
  if (envelope.schemaVersion > WORKBENCH_SCHEMA_VERSION) return null;
  if (typeof envelope.data !== "object" || envelope.data === null) return null;
  const data = envelope.data as Partial<WorkbenchData>;
  // 必需骨架：缺任何一项视为不可水合。
  const required: Array<keyof WorkbenchData> = [
    "activeNav",
    "activeProjectId",
    "activePersonaId",
    "projects",
    "personas",
    "studio",
    "canvas",
    "library",
    "calendar",
    "workflows",
    "settings",
  ];
  for (const key of required) {
    if (data[key] === undefined) return null;
  }
  if (envelope.schemaVersion === WORKBENCH_SCHEMA_VERSION) {
    return { data: envelope.data as WorkbenchData, migrated: false };
  }
  // 低于当前版本：逐版迁移。v0 → v1 补 v1 新增字段默认值。
  return { data: migrateV0ToV1(data), migrated: true };
}

/// v0（无版本字段的旧快照）→ v1：只补 v1 新增字段，不改已有值。
function migrateV0ToV1(data: Partial<WorkbenchData>): WorkbenchData {
  return {
    activeNav: data.activeNav ?? "home",
    sidebarCollapsed: data.sidebarCollapsed ?? false,
    recentExpanded: data.recentExpanded ?? true,
    workspaces: data.workspaces ?? [],
    projects: data.projects ?? [],
    personas: data.personas ?? [],
    activeWorkspaceId: data.activeWorkspaceId ?? "",
    activeProjectId: data.activeProjectId ?? "",
    activePersonaId: data.activePersonaId ?? "",
    chatThreads: data.chatThreads ?? [],
    activeThreadId: data.activeThreadId ?? "",
    homeComposerDraft: data.homeComposerDraft ?? "",
    homeComposerIntent: data.homeComposerIntent ?? "quick",
    homeEngineId: data.homeEngineId ?? "cli-crevv",
    homeLinkedTools: data.homeLinkedTools ?? [],
    chatAttachedIds: data.chatAttachedIds ?? [],
    homeLocalFiles: data.homeLocalFiles ?? [],
    studio: data.studio as WorkbenchData["studio"],
    studioByProject: data.studioByProject ?? {},
    canvas: data.canvas as WorkbenchData["canvas"],
    library: data.library ?? [],
    libraryProjectFilter: data.libraryProjectFilter ?? "all",
    libraryViewMode: data.libraryViewMode ?? "grid",
    libraryFilter: data.libraryFilter ?? "all",
    libraryScheduleFilter: data.libraryScheduleFilter ?? "any",
    libraryPinnedOnly: data.libraryPinnedOnly ?? false,
    librarySearch: data.librarySearch ?? "",
    librarySelectedIds: data.librarySelectedIds ?? [],
    libraryPlayingId: data.libraryPlayingId ?? null,
    calendar: data.calendar as WorkbenchData["calendar"],
    plans: data.plans ?? (data as { campaigns?: WorkbenchData["plans"] }).campaigns ?? [],
    activePlanId: data.activePlanId ?? "",
    workflows: data.workflows ?? [],
    activeWorkflowId: data.activeWorkflowId ?? "",
    workflowRunStep: data.workflowRunStep ?? 0,
    closedLoop: data.closedLoop as WorkbenchData["closedLoop"],
    community: data.community ?? [],
    communityFilter: data.communityFilter ?? "all",
    communitySearch: data.communitySearch ?? "",
    communitySavedOnly: data.communitySavedOnly ?? false,
    communitySort: data.communitySort ?? "remixes",
    plugins: data.plugins ?? [],
    settings: data.settings as WorkbenchData["settings"],
    notifications: data.notifications ?? [],
  };
}
