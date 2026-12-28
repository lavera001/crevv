import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, flushEffects, render } from "./render-utils";
import { BridgeCallError, errorHint, setInvoke } from "../src/bridge";
import { Sidebar } from "../src/components/Sidebar";
import { DialogHost } from "../src/components/dialogs/DialogHost";
import { WorkbenchProvider } from "../src/components/state/WorkbenchProvider";
import { createInitialWorkbenchData } from "../src/components/state/initial";
import {
  loadWorkbench,
  resetLocalSaveForTests,
  validateWorkbenchData,
} from "../src/components/state/localSave";
import {
  SAMPLE_MIGRATION_MARKER_KEY,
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
    expect(data.canvas.boards).toEqual([]);
    expect(data.library).toEqual([]);
    expect(data.calendar.events).toEqual([]);
    expect(data.plans).toEqual([]);
    expect(data.workflows).toEqual([]);
    expect(data.closedLoop.signals).toEqual([]);
    expect(data.closedLoop.analytics).toEqual([]);
    expect(data.notifications).toEqual([]);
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
    expect(data.community.length).toBeGreaterThan(0);
    for (const tpl of data.community) {
      expect(tpl.saved).toBe(false);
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
});

describe("One-time legacy sample archive migration", () => {
  it("clears an unmodified factory sample archive and preserves backup via repair=false", async () => {
    const sample = buildLegacyFactorySample("2026-12-20");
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
    expect(writes).toHaveLength(1);
    expect(writes[0].repair).toBe(false);
    expect(storage.map.get(SAMPLE_MIGRATION_MARKER_KEY)).toBe("1");

    // Second startup does not re-run migration.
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

  it("preserves user-modified archives untouched and retains settings on pure sample", () => {
    const sample = buildLegacyFactorySample("2026-12-28");
    const edited = structuredClone(sample);
    edited.projects[0].name = "My Real Project";
    expect(maybeMigrateLegacySampleArchive(edited, { storage: memoryStorage() }).migrated).toBe(false);

    const settingsOnly = structuredClone(sample);
    settingsOnly.settings.general.language = "zh-Hant";
    const migrated = maybeMigrateLegacySampleArchive(settingsOnly, { storage: memoryStorage() });
    expect(migrated.migrated).toBe(true);
    expect(migrated.data.workspaces).toEqual([]);
    expect(migrated.data.settings.general.language).toBe("zh-Hant");
  });
});

describe("English error hints, sentinel compatibility, and language codes", () => {
  it("returns English hints and recognizes structured error kinds", () => {
    expect(errorHint(-32004)).toMatch(/Core unreachable/i);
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
