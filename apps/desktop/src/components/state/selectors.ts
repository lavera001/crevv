/**
 * selectors.ts — 派生选择器（SPEC-DESKTOP-STATE-001 §1 第 4 条）
 *
 * 负责：canUndo / canRedo、当前项目 / 工作区 / 人设 / 线程 / 计划 / 工作流、
 * selectLibraryForProject（P03 按项目过滤素材）等纯函数派生。
 * 不负责：缓存（选择器按引用比较，由 useWorkbenchSelector 订阅方持有）。
 * 存在理由：跨视图一致性（spec 验收 2）要求「当前项目/人设」只有一处计算。
 */

import type { Campaign, LibraryAsset, Persona, Project, Workflow, Workspace, ChatThread } from "../../bridge-contract.draft";
import type { WorkbenchStore } from "./types";

export function canUndo(store: WorkbenchStore): boolean {
  return store.past.length > 0;
}

export function canRedo(store: WorkbenchStore): boolean {
  return store.future.length > 0;
}

export function selectCurrentProject(store: WorkbenchStore): Project | undefined {
  return store.data.projects.find((p) => p.id === store.data.activeProjectId);
}

export function selectCurrentWorkspace(store: WorkbenchStore): Workspace | undefined {
  return store.data.workspaces.find((ws) => ws.id === store.data.activeWorkspaceId);
}

export function selectCurrentPersona(store: WorkbenchStore): Persona | undefined {
  return store.data.personas.find((p) => p.id === store.data.activePersonaId);
}

export function selectCurrentThread(store: WorkbenchStore): ChatThread | undefined {
  return store.data.chatThreads.find((t) => t.id === store.data.activeThreadId);
}

export function selectActivePlan(store: WorkbenchStore): Campaign | undefined {
  return store.data.plans.find((p) => p.id === store.data.activePlanId);
}

export function selectActiveWorkflow(store: WorkbenchStore): Workflow | undefined {
  return store.data.workflows.find((wf) => wf.id === store.data.activeWorkflowId);
}

/// P03：Library 按当前项目过滤。"all" 或未知 id 返回全量（与原型一致：
/// 筛选为 all 时不过滤；过滤项目无素材时返回空数组是合法结果）。
export function selectLibraryForProject(store: WorkbenchStore): LibraryAsset[] {
  const { library, libraryProjectFilter } = store.data;
  if (!libraryProjectFilter || libraryProjectFilter === "all") return library;
  return library.filter((asset) => asset.projectId === libraryProjectFilter);
}
