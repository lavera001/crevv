/**
 * reducer.ts — 纯函数 reducer（SPEC-DESKTOP-STATE-001 §5 规则 + §6 历史栈）
 *
 * 负责：(store, action) => store 的全部状态迁移；撤销/重做栈（上限 25、
 * 新动作清 future、hydrate 清历史、undo/redo 置 dirty）；非法 id 不变状态
 * 并在开发模式 console.warn；项目切换时 studio 与 studioByProject 按参考交换。
 * 不负责：localStorage、桥接、时间戳（由调用方传入）；按钮接线（CV-50）。
 * 存在理由：CV-47 只交付状态层——所有页面共享同一份可测、可回放、可撤销
 * 的迁移逻辑，CV-48～CV-52 按动作格式扩展即可，不再各页造状态。
 * CV-48 追加：workspace/project 增删改、workspace/invite、notification
 * 已读、settings density/autoSave（均不入撤销栈，与参考一致）；
 * ui/openDialog 同时关账户浮层（弹层互斥）。
 */

import type { WorkbenchAction } from "./actions";
import { createEmptyStudio } from "./initial";
import type {
  CalendarEventWithDraft,
  CalendarScheduleRunLogEntry,
  CalendarScheduleRunState,
  CanvasNodeWithDraft,
  HistoryEntry,
  UndoSnapshot,
  WorkbenchStore,
} from "./types";
import {
  LOCKED_SCHEDULE_MESSAGE,
  hasScheduleAffectingChange,
  isScheduleRunLocked,
  matchesExpectedOccurrence,
  pruneScheduleRuns,
  upsertScheduleRunLog,
} from "../../lib/calendarScheduler";
import {
  defaultHeightForKind,
  defaultWidthForKind,
  findNonOverlappingPosition,
  isMediaForm,
  nodeKindForForm,
  normalizeDraftForm,
  wouldCreateCycle,
} from "../../lib/draftMedia";
import { recomputeAffectedPlans, reconcileCalendarEvents } from "../../lib/slotReconcile";

type LibraryAssetT = WorkbenchStore["data"]["library"][number];
type CanvasNodeT = NonNullable<WorkbenchStore["data"]["canvas"]["boards"][number]["nodes"]>[number];
type StudioPictureFrameT = WorkbenchStore["data"]["studio"]["pictureGallery"][number];
type CalendarEventT = WorkbenchStore["data"]["calendar"]["events"][number];
type WorkflowStepT = WorkbenchStore["data"]["workflows"][number]["steps"][number];
type CommunityTemplateT = WorkbenchStore["data"]["community"][number];
/// CV-50：provider 草稿字段不在冻结的 SettingsState 契约内，用局部形状 cast 读写。
type SettingsStateLike = WorkbenchStore["data"]["settings"] & {
  providerDrafts?: Record<string, Record<string, string>>;
};
/// CV-74（O-6/O-7/O-11）：非冻结 StudioState 声明字段的 spread+cast 局部形状。
/// 冻结 bridge-contract.draft.ts / types.ts 不改，沿用 planName 先例在容器内追加可选位。
type StudioExtra = {
  planName?: string;
  autoApprove?: boolean;
  platformOverrides?: Record<string, string>;
  hashtagPlacement?: "footer" | "inline";
  lastDryRun?: string;
  preparedAt?: string;
};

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

function saveStudioForActiveProject(data: WorkbenchStore["data"]): WorkbenchStore["data"]["studioByProject"] {
  if (!data.activeProjectId || !data.projects.some((p) => p.id === data.activeProjectId)) {
    return data.studioByProject;
  }
  return { ...data.studioByProject, [data.activeProjectId]: data.studio };
}

/**
 * CV-49：人设/账号变动后同步 studio.selectedPlatforms，只保留当前人设已连接的平台。
 * 对齐原型 syncPersonaPlatformsToStudio（CV-48 F07 minor 缺口收口）。纯函数。
 */
function syncStudioPlatforms(data: WorkbenchStore["data"]): WorkbenchStore["data"] {
  const persona = data.personas.find((p) => p.id === data.activePersonaId);
  if (!persona || !persona.accounts) return data;
  const connected = Object.entries(persona.accounts)
    .filter(([, acc]) => acc.connected)
    .map(([pid]) => pid);
  if (!connected.length) return data;
  // 原型 syncPersonaPlatformsToStudio：先按已连接平台过滤现选渠道；
  // 过滤后为空则回落到前三个已连接平台（L3178–L3184）。
  const filtered = data.studio.selectedPlatforms.filter((pid) => connected.includes(pid));
  const next = filtered.length ? filtered : connected.slice(0, 3);
  if (next.length === data.studio.selectedPlatforms.length && next.every((pid, i) => pid === data.studio.selectedPlatforms[i])) {
    return data;
  }
  return { ...data, studio: { ...data.studio, selectedPlatforms: next } };
}

/** Preserve live workflow and calendar schedule execution records across undo/redo. */
function applySnapshot(data: WorkbenchStore["data"], snap: UndoSnapshot): WorkbenchStore["data"] {
  const currentRuns = new Map(data.workflows.map((w) => [w.id, w.lastRunRecord]));
  const workflows = snap.workflows.map((w) => {
    if (!currentRuns.has(w.id)) return w;
    const currentRun = currentRuns.get(w.id);
    if (currentRun === w.lastRunRecord) return w;
    return { ...w, lastRunRecord: currentRun };
  });
  const currentScheduleRuns = new Map(
    data.calendar.events.map((ev) => [ev.id, ev.scheduleRun]),
  );
  const calendarEvents = snap.calendar.events.map((ev) => {
    if (!currentScheduleRuns.has(ev.id)) return ev;
    const liveRun = currentScheduleRuns.get(ev.id);
    if (liveRun === ev.scheduleRun) return ev;
    if (liveRun === undefined) {
      const { scheduleRun: _removed, ...rest } = ev;
      return rest;
    }
    return { ...ev, scheduleRun: liveRun };
  });
  const calendar = {
    ...snap.calendar,
    events: calendarEvents,
    ...(data.calendar.scheduleRuns !== undefined
      ? { scheduleRuns: data.calendar.scheduleRuns }
      : {}),
  };
  return {
    ...data,
    activeProjectId: snap.activeProjectId,
    projects: snap.projects,
    studio: snap.studio,
    studioByProject: snap.studioByProject,
    canvas: snap.canvas,
    library: snap.library,
    calendar,
    workflows,
  };
}

function withBlockedScheduleToast(store: WorkbenchStore): WorkbenchStore {
  return {
    ...store,
    ui: {
      ...store.ui,
      toast: { id: (store.ui.toast?.id ?? 0) + 1, text: LOCKED_SCHEDULE_MESSAGE },
    },
  };
}

function markScheduleRunSuperseded(
  runs: CalendarScheduleRunLogEntry[] | undefined,
  runState: CalendarScheduleRunState | undefined,
  nowIso: string,
): CalendarScheduleRunLogEntry[] | undefined {
  if (!runState || !Array.isArray(runs)) return runs;
  const idx = runs.findIndex((r) => r.runId === runState.runId);
  if (idx < 0) return runs;
  return runs.map((r, i) =>
    i === idx ? { ...r, outcome: "superseded", finishedAt: r.finishedAt ?? nowIso } : r,
  );
}

function markScheduleRunSupersededIfNonTerminal(
  runs: CalendarScheduleRunLogEntry[] | undefined,
  ev: CalendarEventWithDraft,
  nowIso: string,
): CalendarScheduleRunLogEntry[] | undefined {
  if (ev.status === "published" || !ev.scheduleRun || !Array.isArray(runs)) return runs;
  const st = ev.scheduleRun.state;
  if (st === "succeeded" || st === "canceled") return runs;
  const idx = runs.findIndex((r) => r.runId === ev.scheduleRun!.runId);
  if (idx < 0) return runs;
  const cur = runs[idx];
  if (cur.outcome === "succeeded" || cur.outcome === "canceled" || cur.outcome === "superseded") return runs;
  return runs.map((r, i) =>
    i === idx ? { ...r, outcome: "superseded", finishedAt: r.finishedAt ?? nowIso } : r,
  );
}

function markScheduleRunsDeletedForEvents(
  runs: CalendarScheduleRunLogEntry[] | undefined,
  eventIds: Set<string>,
): CalendarScheduleRunLogEntry[] | undefined {
  if (!eventIds.size || !Array.isArray(runs)) return runs;
  let changed = false;
  const next = runs.map((r) => {
    if (!eventIds.has(r.eventId) || r.eventDeleted) return r;
    changed = true;
    return { ...r, eventDeleted: true };
  });
  return changed ? next : runs;
}

function markScheduleRunsDeleted(
  runs: CalendarScheduleRunLogEntry[] | undefined,
  eventIds: Set<string>,
): CalendarScheduleRunLogEntry[] | undefined {
  return markScheduleRunsDeletedForEvents(runs, eventIds);
}

function normalizeCalendarTransientRuns(
  calendar: WorkbenchStore["data"]["calendar"],
  nowIso: string,
  syncLogs: boolean,
): { calendar: WorkbenchStore["data"]["calendar"]; changed: boolean } {
  let changed = false;
  let scheduleRuns = calendar.scheduleRuns;
  const events = calendar.events.map((ev) => {
    const run = ev.scheduleRun;
    if (!run) return ev;
    if (run.state === "due") {
      changed = true;
      const nextRun: CalendarScheduleRunState = {
        ...run,
        state: "failed",
        updatedAt: nowIso,
        reasonCode: "interrupted_during_preflight",
        reason: "Interrupted during preflight before the app closed. Retry to check again.",
      };
      if (Array.isArray(scheduleRuns)) {
        const idx = scheduleRuns.findIndex((r) => r.runId === run.runId);
        if (idx >= 0) {
          scheduleRuns = scheduleRuns.map((r, i) =>
            i === idx
              ? {
                  ...r,
                  outcome: "failed",
                  finishedAt: nowIso,
                  reasonCode: nextRun.reasonCode,
                  reason: nextRun.reason,
                }
              : r,
          );
        }
      }
      return { ...ev, scheduleRun: nextRun };
    }
    if (run.state === "executing") {
      changed = true;
      const nextRun: CalendarScheduleRunState = {
        ...run,
        state: "failed",
        updatedAt: nowIso,
        failureKind: "unknown_outcome",
        reasonCode: "needs_reconcile",
        reason: "Previous publish attempt did not finish. Check publish history before retrying.",
        needsReconcile: true,
      };
      if (Array.isArray(scheduleRuns)) {
        const idx = scheduleRuns.findIndex((r) => r.runId === run.runId);
        if (idx >= 0) {
          scheduleRuns = scheduleRuns.map((r, i) =>
            i === idx
              ? {
                  ...r,
                  outcome: "failed",
                  finishedAt: nowIso,
                  failureKind: "unknown_outcome",
                  reasonCode: nextRun.reasonCode,
                  reason: nextRun.reason,
                }
              : r,
          );
        }
      }
      return { ...ev, scheduleRun: nextRun };
    }
    if (syncLogs && Array.isArray(scheduleRuns)) {
      const idx = scheduleRuns.findIndex((r) => r.runId === run.runId);
      if (idx >= 0 && scheduleRuns[idx].outcome !== run.state && scheduleRuns[idx].outcome !== "superseded") {
        changed = true;
        scheduleRuns = scheduleRuns.map((r, i) =>
          i === idx
            ? {
                ...r,
                outcome: run.state,
                ...(run.reasonCode !== undefined ? { reasonCode: run.reasonCode } : {}),
                ...(run.reason !== undefined ? { reason: run.reason } : {}),
                ...(run.failureKind !== undefined ? { failureKind: run.failureKind } : {}),
                ...(run.publishedUrl !== undefined ? { publishedUrl: run.publishedUrl } : {}),
                attempts: run.attempts,
              }
            : r,
        );
      }
    }
    return ev;
  });
  if (!changed) return { calendar, changed: false };
  return {
    calendar: {
      ...calendar,
      events,
      ...(scheduleRuns !== undefined ? { scheduleRuns: pruneScheduleRuns(scheduleRuns) } : {}),
    },
    changed: true,
  };
}

/** 重启水合时，把上次退出仍处于 running 的步骤改为失败并标记整体失败。 */
function finalizeInterruptedWorkflowRuns(
  workflows: WorkbenchStore["data"]["workflows"],
): WorkbenchStore["data"]["workflows"] {
  let changed = false;
  const nowIso = new Date().toISOString();
  const next = workflows.map((w) => {
    const rec = w.lastRunRecord;
    if (!rec) return w;
    const hasRunningStep = rec.steps.some((s) => s.status === "running");
    if (!hasRunningStep && rec.status !== "running") return w;
    changed = true;
    const steps = rec.steps.map((s) =>
      s.status === "running"
        ? {
            ...s,
            status: "failed" as const,
            error: "The app exited while running; this step did not finish",
            finishedAt: s.finishedAt ?? nowIso,
          }
        : s,
    );
    return {
      ...w,
      lastRunRecord: {
        ...rec,
        status: "failed" as const,
        finishedAt: rec.finishedAt ?? nowIso,
        steps,
      },
    };
  });
  return changed ? next : workflows;
}

/// CV-75：原型 addDaysIso()（calendar/autoSlot 的 nextOpen 用，纯日期算术）。
function addDaysIso(iso: string, days: number): string {
  const [y, m, d] = String(iso || "").split("-").map(Number);
  const dt = new Date(y || 1970, (m || 1) - 1, (d || 1) + Number(days || 0));
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
}

/// CV-75：原型 sanitizeTimeHHMM()（与 dialogs/calendarDialog.tsx 同算法，状态层自带一份，
/// 避免 state 层反向依赖 dialog 组件）。
function sanitizeHHMM(raw: string, fallback = "18:00"): string {
  const match = String(raw || "").trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return fallback;
  const h = Math.min(23, Math.max(0, Number(match[1])));
  const min = Math.min(59, Math.max(0, Number(match[2])));
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

export function workbenchReducer(store: WorkbenchStore, action: WorkbenchAction): WorkbenchStore {
  switch (action.type) {
    // ------------------------------------------------------------------
    // 导航与外壳（不入栈：spec §6 第 2 条）
    // ------------------------------------------------------------------
    case "nav/set": {
      if (action.nav === store.data.activeNav && action.nav !== "home") return store;
      // Victoria 2027-01-01: Home dialog is always blank. Returning Home
      // clears the active conversation and composer draft; the conversation
      // itself stays in its Project.
      if (action.nav === "home") {
        return {
          ...store,
          data: { ...store.data, activeNav: action.nav, activeThreadId: "", homeComposerDraft: "" },
          dirty: true,
        };
      }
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
      const targetWs = d.workspaces.find((ws) => ws.id === target.workspaceId);
      const targetPersonaId = target.personaId ?? targetWs?.personaId ?? d.activePersonaId;
      if (
        target.id === d.activeProjectId &&
        target.workspaceId === d.activeWorkspaceId &&
        targetPersonaId === d.activePersonaId &&
        !action.nav
      ) {
        return store;
      }
      // 参考开关项目：当前 studio 存回 studioByProject[旧]，再取出新项目 studio。
      const nextData = { ...d };
      const personaChanged = targetPersonaId !== d.activePersonaId;
      if (target.id !== d.activeProjectId) {
        nextData.studioByProject = saveStudioForActiveProject(d);
        nextData.studio = d.studioByProject[target.id] ?? createEmptyStudio();
        nextData.activeProjectId = target.id;
      }
      // INV-4：项目引用完整——工作区 / 人设 / 画板 / 线程随当前项目同步。
      nextData.activeWorkspaceId = target.workspaceId;
      nextData.activePersonaId = targetPersonaId;
      if (target.id !== d.activeProjectId) {
        if (target.boardId) nextData.canvas = { ...d.canvas, activeBoardId: target.boardId };
        if (target.threadId) nextData.activeThreadId = target.threadId;
      }
      if (action.nav) nextData.activeNav = action.nav;
      const synced = personaChanged ? syncStudioPlatforms(nextData) : nextData;
      const history = target.id !== d.activeProjectId ? pushHistory(store, "Switch project") : store;
      return { ...store, ...history, data: synced };
    }
    case "workspace/switch": {
      const d = store.data;
      const target = d.workspaces.find((ws) => ws.id === action.workspaceId);
      if (!target) {
        warnInvalid(`workspace/switch: unknown workspaceId "${action.workspaceId}"`);
        return store;
      }
      const mappedPersonaId =
        target.personaId ??
        d.personas.find((p) => p.workspaceId === target.id)?.id ??
        d.projects.find((p) => p.workspaceId === target.id && p.personaId)?.personaId ??
        d.activePersonaId;
      const currentPrj = d.projects.find((p) => p.id === d.activeProjectId);
      const currentAligned =
        currentPrj &&
        currentPrj.workspaceId === target.id &&
        (!currentPrj.personaId || currentPrj.personaId === mappedPersonaId);
      if (
        target.id === d.activeWorkspaceId &&
        mappedPersonaId === d.activePersonaId &&
        currentAligned
      ) {
        return store;
      }
      const personaChanged = mappedPersonaId !== d.activePersonaId;
      let nextData = { ...d, activeWorkspaceId: target.id, activePersonaId: mappedPersonaId };
      // 方向 B：切 Space 同步切 Persona 及该项目空间下的首项目。
      const first =
        d.projects.find((p) => p.workspaceId === target.id && (!p.personaId || p.personaId === mappedPersonaId)) ??
        d.projects.find((p) => p.workspaceId === target.id);
      if (first && first.id !== d.activeProjectId) {
        nextData.studioByProject = saveStudioForActiveProject(d);
        nextData.studio = d.studioByProject[first.id] ?? createEmptyStudio();
        nextData.activeProjectId = first.id;
        if (first.boardId) nextData.canvas = { ...d.canvas, activeBoardId: first.boardId };
        if (first.threadId) nextData.activeThreadId = first.threadId;
      } else if (!first) {
        nextData.studioByProject = saveStudioForActiveProject(d);
        nextData.studio = createEmptyStudio();
        nextData.activeProjectId = "";
      }
      return { ...store, data: personaChanged ? syncStudioPlatforms(nextData) : nextData, dirty: true };
    }
    case "persona/setActive": {
      const d = store.data;
      const target = d.personas.find((p) => p.id === action.personaId);
      if (!target) {
        warnInvalid(`persona/setActive: unknown personaId "${action.personaId}"`);
        return store;
      }
      const targetWorkspaceId =
        target.workspaceId ??
        d.workspaces.find((ws) => ws.personaId === target.id)?.id ??
        d.projects.find((p) => p.personaId === target.id)?.workspaceId ??
        d.activeWorkspaceId;
      const currentPrj = d.projects.find((p) => p.id === d.activeProjectId);
      const belongs =
        currentPrj &&
        currentPrj.workspaceId === targetWorkspaceId &&
        (!currentPrj.personaId || currentPrj.personaId === target.id);
      if (target.id === d.activePersonaId && targetWorkspaceId === d.activeWorkspaceId && belongs) {
        return store;
      }
      // 方向 A：切 Persona 同步切 active Space (workspace) 与对应 Projects。
      let nextData = { ...d, activePersonaId: target.id, activeWorkspaceId: targetWorkspaceId };
      if (!belongs) {
        const nextPrj =
          d.projects.find((p) => p.workspaceId === targetWorkspaceId && (!p.personaId || p.personaId === target.id)) ??
          d.projects.find((p) => p.personaId === target.id) ??
          d.projects.find((p) => p.workspaceId === targetWorkspaceId);
        if (nextPrj && nextPrj.id !== d.activeProjectId) {
          nextData.studioByProject = saveStudioForActiveProject(d);
          nextData.studio = d.studioByProject[nextPrj.id] ?? createEmptyStudio();
          nextData.activeProjectId = nextPrj.id;
          if (nextPrj.boardId) nextData.canvas = { ...d.canvas, activeBoardId: nextPrj.boardId };
          if (nextPrj.threadId) nextData.activeThreadId = nextPrj.threadId;
        } else if (!nextPrj) {
          nextData.studioByProject = saveStudioForActiveProject(d);
          nextData.studio = createEmptyStudio();
          nextData.activeProjectId = "";
        }
      }
      // D-5 按选项 A 执行，待 Victoria 裁定：实质变更补 dirty:true（对齐 CV-71 Z03）。
      return { ...store, data: syncStudioPlatforms(nextData), dirty: true };
    }

    // ------------------------------------------------------------------
    // CV-48 侧栏底部四块（F01 F13–F18 F24 F25 F05 F06）
    // 参考侧：workspace/project 增删改名不入撤销栈（原型 pushUndoSnapshot
    // 只用于 Canvas/Studio/Library），notifications 与 settings 也不入栈。
    // ------------------------------------------------------------------
    case "workspace/create": {
      const name = action.name.trim();
      if (!name) return store;
      const wsId = `ws-${Date.now()}`;
      const workspace = {
        id: wsId,
        personaId: store.data.activePersonaId,
        name,
        initial: name[0].toUpperCase(),
        kind: "Team",
        // 与 mock 数据同约定（bridge-contract.draft.ts 的 inviteCode 无 scheme；
        // ui.test 禁止 src/** 出现 http(s) 字面量），仅展示用，不做真实请求。
        inviteCode: `crevv.studio/invite/${wsId.slice(-5)}`,
        members: [{ name: action.ownerName, email: action.ownerEmail, role: "Owner" }],
      };
      const adoptOrphans = store.data.workspaces.length === 0;
      const projects = adoptOrphans
        ? store.data.projects.map((p) => (p.workspaceId ? p : { ...p, workspaceId: wsId }))
        : store.data.projects;
      const chatThreads = adoptOrphans
        ? store.data.chatThreads.map((t) => (t.workspaceId ? t : { ...t, workspaceId: wsId }))
        : store.data.chatThreads;
      const boards = adoptOrphans
        ? store.data.canvas.boards.map((b) => (b.workspaceId ? b : { ...b, workspaceId: wsId }))
        : store.data.canvas.boards;
      return {
        ...store,
        data: {
          ...store.data,
          workspaces: [...store.data.workspaces, workspace],
          activeWorkspaceId: wsId,
          projects,
          chatThreads,
          canvas: adoptOrphans ? { ...store.data.canvas, boards } : store.data.canvas,
        },
      };
    }
    case "project/create": {
      const name = action.name.trim();
      if (!name) return store;
      const ts = Date.now();
      const prjId = `prj-${ts}`;
      const workspaceId = store.data.activeWorkspaceId;
      const threadId = `th-${ts}`;
      const boardId = `brd-${ts}`;
      const project = {
        id: prjId,
        workspaceId,
        personaId: store.data.activePersonaId,
        name,
        icon: "edit",
        updated: "Just now",
        threadId,
        boardId,
        habit: "text-pics",
        brief: `Project workspace for ${name}`,
      };
      const thread = { id: threadId, workspaceId, title: name, updated: "Just now", messages: [] };
      const board = {
        id: boardId,
        workspaceId,
        name: `${name} Board`,
        panX: 40,
        panY: 40,
        zoom: 0.92,
        tool: "select",
        snapToGrid: true,
        nodes: [],
        wires: [],
        frames: [],
        selectedNodeIds: [],
      };
      const savedStudios = saveStudioForActiveProject(store.data);
      const freshStudio = createEmptyStudio();
      return {
        ...store,
        data: {
          ...store.data,
          projects: [project, ...store.data.projects],
          chatThreads: [thread, ...store.data.chatThreads],
          // F18：新建项目带的新画板必须成为当前画板（对照原型 L3848）。
          canvas: { ...store.data.canvas, boards: [board, ...store.data.canvas.boards], activeBoardId: boardId },
          studio: freshStudio,
          studioByProject: savedStudios,
          activeThreadId: threadId,
          activeProjectId: prjId,
          activeNav: "project",
        },
      };
    }
    case "project/rename": {
      const index = store.data.projects.findIndex((p) => p.id === action.projectId);
      if (index < 0) {
        warnInvalid(`project/rename: unknown projectId "${action.projectId}"`);
        return store;
      }
      // 参考：input handler 用 `p.name = t.value || p.name`——空值保留旧名。
      const nextName = action.name || store.data.projects[index].name;
      if (store.data.projects[index].name === nextName) return store;
      const projects = [...store.data.projects];
      projects[index] = { ...projects[index], name: nextName };
      // CV-74 任务1（INV-14）：实质变更补 dirty:true（不改 Save Draft 按钮触发）。
      return { ...store, data: { ...store.data, projects }, dirty: true };
    }
    case "project/delete": {
      const d = store.data;
      const target = d.projects.find((p) => p.id === action.projectId);
      if (!target) {
        warnInvalid(`project/delete: unknown projectId "${action.projectId}"`);
        return store;
      }
      const projects = d.projects.filter((p) => p.id !== action.projectId);
      const studioByProject = { ...d.studioByProject };
      delete studioByProject[action.projectId];
      // Cascade clean all references across the entire workbench.
      const threadStillUsed = target.threadId && projects.some((p) => p.threadId === target.threadId);
      const chatThreads = target.threadId && !threadStillUsed
        ? d.chatThreads.filter((t) => t.id !== target.threadId)
        : d.chatThreads;
      const boardStillUsed = target.boardId && projects.some((p) => p.boardId === target.boardId);
      const boards = target.boardId && !boardStillUsed
        ? d.canvas.boards.filter((b) => b.id !== target.boardId)
        : d.canvas.boards;
      const removedEventIds = new Set(
        d.calendar.events.filter((ev) => ev.projectId === action.projectId).map((ev) => ev.id),
      );
      if (d.calendar.events.some((ev) => ev.projectId === action.projectId && isScheduleRunLocked(ev.scheduleRun))) {
        return withBlockedScheduleToast(store);
      }
      const events = d.calendar.events.filter((ev) => ev.projectId !== action.projectId);
      const scheduleRuns = markScheduleRunsDeleted(d.calendar.scheduleRuns, removedEventIds);
      const removedAssetIds = new Set(
        d.library.filter((a) => a.projectId === action.projectId).map((a) => a.id),
      );
      const library = d.library.filter((a) => a.projectId !== action.projectId);
      const librarySelectedIds = d.librarySelectedIds.filter((id) => !removedAssetIds.has(id));
      const libraryProjectFilter = d.libraryProjectFilter === action.projectId ? "all" : d.libraryProjectFilter;
      const workflows = d.workflows.map((wf) => {
        if (!wf.lastRunReceipt) return wf;
        if (removedEventIds.has(wf.lastRunReceipt.eventId) || removedAssetIds.has(wf.lastRunReceipt.assetId)) {
          return { ...wf, lastRunReceipt: undefined };
        }
        return wf;
      });
      const affectedPlanIds = new Set(
        d.calendar.events
          .filter((ev) => removedEventIds.has(ev.id) && ev.planId)
          .map((ev) => ev.planId as string),
      );
      const plans = recomputeAffectedPlans(d.plans, events, affectedPlanIds);
      let activeBoardId = d.canvas.activeBoardId;
      if (target.boardId && activeBoardId === target.boardId && !boardStillUsed) {
        activeBoardId = boards[0]?.id ?? "";
      }
      let activeThreadId = d.activeThreadId;
      if (target.threadId && activeThreadId === target.threadId && !threadStillUsed) {
        activeThreadId = chatThreads[0]?.id ?? "";
      }
      let nextData = {
        ...d,
        projects,
        studioByProject,
        chatThreads,
        canvas: { ...d.canvas, boards, activeBoardId },
        calendar: {
          ...d.calendar,
          events,
          ...(scheduleRuns !== undefined ? { scheduleRuns } : {}),
        },
        library,
        librarySelectedIds,
        libraryProjectFilter,
        workflows,
        plans,
        activeThreadId,
      };
      if (d.activeProjectId === action.projectId) {
        const fallback =
          projects.find((p) => p.workspaceId === target.workspaceId && (!p.personaId || p.personaId === d.activePersonaId)) ??
          projects.find((p) => p.workspaceId === target.workspaceId) ??
          projects.find((p) => !p.personaId || p.personaId === d.activePersonaId) ??
          projects[0];
        if (fallback) {
          const fallbackWs = d.workspaces.find((ws) => ws.id === fallback.workspaceId);
          const fallbackPersonaId = fallback.personaId ?? fallbackWs?.personaId ?? d.activePersonaId;
          nextData = {
            ...nextData,
            studio: nextData.studioByProject[fallback.id] ?? createEmptyStudio(),
            activeProjectId: fallback.id,
            activeNav: "project",
            activeWorkspaceId: fallback.workspaceId,
            activePersonaId: fallbackPersonaId,
          };
          if (fallback.boardId && boards.some((b) => b.id === fallback.boardId)) {
            nextData.canvas = { ...nextData.canvas, activeBoardId: fallback.boardId };
          }
          if (fallback.threadId && chatThreads.some((t) => t.id === fallback.threadId)) {
            nextData.activeThreadId = fallback.threadId;
          }
          if (fallbackPersonaId !== d.activePersonaId) {
            nextData = syncStudioPlatforms(nextData);
          }
        } else {
          nextData = {
            ...nextData,
            studio: createEmptyStudio(),
            activeProjectId: "",
          };
        }
      }
      return { ...store, data: nextData, dirty: true };
    }
    case "workspace/invite": {
      const email = action.email.trim();
      if (!email) return store;
      const index = store.data.workspaces.findIndex((ws) => ws.id === action.workspaceId);
      if (index < 0) {
        warnInvalid(`workspace/invite: unknown workspaceId "${action.workspaceId}"`);
        return store;
      }
      const ws = store.data.workspaces[index];
      const member = { name: email.split("@")[0] || email, email, role: "Editor" };
      const workspaces = [...store.data.workspaces];
      workspaces[index] = { ...ws, members: [...ws.members, member] };
      return { ...store, data: { ...store.data, workspaces } };
    }
    case "notification/read": {
      const target = store.data.notifications.find((n) => n.id === action.id);
      if (!target || !target.unread) return store;
      return {
        ...store,
        data: {
          ...store.data,
          notifications: store.data.notifications.map((n) => (n.id === action.id ? { ...n, unread: false } : n)),
        },
      };
    }
    case "notification/readAll": {
      if (!store.data.notifications.some((n) => n.unread)) return store;
      return {
        ...store,
        data: {
          ...store.data,
          notifications: store.data.notifications.map((n) => ({ ...n, unread: false })),
        },
      };
    }
    case "settings/setDensity": {
      if (store.data.settings.general.density === action.density) return store;
      return {
        ...store,
        data: {
          ...store.data,
          settings: { ...store.data.settings, general: { ...store.data.settings.general, density: action.density } },
        },
      };
    }
    case "settings/toggleAutoSave":
      return {
        ...store,
        data: {
          ...store.data,
          settings: {
            ...store.data.settings,
            general: { ...store.data.settings.general, autoSave: !store.data.settings.general.autoSave },
          },
        },
      };

    // ------------------------------------------------------------------
    // Home（H06 H13；入栈范围不含 Home 草稿——spec §6 第 1 条清单无 Home）
    // ------------------------------------------------------------------
    // D-5 按选项 A 执行，待 Victoria 裁定：以下 Home 实质变更分支补 dirty:true；
    // 无变化分支返回原 store 引用（INV-73-06 no-op 精确）。
    case "home/setComposerDraft":
      if (store.data.homeComposerDraft === action.text) return store;
      return { ...store, data: { ...store.data, homeComposerDraft: action.text }, dirty: true };
    case "home/setIntent":
      if (store.data.homeComposerIntent === action.intent) return store;
      return { ...store, data: { ...store.data, homeComposerIntent: action.intent }, dirty: true };
    case "home/selectThread": {
      const target = store.data.chatThreads.find((t) => t.id === action.threadId);
      if (!target) {
        warnInvalid(`home/selectThread: unknown threadId "${action.threadId}"`);
        return store;
      }
      if (target.id === store.data.activeThreadId) return store;
      return { ...store, data: { ...store.data, activeThreadId: target.id }, dirty: true };
    }

    // ------------------------------------------------------------------
    // Studio（H11 P07 P08 T06）
    // ------------------------------------------------------------------
    case "studio/setMode": {
      const nextData = { ...store.data };
      const studio = { ...nextData.studio, mode: action.mode };
      if (action.rightTab) studio.rightTab = action.rightTab;
      nextData.studio = studio;
      // D-5 按选项 A 执行，待 Victoria 裁定：Studio 模式实质变更补 dirty:true。
      const history = pushHistory(store, "Studio mode");
      return { ...store, ...history, data: nextData, dirty: true };
    }
    case "studio/setRightTab": {
      if (store.data.studio.rightTab === action.tab) return store;
      // D-5 按选项 A 执行，待 Victoria 裁定：补 dirty:true。
      return { ...store, data: { ...store.data, studio: { ...store.data.studio, rightTab: action.tab } }, dirty: true };
    }
    case "studio/setGenPrompt": {
      type GenPrompts = NonNullable<WorkbenchStore["data"]["studio"]["genPrompts"]>;
      const base: GenPrompts = store.data.studio.genPrompts ?? { write: "", picture: "", video: "", audio: "", music: "" };
      const prompts = { ...base } as GenPrompts & Record<string, string>;
      if (prompts[action.mode] === action.text) return store;
      prompts[action.mode] = action.text;
      // CV-74 任务10（INV-14）：实质变更补 dirty:true。
      return { ...store, data: { ...store.data, studio: { ...store.data.studio, genPrompts: prompts } }, dirty: true };
    }
    case "studio/setContent": {
      const studio = { ...store.data.studio, title: action.title, body: action.body };
      return { ...store, data: { ...store.data, studio } };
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
      // Security: never allow API keys, passphrases, or tokens into Redux/store state.
      const forbiddenKeys = new Set(["secret", "apikey", "passphrase", "token", "credential"]);
      const safePatch: Record<string, string> = {};
      for (const [k, v] of Object.entries(action.patch ?? {})) {
        if (!forbiddenKeys.has(k.toLowerCase())) safePatch[k] = v;
      }
      const apiKeys = (store.data.settings.apiKeys ?? []).map((k) =>
        k.id === action.providerId ? { ...k, ...(safePatch as Partial<typeof k>) } : k,
      );
      const providerDrafts = {
        ...((store.data.settings as SettingsStateLike).providerDrafts ?? {}),
        [action.providerId]: {
          ...(((store.data.settings as SettingsStateLike).providerDrafts ?? {})[action.providerId] ?? {}),
          ...safePatch,
        },
      };
      return {
        ...store,
        data: { ...store.data, settings: { ...store.data.settings, apiKeys, providerDrafts } as WorkbenchStore["data"]["settings"] },
      };
    }

    // ------------------------------------------------------------------
    // UI 临时态（不入栈）
    // ------------------------------------------------------------------
    case "ui/openDialog":
      // 打开任何弹窗时先关账户浮层（参考所有入口先 accountFlyoutOpen=false），
      // 避免浮层与 top-layer modal 同时存在造成弹层重叠。
      return {
        ...store,
        ui: {
          ...store.ui,
          openDialog: action.id,
          dialogPayload: action.payload ?? null,
          accountFlyoutOpen: false,
        },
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
    case "ui/setMobileNav":
      return { ...store, ui: { ...store.ui, mobileNavOpen: action.open } };

    // ------------------------------------------------------------------
    // CV-49 其余弹窗（SPEC-DESKTOP-DIALOGS-001）
    // 忠于原型：仅 asset/delete 入撤销栈（L8917），其余不入栈。
    // ------------------------------------------------------------------
    case "persona/upsert": {
      const p = action.persona;
      if (!p || !p.id || !p.name.trim()) {
        warnInvalid("persona/upsert: missing id or empty name");
        return store;
      }
      if (action.isNew) {
        if (store.data.personas.some((x) => x.id === p.id)) {
          warnInvalid(`persona/upsert: duplicate id "${p.id}"`);
          return store;
        }
        const newPersona = {
          ...p,
          workspaceId: (p as { workspaceId?: string }).workspaceId ?? store.data.activeWorkspaceId,
        };
        const data = { ...store.data, personas: [...store.data.personas, newPersona], activePersonaId: newPersona.id };
        // D-5 按选项 A 执行，待 Victoria 裁定：补 dirty:true。
        return { ...store, data: syncStudioPlatforms(data), dirty: true };
      }
      if (!store.data.personas.some((x) => x.id === p.id)) {
        warnInvalid(`persona/upsert: unknown id "${p.id}"`);
        return store;
      }
      const personas = store.data.personas.map((x) => (x.id === p.id ? p : x));
      // D-5 按选项 A 执行，待 Victoria 裁定：补 dirty:true。
      return { ...store, data: syncStudioPlatforms({ ...store.data, personas }), dirty: true };
    }
    case "persona/delete": {
      if (store.data.personas.length <= 1) return store;
      if (!store.data.personas.some((x) => x.id === action.personaId)) {
        warnInvalid(`persona/delete: unknown id "${action.personaId}"`);
        return store;
      }
      const personas = store.data.personas.filter((x) => x.id !== action.personaId);
      const activePersonaId = store.data.activePersonaId === action.personaId ? action.fallbackId : store.data.activePersonaId;
      // D-5 按选项 A 执行，待 Victoria 裁定：补 dirty:true。
      return { ...store, data: syncStudioPlatforms({ ...store.data, personas, activePersonaId }), dirty: true };
    }
    case "calendar/upsertEvent": {
      const ev = action.event as CalendarEventWithDraft;
      if (!ev || !ev.id || !ev.title.trim()) {
        warnInvalid("calendar/upsertEvent: missing id or empty title");
        return store;
      }
      const prev = store.data.calendar.events.find((x) => x.id === ev.id);
      const exists = Boolean(prev);
      let scheduleRuns = store.data.calendar.scheduleRuns;
      let nextEv: CalendarEventWithDraft = ev;
      if (prev?.scheduleRun) {
        const scheduleChanged = hasScheduleAffectingChange(prev, ev);
        if (scheduleChanged) {
          if (isScheduleRunLocked(prev.scheduleRun)) {
            return withBlockedScheduleToast(store);
          }
          scheduleRuns = markScheduleRunSuperseded(scheduleRuns, prev.scheduleRun, new Date().toISOString());
          const { scheduleRun: _dropped, ...clean } = ev;
          nextEv = clean;
        } else {
          // Preserve scheduleRun on non-schedule edits even if caller rebuilt the event object.
          nextEv = { ...ev, scheduleRun: prev.scheduleRun };
        }
      } else if (!exists && ev.scheduleRun) {
        const { scheduleRun: _dropped, ...clean } = ev;
        nextEv = clean;
      }
      let events = exists
        ? store.data.calendar.events.map((x) => (x.id === nextEv.id ? nextEv : x))
        : [nextEv, ...store.data.calendar.events];
      let library = store.data.library;
      // 原型 L9068–L9086：新建事件生成 Library 素材回填 assetIds；
      // 编辑事件同步其 write 素材（title/body/tags/updated），无关联 write 素材则补建。
      const writeTags = nextEv.hashtags.map((h) => h.replace(/^#/, ""));
      if (!exists && action.createLibraryAsset) {
        // 新建：补建素材并回填到本次事件（不得写 events[0]，编辑时索引 0 未必是目标事件）。
        const asset: LibraryAssetT = {
          id: action.newAssetId ?? `lib-${nextEv.id}`, projectId: nextEv.projectId, type: "write", title: nextEv.title,
          body: nextEv.body, tags: writeTags, author: "Local user",
          updated: "Just now", pinned: false, imageSrc: "", w: 0, h: 0, alt: "", origin: "creator",
        };
        library = [asset, ...library];
        events = events.map((x) => (x.id === nextEv.id ? { ...x, assetIds: [asset.id] } : x));
      } else if (exists && nextEv.assetIds.length) {
        // 编辑：优先同步调用方指定的 write 素材；否则在 assetIds 中找第一份 write 素材。
        const linked = store.data.library.find(
          (x) => x.id === action.linkedAssetId && nextEv.assetIds.includes(x.id) && x.type === "write",
        ) ?? store.data.library.find((x) => nextEv.assetIds.includes(x.id) && x.type === "write");
        if (linked) {
          library = library.map((x) =>
            x.id === linked.id ? { ...x, title: nextEv.title, body: nextEv.body, tags: writeTags, updated: "Just now" } : x,
          );
        } else if (action.newAssetId) {
          const asset: LibraryAssetT = {
            id: action.newAssetId, projectId: nextEv.projectId, type: "write", title: nextEv.title,
            body: nextEv.body, tags: writeTags, author: "Local user",
            updated: "Just now", pinned: false, imageSrc: "", w: 0, h: 0, alt: "", origin: "creator",
          };
          library = [asset, ...library];
          events = events.map((x) => (x.id === nextEv.id ? { ...x, assetIds: [...x.assetIds, asset.id] } : x));
        }
      }
      const affectedPlanIds = new Set<string>();
      if (prev?.planId) affectedPlanIds.add(prev.planId);
      if (nextEv.planId) affectedPlanIds.add(nextEv.planId);
      const plans = recomputeAffectedPlans(store.data.plans, events, affectedPlanIds);
      return {
        ...store,
        data: {
          ...store.data,
          plans,
          calendar: {
            ...store.data.calendar,
            events,
            ...(scheduleRuns !== undefined ? { scheduleRuns } : {}),
          },
          library,
        },
        dirty: true,
      };
    }
    case "calendar/deleteEvent": {
      const removed = store.data.calendar.events.find((x) => x.id === action.eventId);
      if (!removed) {
        warnInvalid(`calendar/deleteEvent: unknown id "${action.eventId}"`);
        return store;
      }
      if (isScheduleRunLocked(removed.scheduleRun)) {
        return withBlockedScheduleToast(store);
      }
      const events = store.data.calendar.events.filter((x) => x.id !== action.eventId);
      const scheduleRuns = markScheduleRunsDeleted(store.data.calendar.scheduleRuns, new Set([action.eventId]));
      const workflows = store.data.workflows.map((wf) =>
        wf.lastRunReceipt?.eventId === action.eventId ? { ...wf, lastRunReceipt: undefined } : wf,
      );
      const affectedPlanIds = new Set<string>();
      if (removed.planId) affectedPlanIds.add(removed.planId);
      const plans = recomputeAffectedPlans(store.data.plans, events, affectedPlanIds);
      // CV-75 INV-75-03：删除是实质变更，补 dirty:true（既有 filter 语义不变）。
      return {
        ...store,
        data: {
          ...store.data,
          calendar: {
            ...store.data.calendar,
            events,
            ...(scheduleRuns !== undefined ? { scheduleRuns } : {}),
          },
          workflows,
          plans,
        },
        dirty: true,
      };
    }
    case "asset/create": {
      const a = action.asset;
      if (!a || !a.id || !a.title.trim()) {
        warnInvalid("asset/create: missing id or empty title");
        return store;
      }
      if (store.data.library.some((x) => x.id === a.id)) {
        warnInvalid(`asset/create: duplicate id "${a.id}"`);
        return store;
      }
      // CV-75 INV-75-03：新增素材置 dirty:true（no-op 分支上面已提前返回）。
      return { ...store, data: { ...store.data, library: [a, ...store.data.library] }, dirty: true };
    }
    case "asset/update": {
      if (!store.data.library.some((x) => x.id === action.assetId)) {
        warnInvalid(`asset/update: unknown id "${action.assetId}"`);
        return store;
      }
      const library = store.data.library.map((x) => (x.id === action.assetId ? { ...x, ...action.patch } : x));
      // CV-75 INV-75-03：更新素材置 dirty:true。
      return { ...store, data: { ...store.data, library }, dirty: true };
    }
    case "asset/duplicate": {
      const src = store.data.library.find((x) => x.id === action.assetId);
      if (!src) {
        warnInvalid(`asset/duplicate: unknown id "${action.assetId}"`);
        return store;
      }
      if (store.data.library.some((x) => x.id === action.newId)) {
        warnInvalid(`asset/duplicate: duplicate newId "${action.newId}"`);
        return store;
      }
      const copy: LibraryAssetT = { ...src, id: action.newId, title: `${src.title} (Copy)` };
      // CV-75 INV-75-03：复制素材置 dirty:true（原型不入撤销栈，保持）。
      return { ...store, data: { ...store.data, library: [copy, ...store.data.library] }, dirty: true };
    }
    case "asset/delete": {
      if (!store.data.library.some((x) => x.id === action.assetId)) {
        warnInvalid(`asset/delete: unknown id "${action.assetId}"`);
        return store;
      }
      const library = store.data.library.filter((x) => x.id !== action.assetId);
      const librarySelectedIds = store.data.librarySelectedIds.filter((id) => id !== action.assetId);
      const history = pushHistory(store, "Delete asset");
      // CV-75 INV-75-03：删除素材置 dirty:true（pushHistory 已保留）。
      return { ...store, ...history, data: { ...store.data, library, librarySelectedIds }, dirty: true };
    }
    case "asset/attachToChat": {
      if (!store.data.library.some((x) => x.id === action.assetId)) {
        warnInvalid(`asset/attachToChat: unknown id "${action.assetId}"`);
        return store;
      }
      if (store.data.chatAttachedIds.includes(action.assetId)) return store;
      return { ...store, data: { ...store.data, chatAttachedIds: [...store.data.chatAttachedIds, action.assetId] } };
    }
    case "asset/toStudio": {
      const asset = store.data.library.find((x) => x.id === action.assetId);
      if (!asset) {
        warnInvalid(`asset/toStudio: unknown id "${action.assetId}"`);
        return store;
      }
      const studio = { ...store.data.studio };
      if (action.slot === "pic") {
        const frame: StudioPictureFrameT = {
          id: `frame-${asset.id}`, libId: asset.id, title: asset.title,
          imageSrc: asset.imageSrc || "", w: asset.w || 900, h: asset.h || 600,
          ratio: "16 / 10", grade: "neutral", brightness: 0, contrast: 0, overlayOn: false,
          overlayText: "", alt: asset.alt || "", note: "",
        };
        studio.pictureGallery = [frame, ...studio.pictureGallery.filter((f) => f.libId !== asset.id)];
      } else if (action.slot === "vid") {
        studio.videoId = asset.id;
      } else if (action.slot === "aud") {
        studio.audioId = asset.id;
        if (asset.body && !asset.body.startsWith("Imported ")) studio.audioTranscript = asset.body;
      } else {
        studio.musicId = asset.id;
        if (asset.body && !asset.body.startsWith("Imported ")) studio.musicPrompt = asset.body;
      }
      return { ...store, data: { ...store.data, studio }, dirty: true };
    }
    case "studio/setLayer": {
      if ((store.data.studio.bundleLayers[action.layer] ?? false) === action.value) return store;
      return {
        ...store,
        data: {
          ...store.data,
          studio: { ...store.data.studio, bundleLayers: { ...store.data.studio.bundleLayers, [action.layer]: action.value } },
        },
        dirty: true,
      };
    }
    case "canvas/addNodeFromAsset": {
      const asset = store.data.library.find((x) => x.id === action.assetId);
      const board = store.data.canvas.boards.find((b) => b.id === action.boardId);
      if (!asset || !board) {
        warnInvalid("canvas/addNodeFromAsset: unknown assetId or boardId");
        return store;
      }
      if ((board.nodes ?? []).some((n) => n.id === action.nodeId)) {
        warnInvalid(`canvas/addNodeFromAsset: duplicate nodeId "${action.nodeId}"`);
        return store;
      }
      const kind: CanvasNodeT["kind"] =
        asset.type === "picture" || asset.type === "video" || asset.type === "audio" || asset.type === "music" || asset.type === "memory"
          ? asset.type
          : "write";
      const node: CanvasNodeT = {
        id: action.nodeId, kind, title: asset.title, x: action.x, y: action.y,
        w: kind === "write" || kind === "video" ? 280 : 260,
        locked: false, version: "v1", body: asset.body, locks: [], assetId: asset.id,
      };
      const boards = store.data.canvas.boards.map((b) =>
        b.id === action.boardId
          ? { ...b, nodes: [...(b.nodes ?? []), node], selectedNodeIds: [node.id], selectedFrameId: "" }
          : b,
      );
      return {
        ...store,
        ...pushHistory(store, "Add asset node"),
        data: { ...store.data, canvas: { ...store.data.canvas, boards } },
        dirty: true,
      };
    }
    case "canvas/selectNodes": {
      const board = store.data.canvas.boards.find((b) => b.id === action.boardId);
      if (!board) {
        warnInvalid(`canvas/selectNodes: unknown boardId "${action.boardId}"`);
        return store;
      }
      const sameNodes = board.selectedNodeIds?.length === action.nodeIds.length
        && board.selectedNodeIds.every((id, i) => id === action.nodeIds[i]);
      const clearFrame = action.nodeIds.length > 0 && Boolean(board.selectedFrameId);
      if (sameNodes && !clearFrame) {
        return store;
      }
      const boards = store.data.canvas.boards.map((b) =>
        b.id === action.boardId
          ? { ...b, selectedNodeIds: [...action.nodeIds], ...(action.nodeIds.length > 0 ? { selectedFrameId: "" } : {}) }
          : b,
      );
      return { ...store, data: { ...store.data, canvas: { ...store.data.canvas, boards } } };
    }
    // ── CV-51 Canvas 手势写回（规格 §6.1 / §7；入栈规则见 actions.ts 注释） ──
    // 约定：视图层手势期间只改本地 ref + DOM transform，结束/DOM 落地时 dispatch
    // 一次；这里的 dx/dy 已由视图层按「屏幕位移 / zoom」换算成世界坐标增量。
    case "canvas/setViewport": {
      const board = store.data.canvas.boards.find((b) => b.id === action.boardId);
      if (!board) {
        warnInvalid(`canvas/setViewport: unknown boardId "${action.boardId}"`);
        return store;
      }
      if (![action.zoom, action.panX, action.panY].every(Number.isFinite)) {
        warnInvalid("canvas/setViewport: non-finite zoom/pan");
        return store;
      }
      // INV-1：越界值不得进入 store；视图层已 toFixed/clamp，这里再收敛一层。
      const zoom = Math.max(0.15, Math.min(2.5, action.zoom));
      const boards = store.data.canvas.boards.map((b) =>
        b.id === action.boardId ? { ...b, zoom, panX: action.panX, panY: action.panY } : b,
      );
      return { ...store, data: { ...store.data, canvas: { ...store.data.canvas, boards } } };
    }
    case "canvas/moveNodes": {
      const board = store.data.canvas.boards.find((b) => b.id === action.boardId);
      if (!board) {
        warnInvalid(`canvas/moveNodes: unknown boardId "${action.boardId}"`);
        return store;
      }
      if (!action.nodeIds.length || !Number.isFinite(action.dx) || !Number.isFinite(action.dy)) {
        return store;
      }
      const unknown = action.nodeIds.find((id) => !(board.nodes ?? []).some((n) => n.id === id));
      if (unknown) {
        warnInvalid(`canvas/moveNodes: unknown nodeId "${unknown}"`);
        return store;
      }
      const ids = new Set(action.nodeIds);
      const snap = board.snapToGrid;
      const round = (v: number) => (snap ? Math.round(v / 20) * 20 : Math.round(v));
      const nodes = (board.nodes ?? []).map((n) =>
        ids.has(n.id) && !n.locked ? { ...n, x: round(n.x + action.dx), y: round(n.y + action.dy) } : n,
      );
      const boards = store.data.canvas.boards.map((b) => (b.id === action.boardId ? { ...b, nodes } : b));
      return { ...store, data: { ...store.data, canvas: { ...store.data.canvas, boards } } };
    }
    case "canvas/addWire": {
      const board = store.data.canvas.boards.find((b) => b.id === action.boardId);
      if (!board) {
        warnInvalid(`canvas/addWire: unknown boardId "${action.boardId}"`);
        return store;
      }
      const nodes = board.nodes ?? [];
      const wires = board.wires ?? [];
      if (!action.from || !action.to || action.from === action.to
        || !nodes.some((n) => n.id === action.from) || !nodes.some((n) => n.id === action.to)) {
        warnInvalid("canvas/addWire: invalid from/to (self-loop or unknown node)");
        return store;
      }
      // INV-14：同向重复不新增；wireId 也由调用方生成，重复 id 视作非法。
      if (wires.some((w) => w.from === action.from && w.to === action.to)) return store;
      if (!action.wireId || wires.some((w) => w.id === action.wireId)) {
        warnInvalid(`canvas/addWire: duplicate/empty wireId "${action.wireId}"`);
        return store;
      }
      // Reject multi-node cycles on connection.
      if (wouldCreateCycle(wires, action.from, action.to)) {
        warnInvalid(`canvas/addWire: cycle detected (${action.from} -> ${action.to})`);
        return {
          ...store,
          ui: { ...store.ui, toast: { id: (store.ui.toast?.id ?? 0) + 1, text: "Cannot connect: this wire would create a cycle" } },
        };
      }
      const nextWires = [...wires, { id: action.wireId, from: action.from, to: action.to }];
      const boards = store.data.canvas.boards.map((b) => (b.id === action.boardId ? { ...b, wires: nextWires } : b));
      // AC-23 / INV-14：wire 按原型 pushHistory 进撤销栈。
      return { ...store, ...pushHistory(store, "Wire Canvas nodes"), data: { ...store.data, canvas: { ...store.data.canvas, boards } } };
    }
    case "canvas/moveFrame": {
      const board = store.data.canvas.boards.find((b) => b.id === action.boardId);
      if (!board) {
        warnInvalid(`canvas/moveFrame: unknown boardId "${action.boardId}"`);
        return store;
      }
      if (!Number.isFinite(action.dx) || !Number.isFinite(action.dy)) return store;
      const frame = (board.frames ?? []).find((f) => f.id === action.frameId);
      if (!frame) {
        warnInvalid(`canvas/moveFrame: unknown frameId "${action.frameId}"`);
        return store;
      }
      const dx = Math.round(action.dx), dy = Math.round(action.dy);
      // 原型 :7722：只判断节点「原点」(n.x,n.y) 是否落在画板矩形内，不查整个包围盒。
      const insideOrigin = (n: CanvasNodeT) =>
        n.x >= frame.x && n.x <= frame.x + frame.w && n.y >= frame.y && n.y <= frame.y + frame.h;
      const nodes = (board.nodes ?? []).map((n) =>
        insideOrigin(n) ? { ...n, x: n.x + dx, y: n.y + dy } : n,
      );
      const frames = (board.frames ?? []).map((f) =>
        f.id === action.frameId ? { ...f, x: f.x + dx, y: f.y + dy } : f,
      );
      const boards = store.data.canvas.boards.map((b) => (b.id === action.boardId ? { ...b, nodes, frames } : b));
      return { ...store, data: { ...store.data, canvas: { ...store.data.canvas, boards } } };
    }
    case "canvas/resizeFrame": {
      const board = store.data.canvas.boards.find((b) => b.id === action.boardId);
      if (!board) {
        warnInvalid(`canvas/resizeFrame: unknown boardId "${action.boardId}"`);
        return store;
      }
      if (!Number.isFinite(action.w) || !Number.isFinite(action.h)) return store;
      if (!(board.frames ?? []).some((f) => f.id === action.frameId)) {
        warnInvalid(`canvas/resizeFrame: unknown frameId "${action.frameId}"`);
        return store;
      }
      // AC-25：下限 280/180，世界坐标尺寸；节点/zoom/pan 不变。
      const w = Math.max(280, Math.round(action.w)), h = Math.max(180, Math.round(action.h));
      const frames = (board.frames ?? []).map((f) => (f.id === action.frameId ? { ...f, w, h } : f));
      const boards = store.data.canvas.boards.map((b) => (b.id === action.boardId ? { ...b, frames } : b));
      return { ...store, data: { ...store.data, canvas: { ...store.data.canvas, boards } } };
    }
    case "canvas/createNode": {
      const board = store.data.canvas.boards.find((b) => b.id === action.boardId);
      if (!board) {
        warnInvalid(`canvas/createNode: unknown boardId "${action.boardId}"`);
        return store;
      }
      const node = action.node;
      if (!node?.id) {
        warnInvalid("canvas/createNode: missing node id");
        return store;
      }
      if ((board.nodes ?? []).some((n) => n.id === node.id)) {
        warnInvalid(`canvas/createNode: duplicate nodeId "${node.id}"`);
        return store;
      }
      const nodes = [...(board.nodes ?? []), node];
      const boards = store.data.canvas.boards.map((b) => (b.id === action.boardId ? { ...b, nodes } : b));
      // AC-22 / 原型 createCanvasNodeAt：建节点按 pushHistory 进撤销栈。
      // D-5 按选项 A 执行，待 Victoria 裁定：补 dirty:true。
      return { ...store, ...pushHistory(store, "Create canvas node"), data: { ...store.data, canvas: { ...store.data.canvas, boards } }, dirty: true };
    }
    case "canvas/updateNode": {
      const board = store.data.canvas.boards.find((b) => b.id === action.boardId);
      if (!board) {
        warnInvalid(`canvas/updateNode: unknown boardId "${action.boardId}"`);
        return store;
      }
      const existing = (board.nodes ?? []).find((n) => n.id === action.nodeId);
      if (!existing) {
        warnInvalid(`canvas/updateNode: unknown nodeId "${action.nodeId}"`);
        return store;
      }
      const nodes = (board.nodes ?? []).map((n) => (n.id === action.nodeId ? { ...n, ...action.patch } : n));
      const boards = store.data.canvas.boards.map((b) => (b.id === action.boardId ? { ...b, nodes } : b));
      return { ...store, data: { ...store.data, canvas: { ...store.data.canvas, boards } }, dirty: true };
    }
    case "chat/attachDraftId": {
      if (!action.messageId || !action.draftId) return store;
      const chatThreads = store.data.chatThreads.map((t) => ({
        ...t,
        messages: t.messages.map((m) => (m.id === action.messageId ? { ...m, draftId: action.draftId } : m)),
      }));
      return { ...store, data: { ...store.data, chatThreads }, dirty: true };
    }
    case "chat/updateMessage": {
      if (!action.messageId) return store;
      const chatThreads = store.data.chatThreads.map((t) => ({
        ...t,
        messages: t.messages.map((m) => (m.id === action.messageId ? { ...m, ...action.patch } : m)),
      }));
      return { ...store, data: { ...store.data, chatThreads }, dirty: true };
    }
    case "draft/clearDeleted": {
      if (!action.draftId) return store;
      const target = action.draftId;
      const clearStudio = (st: typeof store.data.studio) => {
        if (st.draftId !== target) return st;
        const { draftId: _drop, customTitle: _dropTitle, ...rest } = st;
        return { ...rest, body: "", title: "" };
      };
      const studio = clearStudio(store.data.studio);
      const studioByProject: typeof store.data.studioByProject = {};
      for (const [pid, st] of Object.entries(store.data.studioByProject ?? {})) {
        studioByProject[pid] = clearStudio(st);
      }
      const chatThreads = store.data.chatThreads.map((t) => ({
        ...t,
        messages: t.messages.map((m) => {
          if (m.draftId !== target) return m;
          const { draftId: _drop, form: _dropForm, artifacts: _dropArt, genStatus: _dropStatus, genError: _dropErr, ...rest } = m;
          return rest;
        }),
      }));
      const boards = store.data.canvas.boards.map((b) => ({
        ...b,
        nodes: (b.nodes ?? []).map((n) => {
          const nd = n as CanvasNodeWithDraft;
          if (nd.draftId !== target) return n;
          const { draftId: _drop, form: _dropForm, artifacts: _dropArt, ...rest } = nd;
          return rest;
        }),
      }));
      const removedEvents = store.data.calendar.events.filter(
        (ev) => ev.draftId === target && !isScheduleRunLocked(ev.scheduleRun),
      );
      const removedEventIds = new Set(removedEvents.map((ev) => ev.id));
      const events = removedEventIds.size
        ? store.data.calendar.events.filter((ev) => !removedEventIds.has(ev.id))
        : store.data.calendar.events;
      let scheduleRuns = store.data.calendar.scheduleRuns;
      if (removedEventIds.size > 0) {
        const nowIso = new Date().toISOString();
        for (const ev of removedEvents) {
          scheduleRuns = markScheduleRunSupersededIfNonTerminal(scheduleRuns, ev, nowIso);
        }
        scheduleRuns = markScheduleRunsDeleted(scheduleRuns, removedEventIds);
      }
      const affectedPlanIds = new Set(
        removedEvents.map((ev) => ev.planId).filter((id): id is string => Boolean(id)),
      );
      const plans = recomputeAffectedPlans(store.data.plans, events, affectedPlanIds);
      const workflows = store.data.workflows.map((wf) => {
        const clearedReceipt =
          wf.lastRunReceipt && removedEventIds.has(wf.lastRunReceipt.eventId)
            ? { lastRunReceipt: undefined }
            : null;
        if (!wf.lastRunRecord) return clearedReceipt ? { ...wf, ...clearedReceipt } : wf;
        const rec = wf.lastRunRecord;
        const nextSteps = rec.steps.map((sr) => {
          if (sr.draftId !== target) return sr;
          const { draftId: _drop, form: _dropForm, artifacts: _dropArt, ...rest } = sr;
          return rest;
        });
        const nextPending = rec.pendingPublish?.draftId === target ? null : rec.pendingPublish;
        return {
          ...wf,
          ...(clearedReceipt ?? {}),
          lastRunRecord: { ...rec, steps: nextSteps, pendingPublish: nextPending },
        };
      });
      return {
        ...store,
        data: {
          ...store.data,
          studio,
          studioByProject,
          chatThreads,
          canvas: { ...store.data.canvas, boards },
          calendar: {
            ...store.data.calendar,
            events,
            ...(scheduleRuns !== undefined ? { scheduleRuns } : {}),
          },
          plans,
          workflows,
        },
        dirty: true,
      };
    }
    case "workflow/promoteCanvas": {
      const wf = action.workflow;
      if (!wf || !wf.id || !wf.name.trim()) {
        warnInvalid("workflow/promoteCanvas: missing id or name");
        return store;
      }
      const board = store.data.canvas.boards.find((b) => b.id === action.sourceBoardId);
      if (!board) {
        warnInvalid(`workflow/promoteCanvas: unknown boardId "${action.sourceBoardId}"`);
        return store;
      }
      return {
        ...store,
        data: {
          ...store.data,
          workflows: [wf, ...store.data.workflows.filter((x) => x.id !== wf.id)],
          activeWorkflowId: wf.id,
          workflowRunStep: 0,
        },
        // D-5 按选项 A 执行，待 Victoria 裁定：补 dirty:true（M-73-H10 必红点）。
        dirty: true,
      };
    }
    case "workflow/create": {
      const wf = action.workflow;
      if (!wf || !wf.id || !wf.name.trim()) {
        warnInvalid("workflow/create: missing id or name");
        return store;
      }
      if (store.data.workflows.some((x) => x.id === wf.id)) {
        warnInvalid(`workflow/create: duplicate id "${wf.id}"`);
        return store;
      }
      return {
        ...store,
        data: {
          ...store.data,
          workflows: [wf, ...store.data.workflows],
          activeWorkflowId: wf.id,
        },
        dirty: true,
      };
    }
    case "community/remix": {
      const c = store.data.community.find((x) => x.id === action.communityId);
      if (!c) {
        warnInvalid(`community/remix: unknown id "${action.communityId}"`);
        return store;
      }
      const community = store.data.community.map((x) =>
        x.id === action.communityId ? { ...x, remixes: x.remixes + 1 } : x,
      );
      const kind: string = c.type === "video" || c.type === "music" || c.type === "picture" ? c.type : "write";
      const studio = {
        ...store.data.studio,
        mode: kind,
        title: c.sampleTitle || c.title,
        body: c.sampleBody || "",
        hashtags: (c as { hashtags?: string[] }).hashtags?.length
          ? [...(c as { hashtags?: string[] }).hashtags!]
          : store.data.studio.hashtags,
        selectedPlatforms: [...(c.platforms || store.data.studio.selectedPlatforms)],
      };
      // 原型 L9381 syncPictureToGallery：Remix 同步图库。id 确定性派生，
      // 与 asset/toStudio 的 frame-${asset.id} 同风格，reducer 不生成随机 id。
      const frame: StudioPictureFrameT = {
        id: `pg-${c.id}`, libId: "", title: c.title,
        imageSrc: c.imageSrc || "assets/stock/studio-picture.jpg",
        w: c.w || 1280, h: c.h || 1280,
        ratio: "16 / 10", grade: "none", brightness: 100, contrast: 100,
        overlayOn: false, overlayText: "", alt: c.title, note: c.sampleBody || "Synced visual",
      };
      studio.pictureGallery = [frame, ...studio.pictureGallery.filter((f) => f.id !== frame.id)];
      // CV-76 M04（D-3 A）：建真实副本写入 community[]（新 id 由调用方给定，内容复制自源）。
      const copyId = action.newId ?? `com-remix-${c.id}-${Date.now()}`;
      const copy: CommunityTemplateT = {
        ...c,
        id: copyId,
        title: `${c.title} (Remix)`,
        remixes: 0,
        saved: false,
        stack: [...(c.stack || [])],
        steps: [...(c.steps || [])],
        platforms: [...(c.platforms || [])],
      };
      const communityWithCopy = [copy, ...community];
      return { ...store, data: { ...store.data, community: communityWithCopy, studio }, dirty: true };
    }
    case "plugin/updateConfig": {
      if (!store.data.plugins.some((x) => x.id === action.pluginId)) {
        warnInvalid(`plugin/updateConfig: unknown id "${action.pluginId}"`);
        return store;
      }
      const target = store.data.plugins.find((x) => x.id === action.pluginId)!;
      if (target.keyId === action.keyId && target.modeRule === action.modeRule) return store;
      const plugins = store.data.plugins.map((x) =>
        x.id === action.pluginId ? { ...x, keyId: action.keyId, modeRule: action.modeRule } : x,
      );
      // CV-75 D25（D-5 选项 A 最小补丁）：写回置 dirty:true；同值 no-op 已在上方返回原引用。
      return { ...store, data: { ...store.data, plugins }, dirty: true };
    }
    case "plugin/setLastPing": {
      if (!store.data.plugins.some((x) => x.id === action.pluginId)) {
        warnInvalid(`plugin/setLastPing: unknown id "${action.pluginId}"`);
        return store;
      }
      const target = store.data.plugins.find((x) => x.id === action.pluginId)!;
      if (target.lastPing === action.lastPing) return store;
      const plugins = store.data.plugins.map((x) =>
        x.id === action.pluginId ? { ...x, lastPing: action.lastPing } : x,
      );
      // CV-75 D25（AC-75-D25-2）：原型 :9405-9406 写 p.lastPing = '<ms>ms · OK'；零网络。
      return { ...store, data: { ...store.data, plugins }, dirty: true };
    }
    case "plugin/uninstall": {
      if (!store.data.plugins.some((x) => x.id === action.pluginId)) {
        warnInvalid(`plugin/uninstall: unknown id "${action.pluginId}"`);
        return store;
      }
      const target = store.data.plugins.find((x) => x.id === action.pluginId)!;
      if (target.installed === false && target.enabled === false) return store;
      const plugins = store.data.plugins.map((x) =>
        x.id === action.pluginId ? { ...x, installed: false, enabled: false } : x,
      );
      // CV-75 D25（D-5 选项 A 最小补丁）：卸载置 dirty:true。
      return { ...store, data: { ...store.data, plugins }, dirty: true };
    }
    // CV-60：筛选/搜索只写 ui；Install / 启停写 plugins[]，与 CV-49 plugin action 一样不入撤销栈。
    case "plugins/setFilter":
      return { ...store, ui: { ...store.ui, pluginsFilter: action.filter } };
    case "plugins/setSearch":
      return { ...store, ui: { ...store.ui, pluginsSearch: action.text } };
    case "plugin/install": {
      if (!store.data.plugins.some((x) => x.id === action.pluginId)) {
        warnInvalid(`plugin/install: unknown id "${action.pluginId}"`);
        return store;
      }
      const plugins = store.data.plugins.map((x) =>
        x.id === action.pluginId ? { ...x, installed: true, enabled: true } : x,
      );
      return { ...store, data: { ...store.data, plugins } };
    }
    case "plugin/setEnabled": {
      if (!store.data.plugins.some((x) => x.id === action.pluginId)) {
        warnInvalid(`plugin/setEnabled: unknown id "${action.pluginId}"`);
        return store;
      }
      const plugins = store.data.plugins.map((x) =>
        x.id === action.pluginId ? { ...x, enabled: action.value } : x,
      );
      return { ...store, data: { ...store.data, plugins } };
    }
    case "plugin/ping": {
      if (!store.data.plugins.some((x) => x.id === action.pluginId)) {
        warnInvalid(`plugin/ping: unknown id "${action.pluginId}"`);
        return store;
      }
      const plugins = store.data.plugins.map((x) =>
        x.id === action.pluginId ? { ...x, lastPing: action.lastPing } : x,
      );
      return { ...store, data: { ...store.data, plugins }, dirty: true };
    }
    case "social/setAccount": {
      const persona = store.data.personas.find((p) => p.id === action.personaId);
      if (!persona) {
        if (action.syncStudio && (action.platformId === "bluesky" || action.platformId === "x")) {
          const cur = store.data.studio.selectedPlatforms;
          if (action.account.connected && !cur.includes(action.platformId)) {
            return {
              ...store,
              data: {
                ...store.data,
                studio: { ...store.data.studio, selectedPlatforms: [...cur, action.platformId] },
              },
            };
          }
          if (!action.account.connected && cur.includes(action.platformId)) {
            return {
              ...store,
              data: {
                ...store.data,
                studio: {
                  ...store.data.studio,
                  selectedPlatforms: cur.filter((pid) => pid !== action.platformId),
                },
              },
            };
          }
          return store;
        }
        warnInvalid(`social/setAccount: unknown personaId "${action.personaId}"`);
        return store;
      }
      const accounts = { ...(persona.accounts ?? {}), [action.platformId]: action.account };
      const personas = store.data.personas.map((p) =>
        p.id === action.personaId ? { ...p, accounts } : p,
      );
      const next = { ...store.data, personas };
      return { ...store, data: action.syncStudio ? syncStudioPlatforms(next) : next };
    }

    // ------------------------------------------------------------------
    // CV-50 页面按钮 / 可编辑输入写回（纯 reducer；id 由调用方生成）
    // ------------------------------------------------------------------
    // Home
    case "chat/threadCreate": {
      if (store.data.chatThreads.some((t) => t.id === action.thread.id)) {
        warnInvalid(`chat/threadCreate: duplicate id "${action.thread.id}"`);
        return store;
      }
      return {
        ...store,
        ...pushHistory(store, "New thread"),
        data: { ...store.data, chatThreads: [action.thread, ...store.data.chatThreads], activeThreadId: action.thread.id },
        dirty: true,
      };
    }
    case "chat/threadRename": {
      const title = action.title.trim().slice(0, 42);
      if (!title) return store;
      if (!store.data.chatThreads.some((t) => t.id === action.threadId)) {
        warnInvalid(`chat/threadRename: unknown threadId "${action.threadId}"`);
        return store;
      }
      return {
        ...store,
        data: { ...store.data, chatThreads: store.data.chatThreads.map((t) => (t.id === action.threadId ? { ...t, title } : t)) },
        dirty: true,
      };
    }
    case "chat/threadDelete": {
      if (store.data.chatThreads.length <= 1) return store;
      if (!store.data.chatThreads.some((t) => t.id === action.threadId)) return store;
      const fallback = store.data.chatThreads.find((t) => t.id === action.fallbackId);
      if (!fallback) {
        warnInvalid(`chat/threadDelete: unknown fallbackId "${action.fallbackId}"`);
        return store;
      }
      return {
        ...store,
        ...pushHistory(store, "Delete thread"),
        data: {
          ...store.data,
          chatThreads: store.data.chatThreads.filter((t) => t.id !== action.threadId),
          activeThreadId: fallback.id,
        },
        dirty: true,
      };
    }
    case "home/setEngine": {
      if (action.engineId === store.data.homeEngineId) return store;
      return { ...store, data: { ...store.data, homeEngineId: action.engineId }, dirty: true };
    }
    case "home/dismissOnboarding": {
      if (store.data.homeOnboardingDismissed) return store;
      return { ...store, data: { ...store.data, homeOnboardingDismissed: true }, dirty: true };
    }
    case "chat/linkTool": {
      const exists = store.data.homeLinkedTools.some((t) => t.kind === action.tool.kind && t.id === action.tool.id);
      if (exists) return store;
      return {
        ...store,
        data: {
          ...store.data,
          homeLinkedTools: [...store.data.homeLinkedTools, action.tool],
          homeOnboardingDismissed: true,
        },
        dirty: true,
      };
    }
    case "chat/unlinkTool": {
      const next = store.data.homeLinkedTools.filter((t) => !(t.kind === action.kind && t.id === action.id));
      if (next.length === store.data.homeLinkedTools.length) return store;
      return { ...store, data: { ...store.data, homeLinkedTools: next }, dirty: true };
    }
    case "chat/attachAsset": {
      if (store.data.chatAttachedIds.includes(action.assetId)) return store;
      return {
        ...store,
        data: { ...store.data, chatAttachedIds: [...store.data.chatAttachedIds, action.assetId] },
        dirty: true,
      };
    }
    case "chat/detachAsset": {
      const next = store.data.chatAttachedIds.filter((id) => id !== action.assetId);
      if (next.length === store.data.chatAttachedIds.length) return store;
      return { ...store, data: { ...store.data, chatAttachedIds: next }, dirty: true };
    }
    case "chat/addLocalFile": {
      if (store.data.homeLocalFiles.some((f) => f.id === action.file.id)) return store;
      return {
        ...store,
        data: { ...store.data, homeLocalFiles: [...store.data.homeLocalFiles, action.file] },
        dirty: true,
      };
    }
    case "chat/removeLocalFile": {
      const next = store.data.homeLocalFiles.filter((f) => f.id !== action.id);
      if (next.length === store.data.homeLocalFiles.length) return store;
      return { ...store, data: { ...store.data, homeLocalFiles: next }, dirty: true };
    }
    case "chat/send": {
      const d = store.data;
      if (action.intent === "project" && action.project) {
        const project = {
          ...action.project,
          personaId: action.project.personaId ?? d.activePersonaId,
        };
        const threadId = action.projectThread?.id ?? project.threadId;
        const ownedThread = action.projectThread ?? {
          id: threadId,
          workspaceId: project.workspaceId,
          title: project.name,
          updated: "Just now",
          messages: [action.message],
        };
        const chatThreads = d.chatThreads.some((t) => t.id === ownedThread.id)
          ? d.chatThreads.map((t) => (t.id === ownedThread.id ? ownedThread : t))
          : [ownedThread, ...d.chatThreads];
        const boards = action.board
          ? (d.canvas.boards.some((b) => b.id === action.board!.id) ? d.canvas.boards : [action.board, ...d.canvas.boards])
          : d.canvas.boards;
        const nextBoardId = action.board?.id ?? (project.boardId || d.canvas.activeBoardId);
        const savedStudios = saveStudioForActiveProject(d);
        const nextStudio = savedStudios[project.id] ?? createEmptyStudio();
        return {
          ...store,
          data: {
            ...d,
            chatThreads,
            projects: [{ ...project, threadId }, ...d.projects.filter((p) => p.id !== project.id)],
            canvas: { ...d.canvas, boards, activeBoardId: nextBoardId },
            studio: nextStudio,
            studioByProject: savedStudios,
            activeProjectId: project.id,
            // Home composer clears after creating a new project so old project chats never stay on Home.
            activeThreadId: "",
            homeComposerDraft: "",
            homeOnboardingDismissed: true,
            chatAttachedIds: [],
            homeLocalFiles: [],
          },
          dirty: true,
        };
      }
      const targetThreadId = action.threadId || d.activeThreadId;
      const thread = d.chatThreads.find((t) => t.id === targetThreadId);
      if (!thread) {
        if (action.projectThread) {
          return {
            ...store,
            data: {
              ...d,
              chatThreads: [action.projectThread, ...d.chatThreads],
              activeThreadId: action.projectThread.id,
              homeComposerDraft: "",
              chatAttachedIds: [],
              homeLocalFiles: [],
            },
            dirty: true,
          };
        }
        warnInvalid("chat/send: no active thread");
        return store;
      }
      return {
        ...store,
        data: {
          ...d,
          chatThreads: d.chatThreads.map((t) =>
            t.id === thread.id ? { ...t, messages: [...t.messages, action.message] } : t,
          ),
          homeComposerDraft: "",
          // D-5 按选项 A 执行，待 Victoria 裁定：对齐原型 :3898-3899，发送后清空附件。
          chatAttachedIds: [],
          homeLocalFiles: [],
        },
        dirty: true,
      };
    }
    case "quickpost/update": {
      if (!action.messageId) return store;
      const threads = store.data.chatThreads.map((t) => ({
        ...t,
        messages: t.messages.map((m) => {
          if (m.id !== action.messageId) return m;
          const next = { ...m };
          if (action.patch.text !== undefined) next.text = action.patch.text;
          if (action.patch.quickPost !== undefined) next.quickPost = action.patch.quickPost;
          return next;
        }),
      }));
      return { ...store, data: { ...store.data, chatThreads: threads }, dirty: true };
    }
    case "reply/toQuickPost": {
      const thread = store.data.chatThreads.find((t) => t.id === store.data.activeThreadId);
      if (!thread) return store;
      return {
        ...store,
        data: {
          ...store.data,
          chatThreads: store.data.chatThreads.map((t) =>
            t.id === thread.id
              ? { ...t, messages: [...t.messages, { id: action.id, role: "ai", text: "Quick Post prepared", quickPost: action.quickPost }] }
              : t,
          ),
        },
        dirty: true,
      };
    }
    case "reply/toProject": {
      // D-4 按选项 A 执行，待 Victoria 裁定：建关联 project+board+thread 并切激活；
      // 所有 id 由调用方生成，reducer 保持纯函数（INV-73-11）。
      const { project, board, thread } = action;
      if (!project?.id || !board?.id || !thread?.id) {
        warnInvalid("reply/toProject: missing id");
        return store;
      }
      const projects = store.data.projects.some((p) => p.id === project.id)
        ? store.data.projects
        : [...store.data.projects, { ...project, personaId: project.personaId ?? store.data.activePersonaId }];
      const boards = store.data.canvas.boards.some((b) => b.id === board.id)
        ? store.data.canvas.boards
        : [...store.data.canvas.boards, board];
      const threads = store.data.chatThreads.some((t) => t.id === thread.id)
        ? store.data.chatThreads
        : [...store.data.chatThreads, thread];
      const savedStudios = saveStudioForActiveProject(store.data);
      const nextStudio = savedStudios[project.id] ?? createEmptyStudio();
      return {
        ...store,
        data: {
          ...store.data,
          projects,
          chatThreads: threads,
          canvas: { ...store.data.canvas, boards, activeBoardId: board.id },
          studio: nextStudio,
          studioByProject: savedStudios,
          activeProjectId: project.id,
          activeThreadId: thread.id,
          homeOnboardingDismissed: true,
        },
        dirty: true,
      };
    }
    case "reply/toStudio": {
      const thread = store.data.chatThreads.find((t) => t.id === store.data.activeThreadId);
      const msg = thread?.messages.find((m) => m.id === action.messageId);
      if (!msg) return store;
      // H28-3 / Muse-N4：hashtags 与 mediaId 钉死为无条件断言（原型 :8234-8238）。
      const src = msg.draft ?? msg.quickPost;
      const hashtags = src?.hashtags ? [...src.hashtags] : [];
      const mediaId = src?.mediaId ?? "";
      return {
        ...store,
        data: {
          ...store.data,
          studio: {
            ...store.data.studio,
            mode: "write",
            title: src?.title ?? msg.text.slice(0, 40),
            body: src?.body ?? msg.text,
            hashtags,
            mediaId,
            ...(msg.draftId ? { draftId: msg.draftId } : {}),
          },
        },
        dirty: true,
      };
    }
    case "reply/toCanvas": {
      const msgThread = store.data.chatThreads.find((t) => t.id === store.data.activeThreadId);
      const msg = msgThread?.messages.find((m) => m.id === action.messageId);
      if (!msg || !action.nodeId) return store;
      // Refuse half-finished, cancelled, or failed generations.
      if (msg.genStatus && msg.genStatus !== "succeeded") return store;
      const hasSendable = Boolean(
        msg.quickPost || msg.draft || (msg.angles && msg.angles.length > 0) || (msg.artifacts && msg.artifacts.length > 0) || (action.artifacts && action.artifacts.length > 0) || msg.draftId,
      );
      if (!hasSendable) return store;

      const resolvedArtifacts = action.artifacts && action.artifacts.length > 0 ? action.artifacts : (msg.artifacts ?? []);
      const firstArtForm = resolvedArtifacts[0]?.form;
      const resolvedForm = normalizeDraftForm(firstArtForm ?? action.form ?? msg.form);
      // Media replies without an actual artifact file must not create a media node.
      if (isMediaForm(resolvedForm) && resolvedArtifacts.length === 0) return store;

      // Locate target board: explicit targetBoardId -> activeBoardId -> first existing board.
      const boardsList = store.data.canvas.boards;
      const board =
        (action.targetBoardId ? boardsList.find((b) => b.id === action.targetBoardId) : undefined) ??
        boardsList.find((b) => b.id === store.data.canvas.activeBoardId) ??
        boardsList[0];
      if (!board) return store;
      if ((board.nodes ?? []).some((n) => n.id === action.nodeId)) return store;

      const kind = nodeKindForForm(resolvedForm);
      const w = defaultWidthForKind(kind);
      const h = defaultHeightForKind(kind);
      const pos = findNonOverlappingPosition(board.nodes ?? [], w, h, 120, 120);
      const src = msg.draft ?? msg.quickPost;
      const quickMediaId = msg.draft?.mediaId || msg.quickPost?.mediaId || "";

      const node: CanvasNodeWithDraft = {
        id: action.nodeId,
        kind,
        title: src?.title ?? (msg.text || resolvedForm).slice(0, 40),
        x: pos.x,
        y: pos.y,
        w,
        locked: false,
        version: "v1",
        body: src?.body ?? msg.text,
        locks: [],
        targetForm: resolvedForm,
        ...(msg.draftId ? { draftId: msg.draftId } : {}),
        ...(resolvedArtifacts.length > 0 ? { form: resolvedForm, artifacts: [...resolvedArtifacts] } : {}),
        ...(!isMediaForm(resolvedForm) && quickMediaId ? { assetId: quickMediaId } : {}),
      };
      const nodes = [...(board.nodes ?? []), node];
      const boards = boardsList.map((b) =>
        b.id === board.id
          ? { ...b, nodes, selectedNodeIds: [action.nodeId], selectedFrameId: undefined }
          : b,
      );
      return {
        ...store,
        ...pushHistory(store, "Create canvas node"),
        data: {
          ...store.data,
          canvas: { ...store.data.canvas, activeBoardId: board.id, boards },
        },
        dirty: true,
      };
    }
    // Project
    case "project/setBrief": {
      const index = store.data.projects.findIndex((p) => p.id === action.projectId);
      if (index < 0) {
        warnInvalid(`project/setBrief: unknown projectId "${action.projectId}"`);
        return store;
      }
      // CV-74 任务2 / O-1=A：Project.brief 契约字段已存在（冻结 draft :268），直接写
      // projects[i].brief，与 prjBriefInput 受控 value 同源、读回不回弹；不再写 studio.body。
      // 空值保留 + 同值 no-op（INV-14）。
      const nextBrief = action.brief || store.data.projects[index].brief;
      if (store.data.projects[index].brief === nextBrief) return store;
      const projects = [...store.data.projects];
      projects[index] = { ...projects[index], brief: nextBrief };
      return { ...store, data: { ...store.data, projects }, dirty: true };
    }
    // Studio
    case "studio/setTitle": {
      const studio = { ...store.data.studio, title: action.title, lastChecks: null };
      return { ...store, data: { ...store.data, studio }, dirty: true };
    }
    case "studio/setBody": {
      const studio = { ...store.data.studio, body: action.body, lastChecks: null };
      return { ...store, data: { ...store.data, studio }, dirty: true };
    }
    case "studio/bindDraft": {
      const targetPid = action.projectId ?? store.data.activeProjectId;
      const base =
        targetPid && targetPid !== store.data.activeProjectId
          ? (store.data.studioByProject[targetPid] ?? createEmptyStudio())
          : store.data.studio;
      const nextStudio = {
        ...base,
        ...(action.draftId !== undefined ? { draftId: action.draftId } : {}),
        ...(action.title !== undefined ? { title: action.title } : {}),
        ...(action.body !== undefined ? { body: action.body } : {}),
        ...(action.customTitle !== undefined ? { customTitle: action.customTitle } : {}),
        lastChecks: null,
      };
      const studioByProject = targetPid
        ? { ...store.data.studioByProject, [targetPid]: nextStudio }
        : store.data.studioByProject;
      const studio = !targetPid || targetPid === store.data.activeProjectId ? nextStudio : store.data.studio;
      return { ...store, data: { ...store.data, studio, studioByProject }, dirty: true };
    }
    case "studio/clearDraftBinding": {
      const { draftId: _drop, customTitle: _dropTitle, ...rest } = store.data.studio;
      if (action.draftId && store.data.studio.draftId !== action.draftId) return store;
      const studioByProject = store.data.activeProjectId
        ? { ...store.data.studioByProject, [store.data.activeProjectId]: rest }
        : store.data.studioByProject;
      return { ...store, data: { ...store.data, studio: rest, studioByProject }, dirty: true };
    }
    case "studio/setPlanName": {
      const studio = { ...store.data.studio, planName: action.name };
      return { ...store, data: { ...store.data, studio }, dirty: true };
    }
    case "studio/setAutoApprove": {
      const studio = { ...store.data.studio, autoApprove: action.value };
      return { ...store, data: { ...store.data, studio }, dirty: true };
    }
    case "studio/setHashtags": {
      const studio = { ...store.data.studio, hashtags: action.hashtags };
      return { ...store, data: { ...store.data, studio }, dirty: true };
    }
    case "studio/setPlatforms": {
      const studio = syncStudioPlatforms({ ...store.data, studio: { ...store.data.studio, selectedPlatforms: action.platforms } });
      return { ...store, data: studio, dirty: true };
    }
    case "studio/clearContent": {
      const studio = { ...store.data.studio, title: "", body: "", hashtags: [], lastChecks: null };
      return { ...store, ...pushHistory(store, "Clear content"), data: { ...store.data, studio }, dirty: true };
    }
    // Studio T04–T19：模式内容与展开态（后两类为临时态，不入撤销栈）。
    case "studio/setScenario": {
      // CV-74 任务9（N9 / INV-14）：同值 no-op 返回原 store 引用。
      if (store.data.studio.writeScenario === action.scenario) return store;
      return { ...store, data: { ...store.data, studio: { ...store.data.studio, writeScenario: action.scenario } }, dirty: true };
    }
    case "studio/toggleLayer": {
      const layers = { ...store.data.studio.bundleLayers, [action.layer]: !store.data.studio.bundleLayers[action.layer] };
      return { ...store, data: { ...store.data, studio: { ...store.data.studio, bundleLayers: layers } }, dirty: true };
    }
    case "studio/toggleFormatPinned":
      return { ...store, data: { ...store.data, studio: { ...store.data.studio, formatPinned: !store.data.studio.formatPinned } }, dirty: true };
    case "studio/toggleFormatsOpen":
      return { ...store, data: { ...store.data, studio: { ...store.data.studio, formatsOpen: !store.data.studio.formatsOpen } }, dirty: true };
    case "studio/toggleCraftOpen":
      return { ...store, data: { ...store.data, studio: { ...store.data.studio, writeCraftOpen: !store.data.studio.writeCraftOpen } }, dirty: true };
    case "studio/setVideoShots":
      return { ...store, data: { ...store.data, studio: { ...store.data.studio, videoShots: action.shots } }, dirty: true };
    case "studio/setAudioTranscript":
      return { ...store, data: { ...store.data, studio: { ...store.data.studio, audioTranscript: action.text } }, dirty: true };
    case "studio/setMusicParams":
      return { ...store, data: { ...store.data, studio: { ...store.data.studio, ...action.patch } }, dirty: true };
    case "studio/setLastChecks":
      return { ...store, data: { ...store.data, studio: { ...store.data.studio, lastChecks: action.checks } }, dirty: true };
    // CV-74 新增 spread+cast 字段（O-6/O-7/O-11=A）：冻结类型不可改，沿用 planName 式。
    case "studio/setHashtagPlacement": {
      const extra = store.data.studio as StudioExtra;
      if (extra.hashtagPlacement === action.placement) return store;
      const studio = { ...store.data.studio, hashtagPlacement: action.placement } as typeof store.data.studio;
      return { ...store, data: { ...store.data, studio }, dirty: true };
    }
    case "studio/setPlatformOverrides": {
      const studio = { ...store.data.studio, platformOverrides: { ...action.overrides } } as typeof store.data.studio;
      return { ...store, data: { ...store.data, studio }, dirty: true };
    }
    case "studio/setLastDryRun": {
      const studio = { ...store.data.studio, lastDryRun: action.value } as typeof store.data.studio;
      return { ...store, data: { ...store.data, studio }, dirty: true };
    }
    case "studio/setPreparedAt": {
      const studio = { ...store.data.studio, preparedAt: action.value } as typeof store.data.studio;
      return { ...store, data: { ...store.data, studio }, dirty: true };
    }
    // Library
    case "library/setSearch": {
      if (action.text === store.data.librarySearch) return store;
      return { ...store, data: { ...store.data, librarySearch: action.text } };
    }
    case "library/setFilter": {
      const patch = action.key === "type" ? { libraryFilter: action.value }
        : action.key === "schedule" ? { libraryScheduleFilter: action.value }
        : {};
      return { ...store, data: { ...store.data, ...patch } };
    }
    case "library/setPinnedOnly":
      return { ...store, data: { ...store.data, libraryPinnedOnly: action.value } };
    case "library/setViewMode": {
      if (action.mode === store.data.libraryViewMode) return store;
      return { ...store, data: { ...store.data, libraryViewMode: action.mode } };
    }
    case "library/toggleSelect": {
      const has = store.data.librarySelectedIds.includes(action.assetId);
      const ids = has ? store.data.librarySelectedIds.filter((id) => id !== action.assetId) : [...store.data.librarySelectedIds, action.assetId];
      return { ...store, data: { ...store.data, librarySelectedIds: ids } };
    }
    case "library/selectVisible": {
      const merged = Array.from(new Set([...store.data.librarySelectedIds, ...action.ids]));
      return { ...store, data: { ...store.data, librarySelectedIds: merged } };
    }
    case "library/clearSelection": {
      if (!store.data.librarySelectedIds.length) return store;
      return { ...store, data: { ...store.data, librarySelectedIds: [] } };
    }
    case "library/togglePin": {
      const library = store.data.library.map((a) => (a.id === action.assetId ? { ...a, pinned: !a.pinned } : a));
      return { ...store, data: { ...store.data, library }, dirty: true };
    }
    // CV-50 L12：试听单实例开关（原型 libAuditionId：同 id 再点即停，异 id 切换）。
    case "library/togglePlaying": {
      const exists = store.data.library.some((a) => a.id === action.assetId);
      if (!exists) {
        warnInvalid(`library/togglePlaying: unknown assetId "${action.assetId}"`);
        return store;
      }
      const next = store.data.libraryPlayingId === action.assetId ? null : action.assetId;
      if (next === store.data.libraryPlayingId) return store;
      return { ...store, data: { ...store.data, libraryPlayingId: next } };
    }
    // Calendar
    case "calendar/setView": {
      if (action.viewMode === store.data.calendar.viewMode) return store;
      return {
        ...store,
        data: { ...store.data, calendar: { ...store.data.calendar, viewMode: action.viewMode } },
      };
    }
    case "calendar/setFilter": {
      const calendar = { ...store.data.calendar, [action.key]: action.value };
      return { ...store, data: { ...store.data, calendar } };
    }
    case "calendar/setMonth": {
      const calendar = { ...store.data.calendar, year: action.year, month: action.month };
      return { ...store, data: { ...store.data, calendar } };
    }
    case "calendar/moveEvent": {
      const target = store.data.calendar.events.find((e) => e.id === action.eventId);
      if (!target) {
        warnInvalid(`calendar/moveEvent: unknown eventId "${action.eventId}"`);
        return store;
      }
      if (target.date === action.date) return store;
      if (isScheduleRunLocked(target.scheduleRun)) {
        return withBlockedScheduleToast(store);
      }
      const scheduleRuns = markScheduleRunSuperseded(
        store.data.calendar.scheduleRuns,
        target.scheduleRun,
        new Date().toISOString(),
      );
      const calendar = {
        ...store.data.calendar,
        events: store.data.calendar.events.map((e) => {
          if (e.id !== action.eventId) return e;
          const { scheduleRun: _dropped, ...rest } = e;
          return { ...rest, date: action.date };
        }),
        ...(scheduleRuns !== undefined ? { scheduleRuns } : {}),
      };
      return { ...store, data: { ...store.data, calendar }, dirty: true };
    }
    case "calendar/publishEvent": {
      const target = store.data.calendar.events.find((e) => e.id === action.eventId);
      if (!target) return store;
      const events = store.data.calendar.events.map((e) => (e.id === action.eventId ? { ...e, status: "published" } : e));
      const affectedPlanIds = new Set<string>();
      if (target.planId) affectedPlanIds.add(target.planId);
      const plans = recomputeAffectedPlans(store.data.plans, events, affectedPlanIds);
      const calendar = {
        ...store.data.calendar,
        events,
      };
      return { ...store, data: { ...store.data, plans, calendar }, dirty: true };
    }
    case "calendar/bindDraft": {
      const target = store.data.calendar.events.find((e) => e.id === action.eventId);
      if (!target) return store;
      if ((target.draftId ?? "") === (action.draftId ?? "")) return store;
      if (isScheduleRunLocked(target.scheduleRun)) {
        return withBlockedScheduleToast(store);
      }
      const scheduleRuns = markScheduleRunSuperseded(
        store.data.calendar.scheduleRuns,
        target.scheduleRun,
        new Date().toISOString(),
      );
      const calendar = {
        ...store.data.calendar,
        events: store.data.calendar.events.map((e) => {
          if (e.id !== action.eventId) return e;
          const { scheduleRun: _dropped, ...rest } = e;
          const next = { ...rest } as CalendarEventWithDraft;
          if (action.draftId) next.draftId = action.draftId;
          else delete next.draftId;
          return next;
        }),
        ...(scheduleRuns !== undefined ? { scheduleRuns } : {}),
      };
      return { ...store, data: { ...store.data, calendar }, dirty: true };
    }
    case "calendar/reconcileOrphans": {
      const knownDraftIds = new Set(action.knownDraftIds ?? []);
      const reconciled = reconcileCalendarEvents(
        store.data.calendar.events,
        store.data.plans,
        store.data.projects,
        {
          knownDraftIds,
          draftProjectById: action.draftProjectById,
        },
      );
      if (reconciled.removedIds.length === 0) return store;
      const removedEventIds = new Set(reconciled.removedIds);
      let scheduleRuns = store.data.calendar.scheduleRuns;
      const nowIso = new Date().toISOString();
      for (const ev of reconciled.removedEvents) {
        scheduleRuns = markScheduleRunSupersededIfNonTerminal(scheduleRuns, ev, nowIso);
      }
      scheduleRuns = markScheduleRunsDeleted(scheduleRuns, removedEventIds);
      const workflows = store.data.workflows.map((wf) =>
        wf.lastRunReceipt && removedEventIds.has(wf.lastRunReceipt.eventId)
          ? { ...wf, lastRunReceipt: undefined }
          : wf,
      );
      const affectedPlanIds = new Set(
        reconciled.removedEvents.map((ev) => ev.planId).filter((id): id is string => Boolean(id)),
      );
      const plans = recomputeAffectedPlans(store.data.plans, reconciled.events, affectedPlanIds);
      return {
        ...store,
        data: {
          ...store.data,
          plans,
          workflows,
          calendar: {
            ...store.data.calendar,
            events: reconciled.events,
            ...(scheduleRuns !== undefined ? { scheduleRuns } : {}),
          },
        },
        dirty: true,
      };
    }
    case "calendar/copyEvent": {
      const src = store.data.calendar.events.find((e) => e.id === action.eventId);
      if (!src) return store;
      if (store.data.calendar.events.some((e) => e.id === action.newId)) {
        warnInvalid(`calendar/copyEvent: duplicate id "${action.newId}"`);
        return store;
      }
      const { scheduleRun: _stripped, ...copyBase } = src;
      const copyStatus = src.status === "published" ? "draft" : src.status;
      return {
        ...store,
        data: {
          ...store.data,
          calendar: {
            ...store.data.calendar,
            events: [...store.data.calendar.events, { ...copyBase, id: action.newId, status: copyStatus }],
          },
        },
        dirty: true,
      };
    }
    case "calendar/writePlanSlots": {
      if (!store.data.plans.some((p) => p.id === action.planId)) {
        warnInvalid(`calendar/writePlanSlots: unknown planId "${action.planId}"`);
        return store;
      }
      const ids = new Set(action.events.map((e) => e.id));
      if (ids.size !== action.events.length || store.data.calendar.events.some((e) => ids.has(e.id))) {
        warnInvalid("calendar/writePlanSlots: duplicate generated event id");
        return store;
      }
      const replaced = store.data.calendar.events.filter((ev) => ev.planId === action.planId);
      if (replaced.some((ev) => isScheduleRunLocked(ev.scheduleRun))) {
        return withBlockedScheduleToast(store);
      }
      let scheduleRuns = store.data.calendar.scheduleRuns;
      const nowIso = new Date().toISOString();
      const replacedIds = new Set<string>();
      for (const oldEv of replaced) {
        replacedIds.add(oldEv.id);
        scheduleRuns = markScheduleRunSuperseded(scheduleRuns, oldEv.scheduleRun, nowIso);
      }
      scheduleRuns = markScheduleRunsDeleted(scheduleRuns, replacedIds);
      const existingProjectId = replaced.find((ev) => ev.projectId?.trim())?.projectId?.trim();
      const targetProjectId = existingProjectId || store.data.activeProjectId;
      const made: CalendarEventT[] = action.events.map((e) => ({
        id: e.id,
        planId: action.planId,
        date: e.date,
        time: e.time,
        title: e.title,
        body: e.body,
        status: action.status,
        personaId: e.personaId,
        platforms: e.platforms,
        hashtags: [],
        bundleSummary: `Plan slot · ${e.title}`,
        projectId: targetProjectId,
        assetIds: e.assetIds,
      }));
      const events = made.concat(store.data.calendar.events.filter((ev) => ev.planId !== action.planId));
      const workflows = replacedIds.size
        ? store.data.workflows.map((wf) =>
            wf.lastRunReceipt && replacedIds.has(wf.lastRunReceipt.eventId)
              ? { ...wf, lastRunReceipt: undefined }
              : wf,
          )
        : store.data.workflows;
      const plansWithPrepared = store.data.plans.map((p) =>
        p.id === action.planId ? { ...p, preparedAt: action.preparedAt } : p,
      );
      const plans = recomputeAffectedPlans(plansWithPrepared, events, new Set([action.planId]));
      return {
        ...store,
        data: {
          ...store.data,
          plans,
          workflows,
          calendar: {
            ...store.data.calendar,
            events,
            ...(scheduleRuns !== undefined ? { scheduleRuns } : {}),
          },
        },
        dirty: true,
      };
    }
    case "calendar/loadStudioDraft": {
      // C13：仅写 UI 临时态（打开 dialog + 预填 payload），不入撤销栈。
      return { ...store, ui: { ...store.ui, openDialog: "calendarDialog", dialogPayload: action.payload } };
    }
    // Campaigns
    case "campaign/create": {
      if (store.data.plans.some((p) => p.id === action.campaign.id)) return store;
      return {
        ...store,
        data: { ...store.data, plans: [...store.data.plans, action.campaign], activePlanId: action.campaign.id },
        dirty: true,
      };
    }
    case "campaign/setActive": {
      if (!store.data.plans.some((p) => p.id === action.planId)) {
        warnInvalid(`campaign/setActive: unknown planId "${action.planId}"`);
        return store;
      }
      return { ...store, data: { ...store.data, activePlanId: action.planId } };
    }
    case "campaign/delete": {
      const target = store.data.plans.find((p) => p.id === action.planId);
      if (!target) return store;
      const matchingEvents = store.data.calendar.events.filter((ev) => ev.planId === action.planId);
      if (matchingEvents.some((ev) => isScheduleRunLocked(ev.scheduleRun))) {
        return withBlockedScheduleToast(store);
      }
      const next = store.data.plans.filter((p) => p.id !== action.planId);
      const removedEventIds = new Set(matchingEvents.map((ev) => ev.id));
      const events = removedEventIds.size
        ? store.data.calendar.events.filter((ev) => ev.planId !== action.planId)
        : store.data.calendar.events;
      const scheduleRuns = markScheduleRunsDeleted(store.data.calendar.scheduleRuns, removedEventIds);
      const workflows = removedEventIds.size
        ? store.data.workflows.map((wf) =>
            wf.lastRunReceipt && removedEventIds.has(wf.lastRunReceipt.eventId)
              ? { ...wf, lastRunReceipt: undefined }
              : wf,
          )
        : store.data.workflows;
      const deletedCount = removedEventIds.size;
      const toastText = deletedCount > 0
        ? `Deleted campaign "${target.name}" and ${deletedCount} calendar slot${deletedCount === 1 ? "" : "s"}`
        : `Deleted campaign "${target.name}"`;
      return {
        ...store,
        data: {
          ...store.data,
          plans: next,
          activePlanId: next[0]?.id ?? "",
          calendar: {
            ...store.data.calendar,
            events,
            ...(scheduleRuns !== undefined ? { scheduleRuns } : {}),
          },
          workflows,
        },
        ui: { ...store.ui, toast: { id: (store.ui.toast?.id ?? 0) + 1, text: toastText } },
        dirty: true,
      };
    }
    case "campaign/setParams": {
      const plans = store.data.plans.map((p) => (p.id === action.planId ? { ...p, ...action.patch } : p));
      return { ...store, data: { ...store.data, plans }, dirty: true };
    }
    case "campaign/setAutoApprove": {
      const plans = store.data.plans.map((p) => (p.id === action.planId ? { ...p, autoApprove: action.value } : p));
      return { ...store, data: { ...store.data, plans }, dirty: true };
    }
    case "campaign/toggleExpand": {
      const plans = store.data.plans.map((p) => (p.id === action.planId ? { ...p, expanded: !p.expanded } : p));
      return { ...store, data: { ...store.data, plans } };
    }
    case "campaign/togglePlatform": {
      const plans = store.data.plans.map((p) =>
        p.id === action.planId
          ? { ...p, platforms: p.platforms.includes(action.platform) ? p.platforms.filter((x) => x !== action.platform) : [...p.platforms, action.platform] }
          : p,
      );
      return { ...store, data: { ...store.data, plans }, dirty: true };
    }
    case "campaign/setStatus": {
      const plans = store.data.plans.map((p) => (p.id === action.planId ? { ...p, status: action.status } : p));
      return { ...store, data: { ...store.data, plans }, dirty: true };
    }
    // Workflows
    case "workflow/setActive": {
      if (!store.data.workflows.some((w) => w.id === action.workflowId)) return store;
      return { ...store, data: { ...store.data, activeWorkflowId: action.workflowId } };
    }
    case "workflow/delete": {
      if (!store.data.workflows.some((w) => w.id === action.workflowId)) return store;
      const workflows = store.data.workflows.filter((w) => w.id !== action.workflowId);
      const activeWorkflowId = store.data.activeWorkflowId === action.workflowId ? action.fallbackId : store.data.activeWorkflowId;
      return { ...store, data: { ...store.data, workflows, activeWorkflowId }, dirty: true };
    }
    case "workflow/togglePause": {
      const workflows = store.data.workflows.map((w) => (w.id === action.workflowId ? { ...w, paused: !w.paused } : w));
      return { ...store, data: { ...store.data, workflows }, dirty: true };
    }
    case "workflow/addStep": {
      const workflows = store.data.workflows.map((w) =>
        w.id === action.workflowId ? { ...w, steps: [...w.steps, action.step] } : w,
      );
      return { ...store, data: { ...store.data, workflows }, dirty: true };
    }
    case "workflow/moveStep": {
      const workflows = store.data.workflows.map((w) => {
        if (w.id !== action.workflowId) return w;
        const idx = w.steps.findIndex((s) => s.id === action.stepId);
        const target = action.direction === "up" ? idx - 1 : idx + 1;
        if (idx < 0 || target < 0 || target >= w.steps.length) return w;
        const steps = [...w.steps];
        [steps[idx], steps[target]] = [steps[target], steps[idx]];
        return { ...w, steps };
      });
      return { ...store, data: { ...store.data, workflows }, dirty: true };
    }
    case "workflow/removeStep": {
      const workflows = store.data.workflows.map((w) =>
        w.id === action.workflowId ? { ...w, steps: w.steps.filter((s) => s.id !== action.stepId) } : w,
      );
      return { ...store, data: { ...store.data, workflows }, dirty: true };
    }
    case "workflow/runStep": {
      return store;
    }
    case "workflow/setRunStep": {
      return store;
    }
    case "workflow/approve": {
      const workflows = store.data.workflows.map((w) =>
        w.id === action.workflowId
          ? {
              ...w,
              awaitingApproval: false,
            }
          : w,
      );
      return { ...store, data: { ...store.data, workflows }, dirty: true };
    }
    case "workflow/setRunRecord": {
      if (!store.data.workflows.some((w) => w.id === action.workflowId)) return store;
      const workflows = store.data.workflows.map((w) =>
        w.id === action.workflowId ? { ...w, lastRunRecord: action.record } : w,
      );
      return {
        ...store,
        data: { ...store.data, workflows },
        dirty: action.markDirty === false ? store.dirty : true,
      };
    }
    case "workflow/openReceiptAsset": {
      // 原型 L8830-8837：land on that exact asset, filters cleared.
      // libraryOriginFilter 在 CV-50 状态层无字段，故不写。
      return {
        ...store,
        data: {
          ...store.data,
          activeNav: "library",
          libraryFilter: "all",
          libraryProjectFilter: "all",
          libraryScheduleFilter: "any",
          libraryPinnedOnly: false,
          librarySearch: action.assetTitle,
          libraryViewMode: "grid",
        },
        ui: { ...store.ui, openDialog: null, dialogPayload: null },
      };
    }
    case "workflow/openReceiptEvent": {
      // 原型 L6527 data-lib-schedule-open：打开该事件编辑弹窗（payload.editingId）。
      return {
        ...store,
        data: { ...store.data, activeNav: "calendar" },
        ui: {
          ...store.ui,
          openDialog: "calendarDialog",
          dialogPayload: { editingId: action.eventId },
        },
      };
    }
    case "workflow/keepDrafts": {
      const workflows = store.data.workflows.map((w) =>
        w.id === action.workflowId ? { ...w, awaitingApproval: false } : w,
      );
      return { ...store, data: { ...store.data, workflows }, dirty: true };
    }
    case "workflow/toggleMoreMenu":
      return { ...store, ui: { ...store.ui, workflowMoreOpen: !store.ui.workflowMoreOpen } };
    case "workflow/setMoreMenu":
      if (store.ui.workflowMoreOpen === action.open) return store;
      return { ...store, ui: { ...store.ui, workflowMoreOpen: action.open } };
    case "workflow/restoreGate": {
      const workflows = store.data.workflows.map((w) => {
        if (w.id !== action.workflowId) return w;
        const gate = { id: "step-04a", kind: "approval", title: "04a User approval", detail: "You approve before Distribute", provider: "you", enabled: true };
        if (w.steps.some((s) => s.id === gate.id)) return { ...w, steps: w.steps.map((s) => (s.id === gate.id ? { ...s, enabled: true } : s)) };
        return { ...w, steps: [...w.steps, gate as WorkflowStepT] };
      });
      return { ...store, data: { ...store.data, workflows }, dirty: true };
    }
    case "closedLoop/setStage":
      return { ...store, data: { ...store.data, closedLoop: { ...store.data.closedLoop, activeStageTab: action.tab } } };
    case "closedLoop/selectSignal":
      return { ...store, data: { ...store.data, closedLoop: { ...store.data.closedLoop, selectedSignalId: action.signalId } } };
    case "closedLoop/addSignal":
      if (store.data.closedLoop.signals.some((s) => s.id === action.signal.id)) return store;
      return {
        ...store,
        data: { ...store.data, closedLoop: { ...store.data.closedLoop, signals: [action.signal, ...store.data.closedLoop.signals] } },
        dirty: true,
      };
    case "closedLoop/applyInsight": {
      // CV-76 W04：写 appliedInsightIds（幂等，已有 id 不再产生新写入）。
      const ids = store.data.closedLoop.appliedInsightIds ?? [];
      const analytics = store.data.closedLoop.analytics.map((a) => (a.id === action.insightId ? { ...a, applied: true } : a));
      if (ids.includes(action.insightId)) return store;
      return {
        ...store,
        data: {
          ...store.data,
          closedLoop: { ...store.data.closedLoop, analytics, appliedInsightIds: [...ids, action.insightId] },
        },
        dirty: true,
      };
    }
    case "closedLoop/addAnalytics":
      return {
        ...store,
        data: {
          ...store.data,
          closedLoop: {
            ...store.data.closedLoop,
            analytics: [action.item, ...store.data.closedLoop.analytics].slice(0, 8),
          },
        },
        dirty: true,
      };
    case "closedLoop/pullSignals": {
      if (!action.signals.length) return store;
      const known = new Set(store.data.closedLoop.signals.map((s) => s.id));
      const fresh = action.signals.filter((s) => !known.has(s.id));
      return {
        ...store,
        data: { ...store.data, closedLoop: { ...store.data.closedLoop, signals: [...fresh, ...store.data.closedLoop.signals] } },
        dirty: true,
      };
    }
    // Community
    case "community/toggleSaved": {
      const community = store.data.community.map((c) =>
        c.id === action.communityId ? { ...c, saved: !c.saved } : c,
      );
      return { ...store, data: { ...store.data, community }, dirty: true };
    }
    // Community M01/M05：筛选/搜索/排序/收藏开关为临时态（不入撤销栈）；Share 写回 community[]。
    case "community/setFilter":
      return { ...store, data: { ...store.data, communityFilter: action.filter } };
    case "community/setSearch":
      return { ...store, data: { ...store.data, communitySearch: action.text } };
    case "community/setSavedOnly":
      return { ...store, data: { ...store.data, communitySavedOnly: action.value } };
    case "community/setSort":
      return { ...store, data: { ...store.data, communitySort: action.sort } };
    case "community/share":
      return {
        ...store,
        data: { ...store.data, community: [action.template, ...store.data.community] },
        dirty: true,
      };
    // Settings
    case "settings/setGeneral": {
      // general 子字段（language/defaultMode/timezone/dateFormat/fontScale）在 settings.general 下。
      const general = { ...store.data.settings.general, [action.key]: action.value };
      const settings = { ...store.data.settings, general };
      return { ...store, data: { ...store.data, settings }, dirty: true };
    }
    case "settings/setInstructions": {
      const settings = { ...store.data.settings, instructions: action.text };
      return { ...store, data: { ...store.data, settings }, dirty: true };
    }
    case "settings/togglePrivacy": {
      const settings = { ...store.data.settings, [action.key]: action.value };
      return { ...store, data: { ...store.data, settings }, dirty: true };
    }
    case "settings/setProvider": {
      const apiKeys = (store.data.settings.apiKeys ?? []).map((p) =>
        p.id === action.providerId ? { ...p, ...action.patch } : p,
      );
      const settings = { ...store.data.settings, apiKeys, selectedProviderId: action.providerId };
      return { ...store, data: { ...store.data, settings }, dirty: true };
    }
    // Settings E05–E14：分区/CLI/平台/key/媒体/记忆写回（settings 不入撤销栈）。
    case "settings/setSection":
      return {
        ...store,
        data: {
          ...store.data,
          settings: {
            ...store.data.settings,
            section: action.section,
            ...(action.providerTab ? { providerTab: action.providerTab } : {}),
          },
        },
      };
    case "settings/cliAction": {
      // CV-140: the dead fake install reducer is removed. Install /
      // rescan / use state comes only from core scan + install poll;
      // this action now only echoes the labelled preview console.
      return {
        ...store,
        data: {
          ...store.data,
          settings: {
            ...store.data.settings,
            rescanMessage: `ran: ${action.value ?? ""}`,
          },
        },
        dirty: true,
      };
    }
    case "settings/setCliModel": {
      const installedClis = (store.data.settings.installedClis ?? []).map((c) =>
        c.id === action.cliId ? { ...c, model: action.model } : c,
      );
      return { ...store, data: { ...store.data, settings: { ...store.data.settings, installedClis } }, dirty: true };
    }
    case "settings/setCliSearch":
      return { ...store, data: { ...store.data, settings: { ...store.data.settings, cliSearch: action.text } } };
    case "settings/togglePlatformCli": {
      const platformClis = (store.data.settings.platformClis ?? []).map((pc) =>
        pc.id === action.cliId ? { ...pc, status: pc.status === "Ready" ? "Disconnected" : "Ready" } : pc,
      );
      return { ...store, data: { ...store.data, settings: { ...store.data.settings, platformClis } }, dirty: true };
    }
    case "settings/toggleKeyReveal": {
      const apiKeys = (store.data.settings.apiKeys ?? []).map((p) =>
        p.id === action.providerId ? { ...p, revealed: !p.revealed } : p,
      );
      return { ...store, data: { ...store.data, settings: { ...store.data.settings, apiKeys } } };
    }
    case "settings/removeApiKey": {
      const apiKeys = (store.data.settings.apiKeys ?? []).filter((p) => p.id !== action.providerId);
      return { ...store, data: { ...store.data, settings: { ...store.data.settings, apiKeys } }, dirty: true };
    }
    case "settings/setMediaProvider": {
      // Never persist plaintext key fields into workbench store.
      const safePatch: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(action.patch ?? {})) {
        if (k === "mediaApiKey" || k === "apiKey" || k === "api_key" || k === "key" || k === "secret" || k === "passphrase") {
          continue;
        }
        if (k === "mediaKeyMask" && typeof v === "string" && v !== "" && !v.startsWith("••••")) {
          continue;
        }
        safePatch[k] = v;
      }
      return {
        ...store,
        data: { ...store.data, settings: { ...store.data.settings, ...safePatch } },
        dirty: true,
      };
    }
    case "settings/setLocalMeta":
      return {
        ...store,
        data: { ...store.data, settings: { ...store.data.settings, ...action.patch } },
        dirty: true,
      };
    case "settings/setMemory": {
      if (action.key === "enabled") {
        return { ...store, data: { ...store.data, settings: { ...store.data.settings, memoryEnabled: action.value as boolean } }, dirty: true };
      }
      return { ...store, data: { ...store.data, settings: { ...store.data.settings, memorySearch: action.value as string } } };
    }
    case "settings/toggleMemoryLock": {
      const memoryEntries = (store.data.settings.memoryEntries ?? []).map((m) =>
        m.id === action.memoryId ? { ...m, locked: !m.locked } : m,
      );
      return { ...store, data: { ...store.data, settings: { ...store.data.settings, memoryEntries } }, dirty: true };
    }
    case "settings/removeMemory": {
      const memoryEntries = (store.data.settings.memoryEntries ?? []).filter((m) => m.id !== action.memoryId);
      return { ...store, data: { ...store.data, settings: { ...store.data.settings, memoryEntries } }, dirty: true };
    }
    case "settings/updateMemoryText": {
      const memoryEntries = (store.data.settings.memoryEntries ?? []).map((m) =>
        m.id === action.memoryId ? { ...m, text: action.text } : m,
      );
      return { ...store, data: { ...store.data, settings: { ...store.data.settings, memoryEntries } }, dirty: true };
    }
    case "settings/addMemory":
      return {
        ...store,
        data: {
          ...store.data,
          settings: { ...store.data.settings, memoryEntries: [action.memory, ...(store.data.settings.memoryEntries ?? [])] },
        },
        dirty: true,
      };
    // CV-50 E15：MCP Ping（延迟徽标，调用方传值）/ Enable-Disable / Remove / Add。
    case "settings/pingMcp": {
      const mcpServers = (store.data.settings.mcpServers ?? []).map((m) =>
        m.id === action.serverId ? { ...m, latency: action.latency } : m,
      );
      return { ...store, data: { ...store.data, settings: { ...store.data.settings, mcpServers } }, dirty: true };
    }
    case "settings/toggleMcp": {
      const mcpServers = (store.data.settings.mcpServers ?? []).map((m) =>
        m.id === action.serverId ? { ...m, enabled: !m.enabled } : m,
      );
      return { ...store, data: { ...store.data, settings: { ...store.data.settings, mcpServers } }, dirty: true };
    }
    case "settings/removeMcp": {
      const mcpServers = (store.data.settings.mcpServers ?? []).filter((m) => m.id !== action.serverId);
      return { ...store, data: { ...store.data, settings: { ...store.data.settings, mcpServers } }, dirty: true };
    }
    case "settings/addMcp": {
      if (!action.server || !action.server.id || !action.server.name.trim()) {
        warnInvalid("settings/addMcp: missing id or name");
        return store;
      }
      if ((store.data.settings.mcpServers ?? []).some((m) => m.id === action.server.id)) {
        warnInvalid(`settings/addMcp: duplicate id "${action.server.id}"`);
        return store;
      }
      return {
        ...store,
        data: { ...store.data, settings: { ...store.data.settings, mcpServers: [...(store.data.settings.mcpServers ?? []), action.server] } },
        dirty: true,
      };
    }

    // ------------------------------------------------------------------
    // CV-75 资产 / 日历 / 画布 / 全局 P2（17 条）——追加纯分支，不改既有语义
    // ------------------------------------------------------------------
    case "library/setSort": {
      const current = store.data.librarySort ?? "recent";
      if (action.sort === current) return store;
      return { ...store, data: { ...store.data, librarySort: action.sort }, dirty: true };
    }
    case "library/bulkDelete": {
      const delSet = new Set(action.ids ?? []);
      if (!delSet.size) return store;
      const library = store.data.library.filter((a) => !delSet.has(a.id));
      if (library.length === store.data.library.length) return store;
      // 原型 #libBulkDeleteBtn：pushUndoSnapshot('Bulk delete assets') + 清空选中。
      const history = pushHistory(store, "Bulk delete assets");
      return { ...store, ...history, data: { ...store.data, library, librarySelectedIds: [] }, dirty: true };
    }
    case "calendar/setFocusedDate": {
      if ((store.data.calendar.focusedDate ?? "") === action.date) return store;
      return {
        ...store,
        data: { ...store.data, calendar: { ...store.data.calendar, focusedDate: action.date } },
        dirty: true,
      };
    }
    case "calendar/setAgendaScope": {
      if (store.data.calendar.agendaScope === action.scope) return store;
      return {
        ...store,
        data: { ...store.data, calendar: { ...store.data.calendar, agendaScope: action.scope } },
        dirty: true,
      };
    }
    case "calendar/autoSlot": {
      // 原型 #calAutoSlotBtn :8939-8949：纯本地确定性排期，零网络。
      const cal = store.data.calendar;
      const events = cal.events ?? [];
      const drafts = events.filter((e) => e.status === "draft");
      const occ = new Set(events.filter((e) => e.status !== "draft").map((e) => e.date));
      const nextOpen = (): string => {
        for (let i = 1; i <= 45; i++) {
          const c = addDaysIso(cal.todayIso, i);
          if (!occ.has(c)) {
            occ.add(c);
            return c;
          }
        }
        const fb = addDaysIso(cal.todayIso, occ.size + 1);
        occ.add(fb);
        return fb;
      };
      if (drafts.length) {
        if (drafts.some((e) => isScheduleRunLocked(e.scheduleRun))) {
          return withBlockedScheduleToast(store);
        }
        let scheduleRuns = cal.scheduleRuns;
        const nowIso = new Date().toISOString();
        const nextEvents = events.map((e) => {
          if (e.status !== "draft") return e;
          scheduleRuns = markScheduleRunSuperseded(scheduleRuns, e.scheduleRun, nowIso);
          const { scheduleRun: _dropped, ...rest } = e;
          return { ...rest, status: "scheduled", date: nextOpen(), time: sanitizeHHMM(e.time, "18:00") };
        });
        const affectedPlanIds = new Set(
          drafts.map((ev) => ev.planId).filter((id): id is string => Boolean(id)),
        );
        const plans = recomputeAffectedPlans(store.data.plans, nextEvents, affectedPlanIds);
        return {
          ...store,
          data: {
            ...store.data,
            plans,
            calendar: {
              ...cal,
              events: nextEvents,
              ...(scheduleRuns !== undefined ? { scheduleRuns } : {}),
            },
          },
          dirty: true,
        };
      }
      // 无 drafts：把 Studio bundle 落库为一条 scheduled 事件（原型 :8945-8949）。
      if (!action.newEventId) {
        warnInvalid("calendar/autoSlot: missing newEventId");
        return store;
      }
      if (events.some((e) => e.id === action.newEventId)) {
        warnInvalid(`calendar/autoSlot: duplicate eventId "${action.newEventId}"`);
        return store;
      }
      const s = store.data.studio;
      const title = String(s.title || "").trim() || "Studio Slot";
      const projectId = store.data.activeProjectId;
      const keyOf = (t: string) => String(t || "").toLowerCase().replace(/\s+/g, " ");
      const hit = store.data.library.find(
        (a) => (a.type || "write") === "write" && keyOf(a.title) === keyOf(title) && (a.projectId || "") === (projectId || ""),
      );
      let library = store.data.library;
      let autoAssetId = hit?.id ?? "";
      if (!hit) {
        if (!action.newAssetId) {
          warnInvalid("calendar/autoSlot: missing newAssetId");
          return store;
        }
        if (library.some((a) => a.id === action.newAssetId)) {
          warnInvalid(`calendar/autoSlot: duplicate assetId "${action.newAssetId}"`);
          return store;
        }
        const asset: LibraryAssetT = {
          id: action.newAssetId,
          projectId,
          type: "write",
          title,
          body: s.body || "",
          tags: (s.hashtags ?? []).map((h) => String(h).replace(/^#/, "")).slice(0, 4),
          author: "You",
          updated: "Just now",
          pinned: false,
          imageSrc: "",
          w: 0,
          h: 0,
          alt: "",
          origin: "creator",
        };
        library = [asset, ...library];
        autoAssetId = asset.id;
      }
      const studioIds = [s.videoId, s.audioId, s.musicId, ...(s.pictureGallery ?? []).map((f) => f.libId)].filter(
        (id): id is string => Boolean(id),
      );
      const assetIds = Array.from(new Set([autoAssetId, ...studioIds].filter(Boolean)));
      const event: CalendarEventWithDraft = {
        id: action.newEventId,
        date: nextOpen(),
        time: "18:00",
        title,
        body: s.body || "",
        status: "scheduled",
        personaId: store.data.activePersonaId,
        platforms: [...(s.selectedPlatforms ?? [])],
        hashtags: [...(s.hashtags ?? [])],
        bundleSummary: "Bundle",
        projectId,
        assetIds,
        ...(s.draftId ? { draftId: s.draftId } : {}),
      };
      return {
        ...store,
        data: { ...store.data, library, calendar: { ...cal, events: [...events, event] } },
        dirty: true,
      };
    }
    // ------------------------------------------------------------------
    // Calendar scheduled execution (non-undoable; never calls pushHistory)
    // ------------------------------------------------------------------
    case "calendar/scheduleUpdate": {
      const target = store.data.calendar.events.find((e) => e.id === action.eventId);
      if (!target) return store;
      if (action.expectedOccurrence && !matchesExpectedOccurrence(target, action.expectedOccurrence)) {
        return store;
      }
      const events = store.data.calendar.events.map((e) => {
        if (e.id !== action.eventId) return e;
        const nextStatus = action.eventStatus ?? e.status;
        if (action.runState === undefined) {
          const { scheduleRun: _dropped, ...rest } = e;
          return { ...rest, status: nextStatus };
        }
        return { ...e, status: nextStatus, scheduleRun: action.runState };
      });
      const scheduleRuns = action.logEntry
        ? upsertScheduleRunLog(store.data.calendar.scheduleRuns, action.logEntry)
        : store.data.calendar.scheduleRuns;
      const affectedPlanIds = new Set<string>();
      if (target.planId) affectedPlanIds.add(target.planId);
      const plans = recomputeAffectedPlans(store.data.plans, events, affectedPlanIds);
      return {
        ...store,
        data: {
          ...store.data,
          plans,
          calendar: {
            ...store.data.calendar,
            events,
            ...(scheduleRuns !== undefined ? { scheduleRuns } : {}),
          },
        },
        dirty: action.markDirty === false ? store.dirty : true,
      };
    }
    case "calendar/scheduleRecoverStartup": {
      const normalized = normalizeCalendarTransientRuns(store.data.calendar, action.nowIso, true);
      if (!normalized.changed) return store;
      return {
        ...store,
        data: { ...store.data, calendar: normalized.calendar },
        dirty: true,
      };
    }
    case "calendar/scheduleImportNormalize": {
      const normalized = normalizeCalendarTransientRuns(store.data.calendar, action.nowIso, false);
      if (!normalized.changed) return store;
      return {
        ...store,
        data: { ...store.data, calendar: normalized.calendar },
        dirty: true,
      };
    }
    case "calendar/scheduleMarkPublished": {
      const target = store.data.calendar.events.find((e) => e.id === action.eventId);
      if (!target) return store;
      const prevRun = target.scheduleRun;
      const nextRun: CalendarScheduleRunState | undefined = prevRun
        ? {
            ...prevRun,
            state: "succeeded",
            updatedAt: action.nowIso,
            ...(action.idempotencyKey ? { idempotencyKey: action.idempotencyKey } : {}),
            ...(action.recordId ? { recordId: action.recordId } : {}),
            ...(action.publishedUrl ? { publishedUrl: action.publishedUrl } : {}),
            needsReconcile: false,
            failureKind: undefined,
            reasonCode: undefined,
            reason: undefined,
          }
        : undefined;
      const events = store.data.calendar.events.map((e) =>
        e.id === action.eventId
          ? {
              ...e,
              status: "published",
              ...(nextRun ? { scheduleRun: nextRun } : {}),
            }
          : e,
      );
      let scheduleRuns = store.data.calendar.scheduleRuns;
      if (prevRun && Array.isArray(scheduleRuns)) {
        const idx = scheduleRuns.findIndex((r) => r.runId === prevRun.runId);
        if (idx >= 0) {
          scheduleRuns = scheduleRuns.map((r, i) =>
            i === idx
              ? {
                  ...r,
                  outcome: "succeeded",
                  finishedAt: action.nowIso,
                  ...(action.publishedUrl ? { publishedUrl: action.publishedUrl } : {}),
                  failureKind: undefined,
                  reasonCode: undefined,
                  reason: undefined,
                }
              : r,
          );
        }
      }
      const affectedPlanIds = new Set<string>();
      if (target.planId) affectedPlanIds.add(target.planId);
      const plans = recomputeAffectedPlans(store.data.plans, events, affectedPlanIds);
      return {
        ...store,
        data: {
          ...store.data,
          plans,
          calendar: {
            ...store.data.calendar,
            events,
            ...(scheduleRuns !== undefined ? { scheduleRuns } : {}),
          },
        },
        dirty: true,
      };
    }
    case "calendar/scheduleCancel": {
      const target = store.data.calendar.events.find((e) => e.id === action.eventId);
      if (!target || !target.scheduleRun) return store;
      if (isScheduleRunLocked(target.scheduleRun)) {
        return withBlockedScheduleToast(store);
      }
      const nextRun: CalendarScheduleRunState = {
        ...target.scheduleRun,
        state: "canceled",
        updatedAt: action.nowIso,
        reason: "Canceled by user.",
      };
      const events = store.data.calendar.events.map((e) =>
        e.id === action.eventId ? { ...e, scheduleRun: nextRun } : e,
      );
      let scheduleRuns = store.data.calendar.scheduleRuns;
      if (Array.isArray(scheduleRuns)) {
        const idx = scheduleRuns.findIndex((r) => r.runId === nextRun.runId);
        if (idx >= 0) {
          scheduleRuns = scheduleRuns.map((r, i) =>
            i === idx
              ? { ...r, outcome: "canceled", finishedAt: action.nowIso, reason: "Canceled by user." }
              : r,
          );
        }
      }
      return {
        ...store,
        data: {
          ...store.data,
          calendar: {
            ...store.data.calendar,
            events,
            ...(scheduleRuns !== undefined ? { scheduleRuns } : {}),
          },
        },
        dirty: true,
      };
    }
    case "calendar/scheduleMarkSuperseded": {
      const target = store.data.calendar.events.find((e) => e.id === action.eventId);
      if (!target || !target.scheduleRun) return store;
      if (isScheduleRunLocked(target.scheduleRun)) {
        return withBlockedScheduleToast(store);
      }
      const scheduleRuns = markScheduleRunSuperseded(
        store.data.calendar.scheduleRuns,
        target.scheduleRun,
        action.nowIso,
      );
      const events = store.data.calendar.events.map((e) => {
        if (e.id !== action.eventId) return e;
        const { scheduleRun: _dropped, ...rest } = e;
        return rest;
      });
      return {
        ...store,
        data: {
          ...store.data,
          calendar: {
            ...store.data.calendar,
            events,
            ...(scheduleRuns !== undefined ? { scheduleRuns } : {}),
          },
        },
        dirty: true,
      };
    }
    case "canvas/setSkillOpen": {
      if ((store.ui.canvasSkillOpen ?? false) === action.open) return store;
      return { ...store, ui: { ...store.ui, canvasSkillOpen: action.open } };
    }
    case "canvas/setSkillQuery": {
      if ((store.ui.canvasSkillQuery ?? "") === action.text) return store;
      return { ...store, ui: { ...store.ui, canvasSkillQuery: action.text } };
    }
    case "canvas/toggleSkill": {
      const skills = store.data.canvas.skills ?? [];
      if (!skills.some((sk) => sk.id === action.skillId)) {
        warnInvalid(`canvas/toggleSkill: unknown skillId "${action.skillId}"`);
        return store;
      }
      const nextSkills = skills.map((sk) => (sk.id === action.skillId ? { ...sk, enabled: !sk.enabled } : sk));
      return { ...store, data: { ...store.data, canvas: { ...store.data.canvas, skills: nextSkills } }, dirty: true };
    }
    case "canvas/setNodeLocked": {
      const board = store.data.canvas.boards.find((b) => b.id === action.boardId);
      if (!board) {
        warnInvalid(`canvas/setNodeLocked: unknown boardId "${action.boardId}"`);
        return store;
      }
      const node = (board.nodes ?? []).find((n) => n.id === action.nodeId);
      if (!node) {
        warnInvalid(`canvas/setNodeLocked: unknown nodeId "${action.nodeId}"`);
        return store;
      }
      const nextLocked = action.locked === undefined ? !node.locked : action.locked;
      if (nextLocked === node.locked) return store;
      const nodes = (board.nodes ?? []).map((n) => (n.id === action.nodeId ? { ...n, locked: nextLocked } : n));
      const boards = store.data.canvas.boards.map((b) => (b.id === action.boardId ? { ...b, nodes } : b));
      return { ...store, data: { ...store.data, canvas: { ...store.data.canvas, boards } }, dirty: true };
    }
    case "canvas/removeNodes": {
      const board = store.data.canvas.boards.find((b) => b.id === action.boardId);
      if (!board) {
        warnInvalid(`canvas/removeNodes: unknown boardId "${action.boardId}"`);
        return store;
      }
      const drop = new Set(action.nodeIds ?? []);
      if (!drop.size || !(board.nodes ?? []).some((n) => drop.has(n.id))) return store;
      const nodes = (board.nodes ?? [])
        .filter((n) => !drop.has(n.id))
        .map((n) => {
          const nd = n as CanvasNodeWithDraft;
          if (!nd.referencedNodeIds?.some((rid) => drop.has(rid))) return n;
          return { ...nd, referencedNodeIds: nd.referencedNodeIds.filter((rid) => !drop.has(rid)) };
        });
      const wires = (board.wires ?? []).filter((w) => !drop.has(w.from) && !drop.has(w.to));
      const selectedNodeIds = (board.selectedNodeIds ?? []).filter((id) => !drop.has(id));
      const boards = store.data.canvas.boards.map((b) =>
        b.id === action.boardId ? { ...b, nodes, wires, selectedNodeIds } : b,
      );
      // 原型 #canvasFloatDeleteBtn / #canvasDeleteNodeBtn：pushUndoSnapshot('Remove node')。
      return {
        ...store,
        ...pushHistory(store, "Remove node"),
        data: { ...store.data, canvas: { ...store.data.canvas, boards } },
        dirty: true,
      };
    }
    case "ui/selectWire": {
      if ((store.ui.selectedWireId ?? "") === action.wireId) return store;
      return { ...store, ui: { ...store.ui, selectedWireId: action.wireId } };
    }
    case "canvas/setActiveBoard": {
      if (!store.data.canvas.boards.some((b) => b.id === action.boardId)) {
        warnInvalid(`canvas/setActiveBoard: unknown boardId "${action.boardId}"`);
        return store;
      }
      if (store.data.canvas.activeBoardId === action.boardId) return store;
      return {
        ...store,
        data: { ...store.data, canvas: { ...store.data.canvas, activeBoardId: action.boardId } },
        dirty: true,
      };
    }
    case "canvas/renameBoard": {
      const board = store.data.canvas.boards.find((b) => b.id === action.boardId);
      if (!board) {
        warnInvalid(`canvas/renameBoard: unknown boardId "${action.boardId}"`);
        return store;
      }
      const name = action.name.trim().slice(0, 48);
      if (!name || name === board.name) return store;
      const boards = store.data.canvas.boards.map((b) =>
        b.id === action.boardId ? { ...b, name } : b,
      );
      return { ...store, data: { ...store.data, canvas: { ...store.data.canvas, boards } }, dirty: true };
    }
    case "canvas/createBoard": {
      const nb = action.board;
      if (!nb?.id) {
        warnInvalid("canvas/createBoard: missing board id");
        return store;
      }
      if (store.data.canvas.boards.some((b) => b.id === nb.id)) {
        warnInvalid(`canvas/createBoard: duplicate boardId "${nb.id}"`);
        return store;
      }
      return {
        ...store,
        data: {
          ...store.data,
          canvas: {
            ...store.data.canvas,
            boards: [...store.data.canvas.boards, nb],
            activeBoardId: nb.id,
          },
        },
        dirty: true,
      };
    }
    case "canvas/deleteBoard": {
      const boards = store.data.canvas.boards;
      if (boards.length <= 1) return store;
      if (!boards.some((b) => b.id === action.boardId)) {
        warnInvalid(`canvas/deleteBoard: unknown boardId "${action.boardId}"`);
        return store;
      }
      if (action.fallbackBoardId === action.boardId || !boards.some((b) => b.id === action.fallbackBoardId)) {
        warnInvalid(`canvas/deleteBoard: invalid fallbackBoardId "${action.fallbackBoardId}"`);
        return store;
      }
      const nextBoards = boards.filter((b) => b.id !== action.boardId);
      return {
        ...store,
        data: {
          ...store.data,
          canvas: { ...store.data.canvas, boards: nextBoards, activeBoardId: action.fallbackBoardId },
        },
        dirty: true,
      };
    }
    case "canvas/setTool": {
      const board = store.data.canvas.boards.find((b) => b.id === action.boardId);
      if (!board) {
        warnInvalid(`canvas/setTool: unknown boardId "${action.boardId}"`);
        return store;
      }
      if (board.tool === action.tool) return store;
      const boards = store.data.canvas.boards.map((b) =>
        b.id === action.boardId ? { ...b, tool: action.tool } : b,
      );
      return { ...store, data: { ...store.data, canvas: { ...store.data.canvas, boards } }, dirty: true };
    }
    case "canvas/toggleSnap": {
      const board = store.data.canvas.boards.find((b) => b.id === action.boardId);
      if (!board) {
        warnInvalid(`canvas/toggleSnap: unknown boardId "${action.boardId}"`);
        return store;
      }
      const boards = store.data.canvas.boards.map((b) =>
        b.id === action.boardId ? { ...b, snapToGrid: !b.snapToGrid } : b,
      );
      return { ...store, data: { ...store.data, canvas: { ...store.data.canvas, boards } }, dirty: true };
    }
    case "canvas/layoutNodes": {
      const board = store.data.canvas.boards.find((b) => b.id === action.boardId);
      if (!board) {
        warnInvalid(`canvas/layoutNodes: unknown boardId "${action.boardId}"`);
        return store;
      }
      const allNodes = board.nodes ?? [];
      const targetSet = action.nodeIds && action.nodeIds.length > 0
        ? new Set(action.nodeIds)
        : new Set(allNodes.map((n) => n.id));
      const targets = allNodes.filter((n) => targetSet.has(n.id));
      if (!targets.length) return store;
      const coords = new Map<string, { x: number; y: number }>();
      if (action.mode === "left") {
        const minX = Math.min(...targets.map((n) => n.x));
        const sorted = [...targets].sort((a, b) => a.y - b.y);
        let curY = sorted[0].y;
        sorted.forEach((n, idx) => {
          if (idx > 0) curY += 210;
          coords.set(n.id, { x: minX, y: curY });
        });
      } else {
        targets.forEach((n, idx) => {
          coords.set(n.id, {
            x: 60 + (idx % 3) * 320,
            y: 70 + Math.floor(idx / 3) * 240,
          });
        });
      }
      const nextNodes = allNodes.map((n) => {
        const pos = coords.get(n.id);
        return pos ? { ...n, x: pos.x, y: pos.y } : n;
      });
      const boards = store.data.canvas.boards.map((b) =>
        b.id === action.boardId ? { ...b, nodes: nextNodes } : b,
      );
      return {
        ...store,
        ...pushHistory(store, "Align Canvas layout"),
        data: { ...store.data, canvas: { ...store.data.canvas, boards } },
        dirty: true,
      };
    }
    case "canvas/createFrame": {
      const board = store.data.canvas.boards.find((b) => b.id === action.boardId);
      if (!board) {
        warnInvalid(`canvas/createFrame: unknown boardId "${action.boardId}"`);
        return store;
      }
      const fr = action.frame;
      if (!fr?.id) {
        warnInvalid("canvas/createFrame: missing frame id");
        return store;
      }
      if ((board.frames ?? []).some((f) => f.id === fr.id)) {
        warnInvalid(`canvas/createFrame: duplicate frameId "${fr.id}"`);
        return store;
      }
      const frames = [...(board.frames ?? []), fr];
      const boards = store.data.canvas.boards.map((b) =>
        b.id === action.boardId
          ? {
              ...b,
              frames,
              ...(action.select ? { selectedFrameId: fr.id, selectedNodeIds: [] } : {}),
            }
          : b,
      );
      return {
        ...store,
        ...pushHistory(store, "Add Canvas frame"),
        data: { ...store.data, canvas: { ...store.data.canvas, boards } },
        dirty: true,
      };
    }
    case "canvas/updateFrame": {
      const board = store.data.canvas.boards.find((b) => b.id === action.boardId);
      if (!board) {
        warnInvalid(`canvas/updateFrame: unknown boardId "${action.boardId}"`);
        return store;
      }
      if (!(board.frames ?? []).some((f) => f.id === action.frameId)) {
        warnInvalid(`canvas/updateFrame: unknown frameId "${action.frameId}"`);
        return store;
      }
      const frames = (board.frames ?? []).map((f) =>
        f.id === action.frameId ? { ...f, ...action.patch } : f,
      );
      const boards = store.data.canvas.boards.map((b) =>
        b.id === action.boardId ? { ...b, frames } : b,
      );
      return { ...store, data: { ...store.data, canvas: { ...store.data.canvas, boards } }, dirty: true };
    }
    case "canvas/deleteFrame": {
      const board = store.data.canvas.boards.find((b) => b.id === action.boardId);
      if (!board) {
        warnInvalid(`canvas/deleteFrame: unknown boardId "${action.boardId}"`);
        return store;
      }
      if (!(board.frames ?? []).some((f) => f.id === action.frameId)) return store;
      const frames = (board.frames ?? []).filter((f) => f.id !== action.frameId);
      const boards = store.data.canvas.boards.map((b) =>
        b.id === action.boardId
          ? { ...b, frames, ...(b.selectedFrameId === action.frameId ? { selectedFrameId: "" } : {}) }
          : b,
      );
      return {
        ...store,
        ...pushHistory(store, "Delete Canvas frame"),
        data: { ...store.data, canvas: { ...store.data.canvas, boards } },
        dirty: true,
      };
    }
    case "canvas/selectFrame": {
      const board = store.data.canvas.boards.find((b) => b.id === action.boardId);
      if (!board) {
        warnInvalid(`canvas/selectFrame: unknown boardId "${action.boardId}"`);
        return store;
      }
      if (action.frameId && !(board.frames ?? []).some((f) => f.id === action.frameId)) {
        warnInvalid(`canvas/selectFrame: unknown frameId "${action.frameId}"`);
        return store;
      }
      const nextFrameId = action.frameId || "";
      const clearNodes = nextFrameId !== "" && (board.selectedNodeIds?.length ?? 0) > 0;
      if ((board.selectedFrameId ?? "") === nextFrameId && !clearNodes) return store;
      const boards = store.data.canvas.boards.map((b) =>
        b.id === action.boardId
          ? { ...b, selectedFrameId: nextFrameId, ...(nextFrameId ? { selectedNodeIds: [] } : {}) }
          : b,
      );
      return { ...store, data: { ...store.data, canvas: { ...store.data.canvas, boards } } };
    }
    case "canvas/duplicateNodes": {
      const board = store.data.canvas.boards.find((b) => b.id === action.boardId);
      if (!board) {
        warnInvalid(`canvas/duplicateNodes: unknown boardId "${action.boardId}"`);
        return store;
      }
      const existingIds = new Set((board.nodes ?? []).map((n) => n.id));
      const copies = (action.nodes ?? []).filter((n) => {
        if (!n?.id || existingIds.has(n.id)) return false;
        existingIds.add(n.id);
        return true;
      });
      if (!copies.length) return store;
      const nodes = [...(board.nodes ?? []), ...copies];
      const selectedNodeIds = copies.map((n) => n.id);
      const boards = store.data.canvas.boards.map((b) =>
        b.id === action.boardId ? { ...b, nodes, selectedNodeIds, selectedFrameId: "" } : b,
      );
      return {
        ...store,
        ...pushHistory(store, "Duplicate Canvas nodes"),
        data: { ...store.data, canvas: { ...store.data.canvas, boards } },
        dirty: true,
      };
    }
    case "canvas/deleteWire": {
      const board = store.data.canvas.boards.find((b) => b.id === action.boardId);
      if (!board) {
        warnInvalid(`canvas/deleteWire: unknown boardId "${action.boardId}"`);
        return store;
      }
      if (!(board.wires ?? []).some((w) => w.id === action.wireId)) return store;
      const wires = (board.wires ?? []).filter((w) => w.id !== action.wireId);
      const boards = store.data.canvas.boards.map((b) =>
        b.id === action.boardId ? { ...b, wires } : b,
      );
      return {
        ...store,
        ...pushHistory(store, "Disconnect wire"),
        data: { ...store.data, canvas: { ...store.data.canvas, boards } },
        dirty: true,
      };
    }
    case "canvas/scaffoldCluster": {
      const board = store.data.canvas.boards.find((b) => b.id === action.boardId);
      if (!board) {
        warnInvalid(`canvas/scaffoldCluster: unknown boardId "${action.boardId}"`);
        return store;
      }
      const existingNodeIds = new Set((board.nodes ?? []).map((n) => n.id));
      const newNodes = (action.nodes ?? []).filter((n) => {
        if (!n?.id || existingNodeIds.has(n.id)) return false;
        existingNodeIds.add(n.id);
        return true;
      });
      if (!newNodes.length) return store;
      const existingWireIds = new Set((board.wires ?? []).map((w) => w.id));
      const newWires = (action.wires ?? []).filter((w) => {
        if (!w?.id || existingWireIds.has(w.id)) return false;
        if (!existingNodeIds.has(w.from) || !existingNodeIds.has(w.to) || w.from === w.to) return false;
        existingWireIds.add(w.id);
        return true;
      });
      const boards = store.data.canvas.boards.map((b) =>
        b.id === action.boardId
          ? {
              ...b,
              nodes: [...(b.nodes ?? []), ...newNodes],
              wires: [...(b.wires ?? []), ...newWires],
              selectedNodeIds: [...action.selectNodeIds],
              selectedFrameId: "",
            }
          : b,
      );
      return {
        ...store,
        ...pushHistory(store, "Scaffold Canvas cluster"),
        data: { ...store.data, canvas: { ...store.data.canvas, boards } },
        dirty: true,
      };
    }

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
        data: {
          ...action.data,
          workflows: finalizeInterruptedWorkflowRuns(action.data.workflows),
        },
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
