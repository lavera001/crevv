/**
 * sampleMigration.ts — One-time cleanup for legacy factory-sample archives.
 *
 * Compares a loaded workbench archive against the exact legacy factory sample:
 * - Ignores calendar.year, calendar.month, calendar.todayIso, calendar.focusedDate.
 * - Verifies calendar event dates and campaign plan start dates by day offset
 *   relative to calendar.todayIso.
 * - Deep-compares all other collections and fields (excluding settings).
 * - If strictly unchanged from the factory sample, replaces content with the
 *   clean empty workspace while preserving the user's settings.
 * - If ANY user content exists or was modified, leaves the archive untouched.
 * - Runs at most once, guarded by a persisted migration marker.
 */

import { MOCK_WORKBENCH, addDaysLocalIso, getLocalTodayParts } from "../../bridge-contract.draft";
import { createInitialWorkbenchData } from "./initial";
import type { WorkbenchData } from "./types";

export const SAMPLE_MIGRATION_MARKER_KEY = "crevv_empty_workspace_migrated_v1";

const SAMPLE_EVENT_OFFSETS = [0, 2, -2, 4] as const;
const SAMPLE_PLAN_OFFSETS = [1, 3] as const;

export interface MigrationMarkerStorage {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

function defaultMarkerStorage(): MigrationMarkerStorage | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

export function buildLegacyFactorySample(todayIso = getLocalTodayParts().todayIso): WorkbenchData {
  const wb = MOCK_WORKBENCH;
  const [y, m] = todayIso.split("-").map(Number);
  const calendar = {
    ...wb.calendar,
    year: y || 2026,
    month: (m || 1) - 1,
    todayIso,
    focusedDate: todayIso,
    events: wb.calendar.events.map((ev, idx) =>
      idx < SAMPLE_EVENT_OFFSETS.length
        ? { ...ev, date: addDaysLocalIso(todayIso, SAMPLE_EVENT_OFFSETS[idx]) }
        : ev,
    ),
  };
  const plans = wb.campaigns.map((plan, idx) => ({
    ...plan,
    startDate: addDaysLocalIso(todayIso, SAMPLE_PLAN_OFFSETS[idx] ?? 1),
  }));
  return {
    activeNav: "home",
    sidebarCollapsed: false,
    recentExpanded: true,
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
    chatThreads: wb.chatThreads ?? [],
    activeThreadId: wb.chatThreads?.[0]?.id ?? "",
    homeComposerDraft: "",
    homeComposerIntent: "quick",
    homeEngineId: wb.homeEngineId ?? "cli-crevv",
    homeLinkedTools: wb.homeLinkedTools ?? [],
    chatAttachedIds: [],
    homeLocalFiles: wb.homeLocalFiles,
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
    calendar,
    plans,
    activePlanId: wb.campaigns[0]?.id ?? "",
    workflows: wb.workflows,
    activeWorkflowId: wb.workflows[0]?.id ?? "",
    workflowRunStep: wb.workflowRunStep ?? 0,
    closedLoop: wb.closedLoop,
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

function parseLocalIsoDayMs(iso: unknown): number | null {
  if (typeof iso !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso.trim());
  if (!m) return null;
  const dt = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(dt) ? dt : null;
}

function dayOffset(fromIso: string, toIso: unknown): number | null {
  const fromMs = parseLocalIsoDayMs(fromIso);
  const toMs = parseLocalIsoDayMs(toIso);
  if (fromMs === null || toMs === null) return null;
  return Math.round((toMs - fromMs) / 86_400_000);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === "object" && typeof b === "object") {
    const ao = a as Record<string, unknown>;
    const bo = b as Record<string, unknown>;
    const ak = Object.keys(ao).filter((k) => ao[k] !== undefined).sort();
    const bk = Object.keys(bo).filter((k) => bo[k] !== undefined).sort();
    if (ak.length !== bk.length) return false;
    for (let i = 0; i < ak.length; i += 1) {
      if (ak[i] !== bk[i]) return false;
      if (!deepEqual(ao[ak[i]], bo[bk[i]])) return false;
    }
    return true;
  }
  return false;
}

/**
 * Returns true iff `candidate` matches the exact legacy factory sample
 * (ignoring settings and the 4 volatile calendar fields, and comparing
 * event/plan dates by offset relative to `candidate.calendar.todayIso`).
 */
export function isLegacyFactorySample(
  candidate: WorkbenchData,
  baseline: WorkbenchData = buildLegacyFactorySample(candidate.calendar?.todayIso),
): boolean {
  if (!candidate || typeof candidate !== "object") return false;
  const savedToday = candidate.calendar?.todayIso;
  if (typeof savedToday !== "string" || parseLocalIsoDayMs(savedToday) === null) return false;

  // Any calendar schedule execution state or run log indicates user activity.
  const calExt = candidate.calendar as typeof candidate.calendar & {
    scheduleRuns?: unknown;
    events?: Array<{ scheduleRun?: unknown }>;
  };
  if (Array.isArray(calExt?.scheduleRuns) && calExt.scheduleRuns.length > 0) {
    return false;
  }

  // Verify calendar events count and day offsets relative to saved todayIso.
  const candEvents = candidate.calendar?.events;
  const baseEvents = baseline.calendar?.events;
  if (!Array.isArray(candEvents) || !Array.isArray(baseEvents) || candEvents.length !== baseEvents.length) {
    return false;
  }
  for (let i = 0; i < candEvents.length; i += 1) {
    if ((candEvents[i] as { scheduleRun?: unknown }).scheduleRun !== undefined) return false;
    const expectedOffset = i < SAMPLE_EVENT_OFFSETS.length ? SAMPLE_EVENT_OFFSETS[i] : dayOffset(baseline.calendar.todayIso, baseEvents[i].date);
    if (dayOffset(savedToday, candEvents[i].date) !== expectedOffset) return false;
    const { date: _cd, ...candRest } = candEvents[i];
    const { date: _bd, ...baseRest } = baseEvents[i];
    if (!deepEqual(candRest, baseRest)) return false;
  }

  // Verify campaign plans count and day offsets relative to saved todayIso.
  const candPlans = candidate.plans;
  const basePlans = baseline.plans;
  if (!Array.isArray(candPlans) || !Array.isArray(basePlans) || candPlans.length !== basePlans.length) {
    return false;
  }
  for (let i = 0; i < candPlans.length; i += 1) {
    const expectedOffset = SAMPLE_PLAN_OFFSETS[i] ?? dayOffset(baseline.calendar.todayIso, basePlans[i].startDate);
    if (dayOffset(savedToday, candPlans[i].startDate) !== expectedOffset) return false;
    const { startDate: _cs, ...candRest } = candPlans[i];
    const { startDate: _bs, ...baseRest } = basePlans[i];
    if (!deepEqual(candRest, baseRest)) return false;
  }

  // Compare remaining calendar fields (ignoring year/month/todayIso/focusedDate/events).
  const {
    year: _cy, month: _cm, todayIso: _ct, focusedDate: _cf, events: _ce,
    ...candCalRest
  } = candidate.calendar;
  const {
    year: _by, month: _bm, todayIso: _bt, focusedDate: _bf, events: _be,
    ...baseCalRest
  } = baseline.calendar;
  if (!deepEqual(candCalRest, baseCalRest)) return false;

  // Deep-compare every other top-level field except settings/calendar/plans.
  const { settings: _cs, calendar: _cc, plans: _cp, ...candTop } = candidate;
  const { settings: _bs, calendar: _bc, plans: _bp, ...baseTop } = baseline;
  return deepEqual(candTop, baseTop);
}

/**
 * Legacy persona account handles in the pre-translation factory sample (so a
 * saved archive created before this commit still matches cleanly).
 */
export function hasSampleMigrationRun(storage: MigrationMarkerStorage | null = defaultMarkerStorage()): boolean {
  try {
    return storage?.getItem(SAMPLE_MIGRATION_MARKER_KEY) === "1";
  } catch {
    return false;
  }
}

export function markSampleMigrationRun(storage: MigrationMarkerStorage | null = defaultMarkerStorage()): void {
  try {
    storage?.setItem(SAMPLE_MIGRATION_MARKER_KEY, "1");
  } catch {
    // Non-fatal if storage is unavailable.
  }
}

export function maybeMigrateLegacySampleArchive(
  data: WorkbenchData,
  options?: { storage?: MigrationMarkerStorage | null; forceCheck?: boolean },
): { migrated: boolean; data: WorkbenchData } {
  const storage = options?.storage === undefined ? defaultMarkerStorage() : options.storage;
  if (!options?.forceCheck && hasSampleMigrationRun(storage)) {
    return { migrated: false, data };
  }
  const matches = isLegacyFactorySample(data);
  markSampleMigrationRun(storage);
  if (!matches) {
    return { migrated: false, data };
  }
  const clean = createInitialWorkbenchData();
  return {
    migrated: true,
    data: {
      ...clean,
      // Preserve user settings while clearing factory sample content.
      settings: data.settings,
    },
  };
}
