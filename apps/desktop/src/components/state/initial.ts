/**
 * initial.ts — store 初始值（SPEC-DESKTOP-STATE-001 §4「初始值」）
 *
 * 负责：从冻结 mock（MOCK_WORKBENCH 等）生成 WorkbenchData + WorkbenchUi，
 * 保证外观与当前 main 一致；补齐 WorkbenchData 相对 WorkbenchState 的新增
 * 字段默认值（composer 草稿、意图、附件、activeThreadId、plans/activePlanId、
 * activeWorkflowId 等）。不修改 mock 内容本身。
 * 不负责：reducer（reducer.ts）；持久化（CV-52）。
 * 存在理由：CV-48～CV-52 拿到的初始态必须与页面当前直读的 MOCK_* 完全一致，
 * 换数据源时外观零漂移。
 */

import { MOCK_WORKBENCH, addDaysLocalIso, getLocalTodayParts } from "../../bridge-contract.draft";
import type { WorkbenchData, WorkbenchUi } from "./types";

export function createInitialWorkbenchData(): WorkbenchData {
  const wb = MOCK_WORKBENCH;
  const localToday = getLocalTodayParts();
  const sampleOffsets = [0, 2, -2, 4];
  const calendar = {
    ...wb.calendar,
    year: localToday.year,
    month: localToday.month,
    todayIso: localToday.todayIso,
    focusedDate: localToday.todayIso,
    events: wb.calendar.events.map((ev, idx) =>
      idx < sampleOffsets.length ? { ...ev, date: addDaysLocalIso(localToday.todayIso, sampleOffsets[idx]) } : ev,
    ),
  };
  const plans = wb.campaigns.map((plan, idx) => ({
    ...plan,
    startDate: addDaysLocalIso(localToday.todayIso, idx === 0 ? 1 : 3),
  }));
  return {
    // 导航与外壳
    activeNav: "home",
    sidebarCollapsed: false,
    recentExpanded: true,
    // 工作区 / 项目 / 人设（严格双向映射：Maya Creates ↔ Maya Space, Harbor Fiction Desk ↔ Editorial Lab）
    workspaces: wb.workspaces.map((ws) => ({
      ...ws,
      personaId: ws.id === "ws-editorial" ? "per-noir" : "per-maya",
    })),
    projects: wb.projects.map((p) => {
      if (p.id === "prj-2" || p.id === "prj-3") {
        return { ...p, workspaceId: "ws-editorial", personaId: "per-noir" };
      }
      return { ...p, workspaceId: "ws-personal", personaId: "per-maya" };
    }),
    personas: wb.personas.map((per) => ({
      ...per,
      workspaceId: per.id === "per-noir" ? "ws-editorial" : "ws-personal",
      accounts: {},
    })),
    activeWorkspaceId: wb.activeWorkspaceId,
    activeProjectId: wb.activeProjectId,
    activePersonaId: wb.activePersonaId,
    // Home
    chatThreads: wb.chatThreads ?? [],
    activeThreadId: wb.chatThreads?.[0]?.id ?? "",
    homeComposerDraft: "",
    homeComposerIntent: "quick",
    homeEngineId: wb.homeEngineId ?? "cli-crevv",
    homeLinkedTools: wb.homeLinkedTools ?? [],
    chatAttachedIds: [],
    homeLocalFiles: wb.homeLocalFiles,
    // Studio / Canvas / Library
    studio: wb.studio,
    studioByProject: wb.studioByProject,
    canvas: wb.canvas,
    library: wb.library,
    libraryProjectFilter: wb.libraryProjectFilter,
    libraryViewMode: wb.libraryViewMode,
    libraryFilter: wb.libraryFilter ?? "all",
    libraryScheduleFilter: "any",
    libraryPinnedOnly: wb.libraryPinnedOnly ?? false,
    librarySearch: wb.librarySearch ?? "",
    librarySelectedIds: wb.librarySelectedIds ?? [],
    libraryPlayingId: null,
    // Calendar / Campaigns / Workflows
    calendar,
    plans,
    activePlanId: wb.campaigns[0]?.id ?? "",
    workflows: wb.workflows,
    activeWorkflowId: wb.workflows[0]?.id ?? "",
    workflowRunStep: wb.workflowRunStep ?? 0,
    closedLoop: wb.closedLoop,
    // Community / Plugins / Settings
    community: wb.community,
    communityFilter: "all",
    communitySearch: "",
    communitySavedOnly: false,
    communitySort: "remixes",
    plugins: wb.plugins,
    settings: {
      ...wb.settings,
      activeCliId: "",
      installedClis: [],
      apiKeys: [],
      platformClis: (wb.settings.platformClis ?? []).map((pc) => ({
        ...pc,
        ver: "",
        status: "Not scanned",
      })),
    },
    notifications: wb.notifications ?? [],
  };
}

export function createInitialWorkbenchUi(): WorkbenchUi {
  return {
    openDialog: null,
    dialogPayload: null,
    accountFlyoutOpen: false,
    mobileNavOpen: false,
    homePopover: null,
    canvasSkillOpen: false,
    selectedWireId: "",
    toast: null,
    pendingConfirms: {},
    pluginsFilter: "all",
    pluginsSearch: "",
    workflowMoreOpen: false,
  };
}
