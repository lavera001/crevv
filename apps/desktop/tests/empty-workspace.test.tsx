import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, flushEffects, render } from "./render-utils";
import { BridgeCallError, errorHint, setInvoke } from "../src/bridge";
import { Sidebar } from "../src/components/Sidebar";
import { DialogHost } from "../src/components/dialogs/DialogHost";
import { WorkbenchProvider } from "../src/components/state/WorkbenchProvider";
import { createEmptyStudio, createInitialWorkbenchData } from "../src/components/state/initial";
import {
  CORRUPTION_NOTICE,
  loadWorkbench,
  resetLocalSaveForTests,
  validateWorkbenchData,
} from "../src/components/state/localSave";
import {
  SAMPLE_MIGRATION_MARKER_KEY,
  SAMPLE_PURGE_MIGRATION_MARKER_KEY,
  buildLegacyFactorySample,
  isLegacyFactorySample,
  maybeMigrateLegacySampleArchive,
  type MigrationMarkerStorage,
} from "../src/components/state/sampleMigration";
import { CalendarView } from "../src/components/views/calendar";
import { CampaignsView } from "../src/components/views/campaigns";
import { CanvasView } from "../src/components/views/canvas";
import { CommunityView } from "../src/components/views/community";
import { HomeView } from "../src/components/views/home";
import { LibraryView } from "../src/components/views/library";
import { PersonaView } from "../src/components/views/persona";
import { PluginsView } from "../src/components/views/plugins";
import { ProjectView } from "../src/components/views/project";
import { SettingsView } from "../src/components/views/settings";
import { StudioView, suggestHashtagsForContext } from "../src/components/views/studio";
import { WorkflowsView } from "../src/components/views/workflows";
import { isSecretLockedError, parseSecretLockedError } from "../src/lib/draftSession";
import { isDraftNotFoundError } from "../src/lib/draftSync";
import { LANGUAGE_OPTIONS, normalizeLanguageCode } from "../src/lib/language";
import {
  LEGACY_STEP_PAUSED_SENTINEL,
  STEP_PAUSED_SENTINEL,
  computeRunStatus,
} from "../src/lib/workflowRunner";

function memoryStorage(): MigrationMarkerStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
  };
}

afterEach(() => {
  cleanup();
  resetLocalSaveForTests();
  vi.restoreAllMocks();
});

describe("Empty workspace defaults and safe rendering", () => {
  it("creates an empty workspace with clean built-in catalogs", () => {
    const data = createInitialWorkbenchData();
    expect(data.workspaces).toEqual([]);
    expect(data.projects).toEqual([]);
    expect(data.personas).toEqual([]);
    expect(data.chatThreads).toEqual([]);
    expect(data.homeLocalFiles).toEqual([]);
    expect(data.homeLinkedTools).toEqual([]);
    expect(data.studio).toEqual(createEmptyStudio());
    expect(data.studioByProject).toEqual({});
    expect(data.canvas.boards).toEqual([]);
    expect(data.canvas.skills).toEqual([]);
    expect(data.library).toEqual([]);
    expect(data.calendar.events).toEqual([]);
    expect(data.plans).toEqual([]);
    expect(data.workflows).toEqual([]);
    expect(data.closedLoop.signals).toEqual([]);
    expect(data.closedLoop.analytics).toEqual([]);
    expect(data.closedLoop.selectedSignalId).toBe("");
    expect(data.notifications).toEqual([]);
    expect(data.community).toEqual([]);
    expect(data.settings.apiKeys).toEqual([]);
    expect(data.settings.installedClis).toEqual([]);
    expect(data.settings.memoryEntries).toEqual([]);
    expect(data.settings.mcpServers).toEqual([]);
    expect(data.plugins.length).toBeGreaterThan(0);
    for (const p of data.plugins) {
      expect(p.installed).toBe(false);
      expect(p.enabled).toBe(false);
      expect(p.status).toBe("Not Installed");
      expect(p.keyId).toBe("");
      expect(p.lastPing).toBe("");
    }
    const validated = validateWorkbenchData(data);
    expect(validated?.repaired).toEqual([]);
  });

  it("loads a core minimal reset workbench envelope with zero repairs and no corruption notice", async () => {
    const coreMinimal = {
      schemaVersion: 1,
      savedAt: "2026-01-01T00:00:00.000Z",
      data: {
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
        studio: {
          videoShots: [],
          musicBpm: 88,
          audioTranscript: "",
          musicPrompt: "",
          mode: "write",
          writeScenario: "article",
          postHabit: "text-pics",
          bundleLayers: { write: true, picture: true, video: false, audio: false, music: false },
          title: "",
          body: "",
          hashtags: [],
          pictureGallery: [],
          selectedPlatforms: [],
          rightTab: "distribute",
          genPrompts: { write: "", picture: "", video: "", audio: "", music: "" },
          formatPinned: false,
          formatsOpen: false,
          writeCraftOpen: false,
          lastChecks: null,
        },
        studioByProject: {},
        canvas: {
          activeBoardId: "",
          sideTab: "craft",
          inspectorOpen: true,
          searchQuery: "",
          nodeComposerPreset: "",
          skills: [],
          boards: [],
        },
        library: [],
        libraryProjectFilter: "all",
        libraryViewMode: "grid",
        libraryFilter: "all",
        libraryScheduleFilter: "any",
        libraryPinnedOnly: false,
        librarySearch: "",
        librarySelectedIds: [],
        libraryPlayingId: null,
        calendar: {
          year: 2026,
          month: 0,
          todayIso: "2026-01-01",
          focusedDate: "2026-01-01",
          viewMode: "month",
          agendaScope: "all",
          personaFilter: "all",
          platformFilter: "all",
          statusFilter: "all",
          searchQuery: "",
          events: [],
        },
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
        community: [],
        communityFilter: "all",
        communitySearch: "",
        communitySavedOnly: false,
        communitySort: "remixes",
        plugins: [],
        settings: {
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
        },
        notifications: [],
      },
    };
    const envelope = JSON.stringify(coreMinimal);
    setInvoke(async (cmd) => {
      if (cmd === "bridge_workbench_read") return { ok: true, result: { main: envelope, backup: null } };
      return { ok: true, result: {} };
    });
    const res = await loadWorkbench({ migrationStorage: memoryStorage() });
    expect(res.source).toBe("archive");
    expect(res.recovered).toBe(false);
    expect(res.repaired).toEqual([]);
    expect(res.notice).toBeNull();
  });

  it("mounts Sidebar, all views, and DialogHost safely with an empty workspace", async () => {
    setInvoke(async () => ({ ok: true, result: { main: null, backup: null, engines: [], drafts: [], events: [] } }));
    const views = [
      <Sidebar key="sidebar" active="home" onNavigate={() => {}} />,
      <HomeView key="home" />,
      <StudioView key="studio" />,
      <CanvasView key="canvas" />,
      <LibraryView key="library" />,
      <CalendarView key="calendar" />,
      <CampaignsView key="campaigns" />,
      <PersonaView key="persona" />,
      <WorkflowsView key="workflows" />,
      <CommunityView key="community" />,
      <PluginsView key="plugins" />,
      <SettingsView key="settings" />,
      <ProjectView key="project" />,
      <DialogHost key="dialogs" />,
    ];

    for (const view of views) {
      render(<WorkbenchProvider>{view}</WorkbenchProvider>);
      await flushEffects();
      cleanup();
    }
  });

  it("renders Community view with an empty state when community list is empty", async () => {
    setInvoke(async () => ({ ok: true, result: { main: null, backup: null, engines: [], drafts: [], events: [] } }));
    const { getByTestId } = render(
      <WorkbenchProvider>
        <CommunityView />
      </WorkbenchProvider>,
    );
    await flushEffects();
    const grid = getByTestId("comCardsGrid");
    expect(grid.textContent).toContain("No community workflows yet.");
    expect(grid.querySelector('[data-testid="com-card-0"]')).toBeNull();
  });
});

describe("One-time legacy sample archive migration (v2 precise purge)", () => {
  it("clears an unmodified factory sample archive completely while preserving settings and plugins", async () => {
    const sample = buildLegacyFactorySample("2026-12-20");
    sample.settings.general.language = "zh-Hant";
    const expectedPlugins = structuredClone(sample.plugins);
    const envelope = JSON.stringify({
      schemaVersion: 1,
      savedAt: "2026-12-20T00:00:00.000Z",
      data: sample,
    });
    const writes: Array<{ payload: string; repair: boolean }> = [];
    setInvoke(async (cmd, args) => {
      if (cmd === "bridge_workbench_read") {
        return { ok: true, result: { main: envelope, backup: null } };
      }
      if (cmd === "bridge_workbench_write") {
        const params = (args as { params: { payload: string; repair: boolean } }).params;
        writes.push(params);
        return { ok: true, result: {} };
      }
      return { ok: true, result: {} };
    });

    const storage = memoryStorage();
    const res = await loadWorkbench({ migrationStorage: storage });
    expect(res.migrated).toBe(true);
    expect(res.notice).toBeNull();
    expect(res.data.workspaces).toEqual([]);
    expect(res.data.projects).toEqual([]);
    expect(res.data.personas).toEqual([]);
    expect(res.data.plans).toEqual([]);
    expect(res.data.library).toEqual([]);
    expect(res.data.workflows).toEqual([]);
    expect(res.data.community).toEqual([]);
    expect(res.data.canvas.boards).toEqual([]);
    expect(res.data.canvas.skills).toEqual([]);
    expect(res.data.canvas.activeBoardId).toBe("");
    expect(res.data.calendar.events).toEqual([]);
    expect(res.data.chatThreads).toEqual([]);
    expect(res.data.notifications).toEqual([]);
    expect(res.data.homeLocalFiles).toEqual([]);
    expect(res.data.homeLinkedTools).toEqual([]);
    expect(res.data.closedLoop.signals).toEqual([]);
    expect(res.data.closedLoop.analytics).toEqual([]);
    expect(res.data.closedLoop.selectedSignalId).toBe("");
    expect(res.data.studio).toEqual(createEmptyStudio());
    expect(res.data.studioByProject).toEqual({});
    expect(res.data.activeWorkspaceId).toBe("");
    expect(res.data.activeProjectId).toBe("");
    expect(res.data.activePersonaId).toBe("");
    expect(res.data.activePlanId).toBe("");
    expect(res.data.activeWorkflowId).toBe("");
    expect(res.data.activeThreadId).toBe("");
    expect(res.data.libraryPlayingId).toBeNull();
    expect(res.data.librarySelectedIds).toEqual([]);
    expect(res.data.chatAttachedIds).toEqual([]);
    expect(res.data.settings.general.language).toBe("zh-Hant");
    expect(res.data.plugins).toEqual(expectedPlugins);
    expect(writes).toHaveLength(1);
    expect(writes[0].repair).toBe(false);
    expect(storage.map.get(SAMPLE_PURGE_MIGRATION_MARKER_KEY)).toBe("1");

    // Second startup does not re-run v2 migration (idempotent).
    const second = maybeMigrateLegacySampleArchive(sample, { storage });
    expect(second.migrated).toBe(false);
    expect(second.data.workspaces.length).toBeGreaterThan(0);
  });

  it("matches factory sample across rolled-over dates while rejecting wrong offsets", () => {
    const sample = buildLegacyFactorySample("2026-12-10");
    expect(isLegacyFactorySample(sample)).toBe(true);

    const badOffset = structuredClone(sample);
    badOffset.calendar.events[0].date = "2026-12-11";
    expect(isLegacyFactorySample(badOffset)).toBe(false);
  });

  it("runs even when v1 marker exists, purges unchanged samples, keeps user items/edits/settings, and fixes pointers", () => {
    const sample = buildLegacyFactorySample("2026-12-28");
    const mixed = structuredClone(sample);
    // Simulate a user who edited one factory project and added content in several modules.
    mixed.projects[0].name = "My Real Project";
    mixed.projects.push({
      ...structuredClone(sample.projects[1]),
      id: "prj-user-1",
      name: "User Project",
    });
    mixed.personas.push({
      ...structuredClone(sample.personas[0]),
      id: "per-user-1",
      name: "User Persona",
    });
    mixed.library.push({
      ...structuredClone(sample.library[0]),
      id: "lib-user-1",
      title: "User Asset",
    });
    mixed.workflows.push({
      ...structuredClone(sample.workflows[0]),
      id: "wf-user-1",
      name: "User Workflow",
    });
    mixed.chatThreads.push({
      ...structuredClone(sample.chatThreads[0]),
      id: "th-user-1",
      title: "User Thread",
    });
    // Simulate post-v1 createDefaultCommunity() saved:false entries alongside a toggled factory item and user share.
    mixed.community = mixed.community.map((tpl) => {
      if (tpl.id === "com-1" || tpl.id === "com-4") return { ...tpl, saved: false };
      if (tpl.id === "com-2") return { ...tpl, saved: true };
      return tpl;
    });
    mixed.community.push({
      ...structuredClone(sample.community[0]),
      id: "com-share-1700000000000",
      title: "My Shared Workflow",
    });
    mixed.homeLinkedTools.push({ kind: "mcp", id: "mcp-user-1", name: "User MCP" });
    mixed.studioByProject["prj-user-1"] = structuredClone(sample.studio);
    mixed.studio = { ...structuredClone(sample.studio), title: "My Real Draft" };
    mixed.settings.general.language = "zh-Hant";
    mixed.settings.instructions = "Keep concise";
    mixed.homeComposerDraft = "keep my draft";
    mixed.libraryViewMode = "list";
    // Point active pointers and selections at removed factory items.
    mixed.activeWorkspaceId = "ws-personal";
    mixed.activeProjectId = "prj-2";
    mixed.activePersonaId = "per-maya";
    mixed.activePlanId = "plan-1";
    mixed.activeWorkflowId = "wf-1";
    mixed.activeThreadId = "th-1";
    mixed.canvas.activeBoardId = "brd-1";
    mixed.closedLoop.selectedSignalId = "sig-1";
    mixed.libraryPlayingId = "lib-1";
    mixed.librarySelectedIds = ["lib-1", "lib-user-1"];
    mixed.chatAttachedIds = ["lib-2", "file-1", "lib-user-1"];

    // Pre-set the v1 marker to prove v2 still runs once.
    const storage = memoryStorage();
    storage.setItem(SAMPLE_MIGRATION_MARKER_KEY, "1");

    const res = maybeMigrateLegacySampleArchive(mixed, { storage });
    expect(res.migrated).toBe(true);
    expect(storage.map.get(SAMPLE_PURGE_MIGRATION_MARKER_KEY)).toBe("1");

    // Edited factory project kept, untouched factory projects removed, user project kept.
    expect(res.data.projects.map((p) => p.id)).toEqual(["prj-1", "prj-user-1"]);
    expect(res.data.projects[0].name).toBe("My Real Project");
    // Unchanged factory collections cleared; user items preserved.
    expect(res.data.workspaces).toEqual([]);
    expect(res.data.personas.map((p) => p.id)).toEqual(["per-user-1"]);
    expect(res.data.plans).toEqual([]);
    expect(res.data.library.map((a) => a.id)).toEqual(["lib-user-1"]);
    expect(res.data.workflows.map((w) => w.id)).toEqual(["wf-user-1"]);
    expect(res.data.chatThreads.map((t) => t.id)).toEqual(["th-user-1"]);
    expect(res.data.canvas.boards).toEqual([]);
    expect(res.data.canvas.skills).toEqual([]);
    expect(res.data.calendar.events).toEqual([]);
    expect(res.data.notifications).toEqual([]);
    expect(res.data.homeLocalFiles).toEqual([]);
    expect(res.data.homeLinkedTools).toEqual([{ kind: "mcp", id: "mcp-user-1", name: "User MCP" }]);
    expect(res.data.closedLoop.signals).toEqual([]);
    expect(res.data.closedLoop.analytics).toEqual([]);
    // Community: com-1/com-3/com-4/com-5 purged (including post-v1 saved:false), user-toggled com-2 and com-share-* kept.
    expect(res.data.community.map((c) => c.id)).toEqual(["com-2", "com-share-1700000000000"]);
    // Studio: user-edited singleton kept; factory prj-1 entry dropped; user project entry kept.
    expect(res.data.studio.title).toBe("My Real Draft");
    expect(Object.keys(res.data.studioByProject)).toEqual(["prj-user-1"]);
    // Settings and UI preferences preserved.
    expect(res.data.settings.general.language).toBe("zh-Hant");
    expect(res.data.settings.instructions).toBe("Keep concise");
    expect(res.data.homeComposerDraft).toBe("keep my draft");
    expect(res.data.libraryViewMode).toBe("list");
    // No dangling active pointers.
    expect(res.data.activeWorkspaceId).toBe("");
    expect(res.data.activeProjectId).toBe("prj-1");
    expect(res.data.activePersonaId).toBe("per-user-1");
    expect(res.data.activePlanId).toBe("");
    expect(res.data.activeWorkflowId).toBe("wf-user-1");
    expect(res.data.activeThreadId).toBe("th-user-1");
    expect(res.data.canvas.activeBoardId).toBe("");
    expect(res.data.closedLoop.selectedSignalId).toBe("");
    expect(res.data.libraryPlayingId).toBeNull();
    expect(res.data.librarySelectedIds).toEqual(["lib-user-1"]);
    expect(res.data.chatAttachedIds).toEqual(["lib-user-1"]);
  });

  it("purges legacy factory samples during backup-slot recovery and persists with repair=true", async () => {
    const sample = buildLegacyFactorySample("2026-12-21");
    sample.projects.push({
      ...structuredClone(sample.projects[0]),
      id: "prj-backup-user",
      name: "Backup User Project",
    });
    sample.settings.instructions = "preserved from backup";
    const backupEnvelope = JSON.stringify({
      schemaVersion: 1,
      savedAt: "2026-12-21T00:00:00.000Z",
      data: sample,
    });
    const writes: Array<{ payload: string; repair: boolean }> = [];
    setInvoke(async (cmd, args) => {
      if (cmd === "bridge_workbench_read") {
        return { ok: true, result: { main: "{corrupt-json", backup: backupEnvelope } };
      }
      if (cmd === "bridge_workbench_write") {
        const params = (args as { params: { payload: string; repair: boolean } }).params;
        writes.push(params);
        return { ok: true, result: {} };
      }
      return { ok: true, result: {} };
    });

    const storage = memoryStorage();
    storage.setItem(SAMPLE_MIGRATION_MARKER_KEY, "1");
    const res = await loadWorkbench({ migrationStorage: storage });

    expect(res.source).toBe("backup");
    expect(res.recovered).toBe(true);
    expect(res.migrated).toBe(true);
    expect(res.notice).toBe(CORRUPTION_NOTICE);
    expect(res.data.projects.map((p) => p.id)).toEqual(["prj-backup-user"]);
    expect(res.data.workspaces).toEqual([]);
    expect(res.data.community).toEqual([]);
    expect(res.data.settings.instructions).toBe("preserved from backup");
    expect(storage.map.get(SAMPLE_PURGE_MIGRATION_MARKER_KEY)).toBe("1");
    expect(writes).toHaveLength(1);
    expect(writes[0].repair).toBe(true);
    const persisted = JSON.parse(writes[0].payload).data;
    expect(persisted.projects.map((p: { id: string }) => p.id)).toEqual(["prj-backup-user"]);
    expect(persisted.community).toEqual([]);
  });

  it("still purges in memory when marker storage is unavailable", () => {
    const sample = buildLegacyFactorySample("2026-12-28");
    const res = maybeMigrateLegacySampleArchive(sample, { storage: null });
    expect(res.migrated).toBe(true);
    expect(res.data.workspaces).toEqual([]);
    expect(res.data.community).toEqual([]);
    expect(res.data.homeLinkedTools).toEqual([]);
  });
});

describe("English error hints, sentinel compatibility, and language codes", () => {
  it("returns English hints and recognizes structured error kinds", () => {
    expect(errorHint(-32004)).toMatch(/Crevv engine is restarting/i);
    expect(errorHint(-32001, undefined, "draft.read")).toMatch(/Draft not found/i);
    const locked = new BridgeCallError("locked", -32000, "Engine key is locked", {
      kind: "secret_locked",
      scope: "engine",
      engine_id: "openai",
    });
    expect(isSecretLockedError(locked)).toBe("openai");
    expect(parseSecretLockedError(locked)?.isMedia).toBe(false);
    expect(isDraftNotFoundError(new BridgeCallError("Draft not found", -32001))).toBe(true);
  });

  it("supports both new English and legacy Chinese paused-step sentinels", () => {
    expect(STEP_PAUSED_SENTINEL).toBe("Step paused");
    expect(
      computeRunStatus([
        { stepId: "1", kind: "collect", title: "A", status: "succeeded" },
        { stepId: "2", kind: "check", title: "B", status: "cancelled", error: LEGACY_STEP_PAUSED_SENTINEL },
      ]),
    ).toBe("succeeded");
    expect(
      computeRunStatus([
        { stepId: "1", kind: "collect", title: "A", status: "succeeded" },
        { stepId: "2", kind: "check", title: "B", status: "cancelled", error: STEP_PAUSED_SENTINEL },
      ]),
    ).toBe("succeeded");
  });

  it("separates language option values from English labels and maps legacy values", () => {
    expect(LANGUAGE_OPTIONS.map((o) => o.value)).toEqual(["en", "zh-Hant", "zh-Hans"]);
    expect(LANGUAGE_OPTIONS.every((o) => !/[\u4e00-\u9fff]/.test(o.label))).toBe(true);
    expect(normalizeLanguageCode("English (UI)")).toBe("en");
    expect(normalizeLanguageCode("繁體中文 (Traditional Chinese)")).toBe("zh-Hant");
    expect(normalizeLanguageCode("简体中文 (Simplified Chinese)")).toBe("zh-Hans");
    expect(suggestHashtagsForContext("coffee", "write", undefined, "zh-Hant").some((t) => /[\u4e00-\u9fff]/.test(t))).toBe(true);
    expect(suggestHashtagsForContext("coffee", "write", undefined, "en").every((t) => !/[\u4e00-\u9fff]/.test(t))).toBe(true);
  });
});
