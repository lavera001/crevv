/**
 * initial.ts — Clean empty default workspace state.
 *
 * Production launches, corrupt-archive fallbacks, field repairs, and Settings
 * Reset all start from an empty workspace with zero sample user content.
 * Built-in catalogs (plugins and community templates) are preserved with no
 * fabricated saved/installed/key/latency state.
 */

import {
  MOCK_COMMUNITY,
  MOCK_PLUGINS,
  getLocalTodayParts,
} from "../../bridge-contract.draft";
import type { WorkbenchData, WorkbenchUi } from "./types";

export function createDefaultPlugins() {
  return MOCK_PLUGINS.map((p) => ({
    ...p,
    enabled: false,
    installed: false,
    status: "Not Installed",
    keyId: "",
    lastPing: "",
  }));
}

export function createDefaultCommunity() {
  return MOCK_COMMUNITY.map((tpl) => ({
    ...tpl,
    saved: false,
  }));
}

export function createEmptyStudio() {
  return {
    videoShots: [],
    musicBpm: 88,
    audioTranscript: "",
    musicPrompt: "",
    mode: "write" as const,
    writeScenario: "article",
    postHabit: "text-pics",
    bundleLayers: { write: true, picture: true, video: false, audio: false, music: false },
    title: "",
    body: "",
    hashtags: [],
    pictureGallery: [],
    selectedPlatforms: [],
    rightTab: "distribute" as const,
    genPrompts: { write: "", picture: "", video: "", audio: "", music: "" },
    formatPinned: false,
    formatsOpen: false,
    writeCraftOpen: false,
    lastChecks: null,
  };
}

export function createEmptyCanvas() {
  return {
    activeBoardId: "",
    sideTab: "craft" as const,
    inspectorOpen: true,
    searchQuery: "",
    nodeComposerPreset: "",
    skills: [],
    boards: [],
  };
}

export function createEmptyCalendar(localToday = getLocalTodayParts()) {
  return {
    year: localToday.year,
    month: localToday.month,
    todayIso: localToday.todayIso,
    focusedDate: localToday.todayIso,
    viewMode: "month" as const,
    agendaScope: "all" as const,
    personaFilter: "all",
    platformFilter: "all",
    statusFilter: "all",
    searchQuery: "",
    events: [],
  };
}

export function createDefaultSettings() {
  return {
    section: "models",
    activeCliId: "",
    providerTab: "local-cli",
    selectedProviderId: "anthropic",
    showAvailableClis: true,
    cliSearch: "",
    rescanMessage: "",
    memoryModel: "",
    selectedMediaProviderId: "aihubmix",
    showComingSoonMedia: true,
    showMediaDefaults: false,
    memoryEnabled: true,
    memorySearch: "",
    platformClis: [],
    memoryEntries: [],
    installedClis: [],
    apiKeys: [],
    general: {
      language: "en",
      defaultMode: "write",
      timezone: "Asia/Taipei (UTC+8)",
      dateFormat: "24-hour (YYYY-MM-DD)",
      density: "standard",
      fontScale: "standard",
      autoSave: true,
    },
    instructions: "",
    mediaEngines: {
      picture: "",
      pictureRatio: "4:5 Portrait",
      video: "",
      videoLockStrictness: "High (Outfit + Face Lock)",
      audio: "",
      audioLufs: "-16 LUFS (Podcast Standard)",
      music: "",
      fallbackProvider: true,
    },
    mcpServers: [],
    privacyLocalFirst: true,
    privacyRedactPii: true,
  };
}

export function createInitialWorkbenchData(): WorkbenchData {
  const localToday = getLocalTodayParts();
  return {
    activeNav: "home",
    sidebarCollapsed: false,
    recentExpanded: true,
    workspaces: [],
    projects: [],
    personas: [],
    activeWorkspaceId: "",
    activeProjectId: "",
    activePersonaId: "",
    chatThreads: [],
    activeThreadId: "",
    homeComposerDraft: "",
    homeComposerIntent: "quick",
    homeEngineId: "cli-crevv",
    homeLinkedTools: [],
    chatAttachedIds: [],
    homeLocalFiles: [],
    studio: createEmptyStudio(),
    studioByProject: {},
    canvas: createEmptyCanvas(),
    library: [],
    libraryProjectFilter: "all",
    libraryViewMode: "grid",
    libraryFilter: "all",
    libraryScheduleFilter: "any",
    libraryPinnedOnly: false,
    librarySearch: "",
    librarySelectedIds: [],
    libraryPlayingId: null,
    calendar: createEmptyCalendar(localToday),
    plans: [],
    activePlanId: "",
    workflows: [],
    activeWorkflowId: "",
    workflowRunStep: 0,
    closedLoop: {
      activeStageTab: "all",
      selectedSignalId: "",
      signals: [],
      analytics: [],
    },
    community: createDefaultCommunity(),
    communityFilter: "all",
    communitySearch: "",
    communitySavedOnly: false,
    communitySort: "remixes",
    plugins: createDefaultPlugins(),
    settings: createDefaultSettings(),
    notifications: [],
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
