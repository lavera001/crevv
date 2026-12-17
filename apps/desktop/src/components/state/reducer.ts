/**
 * reducer.ts — 纯函数 reducer（SPEC-DESKTOP-STATE-001 §5 规则 + §6 历史栈）
 *
 * 负责：(store, action) => store 的全部状态迁移；撤销/重做栈（上限 25、
 * 新动作清 future、hydrate 清历史、undo/redo 置 dirty）；非法 id 不变状态
 * 并在开发模式 console.warn；项目切换时 studio 与 studioByProject 按参考交换。
 * 不负责：localStorage、桥接、时间戳（由调用方传入）；按钮接线（CV-50）。
 * 存在理由：CV-47 只交付状态层——所有页面共享同一份可测、可回放、可撤销
 * 的迁移逻辑，CV-48～CV-52 按动作格式扩展即可，不再各页造状态。
 */

import type { WorkbenchAction } from "./actions";
import type { HistoryEntry, UndoSnapshot, WorkbenchStore } from "./types";

/** 参考原型 undoStack 上限同值（spec §6 第 4 条）。 */
export const UNDO_LIMIT = 25;

const isDev = typeof import.meta !== "undefined" && !!(import.meta as { env?: { DEV?: boolean } }).env?.DEV;

function warnInvalid(message: string): void {
  if (isDev) console.warn(`[workbench] ${message}`);
}

function snapshotOf(data: WorkbenchStore["data"]): UndoSnapshot {
  return {
    activeProjectId: data.activeProjectId,
    projects: data.projects,
    studio: data.studio,
    studioByProject: data.studioByProject,
    canvas: data.canvas,
    library: data.library,
    calendar: data.calendar,
    workflows: data.workflows,
  };
}

/// 入栈规则（spec §6）：上限 25 挤掉最早一步；新动作清空 future。
function pushHistory(store: WorkbenchStore, label: string): Pick<WorkbenchStore, "past" | "future"> {
  const past = [...store.past, { label, snapshot: snapshotOf(store.data) }];
  if (past.length > UNDO_LIMIT) past.shift();
  return { past, future: [] };
}

/** 从快照恢复文档数据（undo / redo 共用）。 */
function applySnapshot(data: WorkbenchStore["data"], snap: UndoSnapshot): WorkbenchStore["data"] {
  return {
    ...data,
    activeProjectId: snap.activeProjectId,
    projects: snap.projects,
    studio: snap.studio,
    studioByProject: snap.studioByProject,
    canvas: snap.canvas,
    library: snap.library,
    calendar: snap.calendar,
    workflows: snap.workflows,
  };
}

export function workbenchReducer(store: WorkbenchStore, action: WorkbenchAction): WorkbenchStore {
  switch (action.type) {
    // ------------------------------------------------------------------
    // 导航与外壳（不入栈：spec §6 第 2 条）
    // ------------------------------------------------------------------
    case "nav/set": {
      if (action.nav === store.data.activeNav) return store;
      return { ...store, data: { ...store.data, activeNav: action.nav } };
    }
    case "sidebar/toggleCollapsed":
      return { ...store, data: { ...store.data, sidebarCollapsed: !store.data.sidebarCollapsed } };
    case "sidebar/toggleRecent":
      return { ...store, data: { ...store.data, recentExpanded: !store.data.recentExpanded } };

    // ------------------------------------------------------------------
    // 共享选择
    // ------------------------------------------------------------------
    case "project/switch": {
      const d = store.data;
      const target = d.projects.find((p) => p.id === action.projectId);
      if (!target) {
        warnInvalid(`project/switch: unknown projectId "${action.projectId}"`);
        return store;
      }
      if (target.id === d.activeProjectId && !action.nav) return store;
      // 参考开关项目：当前 studio 存回 studioByProject[旧]，再取出新项目 studio。
      const nextData = { ...d };
      if (target.id !== d.activeProjectId) {
        nextData.studioByProject = { ...d.studioByProject, [d.activeProjectId]: d.studio };
        nextData.studio = d.studioByProject[target.id] ?? d.studio;
        nextData.activeProjectId = target.id;
      }
      if (action.nav) nextData.activeNav = action.nav;
      const history = target.id !== d.activeProjectId ? pushHistory(store, "Switch project") : store;
      return { ...store, ...history, data: nextData };
    }
    case "workspace/switch": {
      const target = store.data.workspaces.find((ws) => ws.id === action.workspaceId);
      if (!target) {
        warnInvalid(`workspace/switch: unknown workspaceId "${action.workspaceId}"`);
        return store;
      }
      if (target.id === store.data.activeWorkspaceId) return store;
      return { ...store, data: { ...store.data, activeWorkspaceId: target.id } };
    }
    case "persona/setActive": {
      const target = store.data.personas.find((p) => p.id === action.personaId);
      if (!target) {
        warnInvalid(`persona/setActive: unknown personaId "${action.personaId}"`);
        return store;
      }
      if (target.id === store.data.activePersonaId) return store;
      return { ...store, data: { ...store.data, activePersonaId: target.id } };
    }

    // ------------------------------------------------------------------
    // Home（H06 H13；入栈范围不含 Home 草稿——spec §6 第 1 条清单无 Home）
    // ------------------------------------------------------------------
    case "home/setComposerDraft":
      return { ...store, data: { ...store.data, homeComposerDraft: action.text } };
    case "home/setIntent":
      return { ...store, data: { ...store.data, homeComposerIntent: action.intent } };
    case "home/selectThread": {
      const target = store.data.chatThreads.find((t) => t.id === action.threadId);
      if (!target) {
        warnInvalid(`home/selectThread: unknown threadId "${action.threadId}"`);
        return store;
      }
      return { ...store, data: { ...store.data, activeThreadId: target.id } };
    }

    // ------------------------------------------------------------------
    // Studio（H11 P07 P08 T06）
    // ------------------------------------------------------------------
    case "studio/setMode": {
      const nextData = { ...store.data };
      const studio = { ...nextData.studio, mode: action.mode };
      if (action.rightTab) studio.rightTab = action.rightTab;
      nextData.studio = studio;
      const history = pushHistory(store, "Studio mode");
      return { ...store, ...history, data: nextData };
    }
    case "studio/setRightTab": {
      if (store.data.studio.rightTab === action.tab) return store;
      return { ...store, data: { ...store.data, studio: { ...store.data.studio, rightTab: action.tab } } };
    }
    case "studio/setGenPrompt": {
      type GenPrompts = NonNullable<WorkbenchStore["data"]["studio"]["genPrompts"]>;
      const base: GenPrompts = store.data.studio.genPrompts ?? { write: "", picture: "", video: "", audio: "", music: "" };
      const prompts = { ...base } as GenPrompts & Record<string, string>;
      if (prompts[action.mode] === action.text) return store;
      prompts[action.mode] = action.text;
      return { ...store, data: { ...store.data, studio: { ...store.data.studio, genPrompts: prompts } } };
    }

    // ------------------------------------------------------------------
    // Library（P03）
    // ------------------------------------------------------------------
    case "library/setProjectFilter":
      return { ...store, data: { ...store.data, libraryProjectFilter: action.projectId } };

    // ------------------------------------------------------------------
    // Campaigns / Workflows / Settings（G03 W06 W13 E10）
    // ------------------------------------------------------------------
    case "plan/rename": {
      const index = store.data.plans.findIndex((p) => p.id === action.planId);
      if (index < 0) {
        warnInvalid(`plan/rename: unknown planId "${action.planId}"`);
        return store;
      }
      if (store.data.plans[index].name === action.name) return store;
      const plans = [...store.data.plans];
      plans[index] = { ...plans[index], name: action.name };
      // plans 不在撤销快照范围（spec §6 第 1 条与参考 pushUndoSnapshot 一致），
      // 因此不入栈——入栈会给出「可撤销」的假象。
      return { ...store, data: { ...store.data, plans } };
    }
    case "workflow/update": {
      const index = store.data.workflows.findIndex((wf) => wf.id === action.workflowId);
      if (index < 0) {
        warnInvalid(`workflow/update: unknown workflowId "${action.workflowId}"`);
        return store;
      }
      const current = store.data.workflows[index];
      if (
        (action.patch.name === undefined || action.patch.name === current.name) &&
        (action.patch.schedule === undefined || action.patch.schedule === current.schedule)
      ) {
        return store;
      }
      const workflows = [...store.data.workflows];
      workflows[index] = { ...current, ...action.patch };
      const history = pushHistory(store, "Update workflow");
      return { ...store, ...history, data: { ...store.data, workflows } };
    }
    case "workflow/setAutoApprove": {
      const index = store.data.workflows.findIndex((wf) => wf.id === action.workflowId);
      if (index < 0) {
        warnInvalid(`workflow/setAutoApprove: unknown workflowId "${action.workflowId}"`);
        return store;
      }
      if (store.data.workflows[index].autoApprove === action.value) return store;
      const workflows = [...store.data.workflows];
      workflows[index] = { ...workflows[index], autoApprove: action.value };
      const history = pushHistory(store, "Toggle auto-approve");
      return { ...store, ...history, data: { ...store.data, workflows } };
    }
    case "workflow/updateStep": {
      const wf = store.data.workflows.find((w) => w.id === action.workflowId);
      if (!wf) {
        warnInvalid(`workflow/updateStep: unknown workflowId "${action.workflowId}"`);
        return store;
      }
      const stepIndex = wf.steps.findIndex((s) => s.id === action.stepId);
      if (stepIndex < 0) {
        warnInvalid(`workflow/updateStep: unknown stepId "${action.stepId}"`);
        return store;
      }
      const step = wf.steps[stepIndex];
      const merged = { ...step, ...action.patch };
      if (JSON.stringify(merged) === JSON.stringify(step)) return store;
      const steps = [...wf.steps];
      steps[stepIndex] = merged;
      const workflows = store.data.workflows.map((w) => (w.id === wf.id ? { ...w, steps } : w));
      const history = pushHistory(store, "Edit workflow step");
      return { ...store, ...history, data: { ...store.data, workflows } };
    }
    case "settings/updateProviderDraft": {
      const provider = store.data.settings.apiKeys?.find((k) => k.id === action.providerId);
      if (!provider) {
        warnInvalid(`settings/updateProviderDraft: unknown providerId "${action.providerId}"`);
        return store;
      }
      // provider 预设草稿字段（预设 / 模型 / Max tokens）落 provider 对象上的
      // 可选字段（model 已有；preset / maxTokens 由 CV-50 按需以字符串写入）。
      const apiKeys = (store.data.settings.apiKeys ?? []).map((k) =>
        k.id === action.providerId ? { ...k, ...(action.patch as Partial<typeof k>) } : k,
      );
      // settings 不在撤销快照范围（spec §6 第 1 条），不入栈。
      return { ...store, data: { ...store.data, settings: { ...store.data.settings, apiKeys } } };
    }

    // ------------------------------------------------------------------
    // UI 临时态（不入栈）
    // ------------------------------------------------------------------
    case "ui/openDialog":
      return {
        ...store,
        ui: { ...store.ui, openDialog: action.id, dialogPayload: action.payload ?? null },
      };
    case "ui/closeDialog":
      return { ...store, ui: { ...store.ui, openDialog: null, dialogPayload: null } };
    case "ui/toast":
      return {
        ...store,
        ui: { ...store.ui, toast: action.text === null ? null : { id: Date.now(), text: action.text } },
      };
    case "ui/setAccountFlyout":
      return { ...store, ui: { ...store.ui, accountFlyoutOpen: action.open } };

    // ------------------------------------------------------------------
    // 历史栈（spec §6）
    // ------------------------------------------------------------------
    case "history/checkpoint":
      return { ...store, ...pushHistory(store, action.label) };
    case "history/undo": {
      if (!store.past.length) return store;
      const past = [...store.past];
      const entry = past.pop() as HistoryEntry;
      return {
        ...store,
        past,
        future: [{ label: entry.label, snapshot: snapshotOf(store.data) }, ...store.future],
        data: applySnapshot(store.data, entry.snapshot),
        dirty: true,
      };
    }
    case "history/redo": {
      if (!store.future.length) return store;
      const [entry, ...future] = store.future;
      return {
        ...store,
        past: [...store.past, { label: entry.label, snapshot: snapshotOf(store.data) }],
        future,
        data: applySnapshot(store.data, entry.snapshot),
        dirty: true,
      };
    }

    // ------------------------------------------------------------------
    // 持久化边界（CV-52；hydrate 清空历史——spec §6 第 5 条）
    // ------------------------------------------------------------------
    case "persist/hydrate":
      return {
        ...store,
        data: action.data,
        past: [],
        future: [],
        dirty: false,
        hydrated: true,
      };
    case "persist/markSaved":
      return { ...store, dirty: false };

    default:
      return store;
  }
}
