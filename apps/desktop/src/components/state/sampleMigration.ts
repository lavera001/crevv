/**
 * sampleMigration.ts — One-time cleanup for legacy factory-sample archives.
 *
 * v2 performs a precise per-item purge guarded by
 * `crevv_empty_workspace_migrated_v2`:
 * - Runs once for every archive regardless of whether the v1 marker exists.
 * - For each collection, removes an item whose id belongs to the legacy
 *   factory sample ONLY when it is unchanged from the factory sample
 *   (calendar events and campaign plans compare dates by day offset relative
 *   to the saved calendar.todayIso).
 * - Resets studio and drops factory studioByProject entries only when they
 *   still equal the factory studio document.
 * - Keeps all user-created items, user-edited factory items, built-in plugins,
 *   settings, and UI preferences untouched.
 * - Repairs any active pointers/selections that referenced a removed item.
 *
 * v1 helpers remain exported for backward compatibility with existing callers
 * and tests.
 */

import { MOCK_WORKBENCH, addDaysLocalIso, getLocalTodayParts } from "../../bridge-contract.draft";
import { createEmptyStudio } from "./initial";
import type { WorkbenchData } from "./types";

export const SAMPLE_MIGRATION_MARKER_KEY = "crevv_empty_workspace_migrated_v1";
export const SAMPLE_PURGE_MIGRATION_MARKER_KEY = "crevv_empty_workspace_migrated_v2";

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

export function hasSamplePurgeMigrationRun(storage: MigrationMarkerStorage | null = defaultMarkerStorage()): boolean {
  try {
    return storage?.getItem(SAMPLE_PURGE_MIGRATION_MARKER_KEY) === "1";
  } catch {
    return false;
  }
}

export function markSamplePurgeMigrationRun(storage: MigrationMarkerStorage | null = defaultMarkerStorage()): void {
  try {
    storage?.setItem(SAMPLE_PURGE_MIGRATION_MARKER_KEY, "1");
  } catch {
    // Non-fatal if storage is unavailable.
  }
}

function purgeUnchangedById<T extends { id: string }>(
  items: T[] | undefined,
  factoryItems: T[],
  matches: (candidate: T, factoryItem: T, factoryIndex: number) => boolean = deepEqual,
): { next: T[]; removed: Set<string> } {
  const removed = new Set<string>();
  if (!Array.isArray(items)) {
    return { next: [], removed };
  }
  const byId = new Map<string, { item: T; index: number }>();
  factoryItems.forEach((item, index) => {
    byId.set(item.id, { item, index });
  });
  const next: T[] = [];
  for (const item of items) {
    const entry = item && typeof item === "object" ? byId.get(item.id) : undefined;
    if (entry && matches(item, entry.item, entry.index)) {
      removed.add(item.id);
    } else {
      next.push(item);
    }
  }
  return { next, removed };
}

/**
 * Purges unchanged legacy factory sample items across all workbench modules
 * while preserving user-created items, user-edited factory items, plugins,
 * settings, and UI preferences. Never mutates `data`.
 */
export function purgeLegacyFactorySamples(
  data: WorkbenchData,
): { changed: boolean; data: WorkbenchData } {
  if (!data || typeof data !== "object") {
    return { changed: false, data };
  }
  const rawToday = data.calendar?.todayIso;
  const savedToday = typeof rawToday === "string" && parseLocalIsoDayMs(rawToday) !== null ? rawToday : null;
  const baseline = buildLegacyFactorySample(savedToday ?? undefined);

  let changed = false;

  const workspacesRes = purgeUnchangedById(data.workspaces, baseline.workspaces);
  if (workspacesRes.removed.size > 0) changed = true;

  const projectsRes = purgeUnchangedById(data.projects, baseline.projects);
  if (projectsRes.removed.size > 0) changed = true;

  const personasRes = purgeUnchangedById(data.personas, baseline.personas);
  if (personasRes.removed.size > 0) changed = true;

  const libraryRes = purgeUnchangedById(data.library, baseline.library);
  if (libraryRes.removed.size > 0) changed = true;

  const workflowsRes = purgeUnchangedById(data.workflows, baseline.workflows);
  if (workflowsRes.removed.size > 0) changed = true;

  // Match both legacy MOCK_COMMUNITY entries and the former createDefaultCommunity()
  // catalog entries (which forced saved: false). User edits to any other field or
  // toggling saved on a non-saved factory template are preserved.
  const communityRes = purgeUnchangedById(
    data.community,
    baseline.community,
    (candidate, factoryItem) =>
      deepEqual(candidate, factoryItem) || deepEqual(candidate, { ...factoryItem, saved: false }),
  );
  if (communityRes.removed.size > 0) changed = true;

  const chatThreadsRes = purgeUnchangedById(data.chatThreads, baseline.chatThreads);
  if (chatThreadsRes.removed.size > 0) changed = true;

  const notificationsRes = purgeUnchangedById(data.notifications, baseline.notifications);
  if (notificationsRes.removed.size > 0) changed = true;

  const homeLocalFilesRes = purgeUnchangedById(data.homeLocalFiles, baseline.homeLocalFiles);
  if (homeLocalFilesRes.removed.size > 0) changed = true;

  const homeLinkedToolsRes = purgeUnchangedById(data.homeLinkedTools, baseline.homeLinkedTools);
  if (homeLinkedToolsRes.removed.size > 0) changed = true;

  // Campaign plans: compare startDate by day offset relative to saved todayIso.
  const plansRes = purgeUnchangedById(data.plans, baseline.plans, (candidate, factoryItem, idx) => {
    if (savedToday === null) return false;
    const expectedOffset = SAMPLE_PLAN_OFFSETS[idx] ?? dayOffset(baseline.calendar.todayIso, factoryItem.startDate);
    if (dayOffset(savedToday, candidate.startDate) !== expectedOffset) return false;
    const { startDate: _cs, ...candRest } = candidate;
    const { startDate: _bs, ...baseRest } = factoryItem;
    return deepEqual(candRest, baseRest);
  });
  if (plansRes.removed.size > 0) changed = true;

  // Calendar events: keep any event with scheduleRun state or referenced in scheduleRuns;
  // compare date by day offset relative to saved todayIso.
  const calExt = data.calendar as (typeof data.calendar & {
    scheduleRuns?: Array<{ eventId?: string }>;
  }) | undefined;
  const scheduledEventIds = new Set<string>();
  if (Array.isArray(calExt?.scheduleRuns)) {
    for (const run of calExt.scheduleRuns) {
      if (typeof run?.eventId === "string") scheduledEventIds.add(run.eventId);
    }
  }
  const eventsRes = data.calendar && typeof data.calendar === "object"
    ? purgeUnchangedById(data.calendar.events, baseline.calendar.events, (candidate, factoryItem, idx) => {
        if (savedToday === null) return false;
        if ((candidate as { scheduleRun?: unknown }).scheduleRun !== undefined) return false;
        if (scheduledEventIds.has(candidate.id)) return false;
        const expectedOffset = idx < SAMPLE_EVENT_OFFSETS.length
          ? SAMPLE_EVENT_OFFSETS[idx]
          : dayOffset(baseline.calendar.todayIso, factoryItem.date);
        if (dayOffset(savedToday, candidate.date) !== expectedOffset) return false;
        const { date: _cd, ...candRest } = candidate;
        const { date: _bd, ...baseRest } = factoryItem;
        return deepEqual(candRest, baseRest);
      })
    : { next: [], removed: new Set<string>() };
  if (eventsRes.removed.size > 0) changed = true;

  // Canvas boards and skills.
  const boardsRes = data.canvas && typeof data.canvas === "object"
    ? purgeUnchangedById(data.canvas.boards, baseline.canvas.boards)
    : { next: [], removed: new Set<string>() };
  if (boardsRes.removed.size > 0) changed = true;

  const skillsRes = data.canvas && typeof data.canvas === "object"
    ? purgeUnchangedById(data.canvas.skills, baseline.canvas.skills)
    : { next: [], removed: new Set<string>() };
  if (skillsRes.removed.size > 0) changed = true;

  let nextActiveBoardId = data.canvas?.activeBoardId ?? "";
  if (data.canvas && boardsRes.removed.has(data.canvas.activeBoardId)) {
    nextActiveBoardId = boardsRes.next[0]?.id ?? "";
    changed = true;
  }

  // Closed loop signals and analytics.
  const signalsRes = data.closedLoop && typeof data.closedLoop === "object"
    ? purgeUnchangedById(data.closedLoop.signals, baseline.closedLoop.signals)
    : { next: [], removed: new Set<string>() };
  if (signalsRes.removed.size > 0) changed = true;

  const analyticsRes = data.closedLoop && typeof data.closedLoop === "object"
    ? purgeUnchangedById(data.closedLoop.analytics, baseline.closedLoop.analytics)
    : { next: [], removed: new Set<string>() };
  if (analyticsRes.removed.size > 0) changed = true;

  let nextSelectedSignalId = data.closedLoop?.selectedSignalId ?? "";
  if (data.closedLoop && signalsRes.removed.has(data.closedLoop.selectedSignalId)) {
    nextSelectedSignalId = signalsRes.next[0]?.id ?? "";
    changed = true;
  }

  // Studio singleton and studioByProject entries.
  let nextStudio = data.studio;
  if (deepEqual(data.studio, baseline.studio)) {
    nextStudio = createEmptyStudio();
    changed = true;
  }

  let nextStudioByProject = data.studioByProject;
  if (data.studioByProject && typeof data.studioByProject === "object") {
    const keptEntries: Array<[string, WorkbenchData["studioByProject"][string]]> = [];
    let droppedProjectStudio = false;
    for (const [projectId, doc] of Object.entries(data.studioByProject)) {
      const factoryDoc = baseline.studioByProject?.[projectId];
      if (factoryDoc !== undefined && deepEqual(doc, factoryDoc)) {
        droppedProjectStudio = true;
      } else {
        keptEntries.push([projectId, doc]);
      }
    }
    if (droppedProjectStudio) {
      nextStudioByProject = Object.fromEntries(keptEntries);
      changed = true;
    }
  }

  // Active pointers and selection arrays (only update when pointing to a removed item).
  const nextActiveWorkspaceId = workspacesRes.removed.has(data.activeWorkspaceId)
    ? (workspacesRes.next[0]?.id ?? "")
    : data.activeWorkspaceId;
  if (nextActiveWorkspaceId !== data.activeWorkspaceId) changed = true;

  const nextActiveProjectId = projectsRes.removed.has(data.activeProjectId)
    ? (projectsRes.next[0]?.id ?? "")
    : data.activeProjectId;
  if (nextActiveProjectId !== data.activeProjectId) changed = true;

  const nextActivePersonaId = personasRes.removed.has(data.activePersonaId)
    ? (personasRes.next[0]?.id ?? "")
    : data.activePersonaId;
  if (nextActivePersonaId !== data.activePersonaId) changed = true;

  const nextActivePlanId = plansRes.removed.has(data.activePlanId)
    ? (plansRes.next[0]?.id ?? "")
    : data.activePlanId;
  if (nextActivePlanId !== data.activePlanId) changed = true;

  const nextActiveWorkflowId = workflowsRes.removed.has(data.activeWorkflowId)
    ? (workflowsRes.next[0]?.id ?? "")
    : data.activeWorkflowId;
  if (nextActiveWorkflowId !== data.activeWorkflowId) changed = true;

  const nextActiveThreadId = chatThreadsRes.removed.has(data.activeThreadId)
    ? (chatThreadsRes.next[0]?.id ?? "")
    : data.activeThreadId;
  if (nextActiveThreadId !== data.activeThreadId) changed = true;

  const nextLibraryPlayingId = data.libraryPlayingId !== null && libraryRes.removed.has(data.libraryPlayingId)
    ? null
    : data.libraryPlayingId;
  if (nextLibraryPlayingId !== data.libraryPlayingId) changed = true;

  const nextLibrarySelectedIds = Array.isArray(data.librarySelectedIds)
    ? data.librarySelectedIds.filter((id) => !libraryRes.removed.has(id))
    : [];
  if (Array.isArray(data.librarySelectedIds) && nextLibrarySelectedIds.length !== data.librarySelectedIds.length) {
    changed = true;
  }

  const nextChatAttachedIds = Array.isArray(data.chatAttachedIds)
    ? data.chatAttachedIds.filter((id) => !libraryRes.removed.has(id) && !homeLocalFilesRes.removed.has(id))
    : [];
  if (Array.isArray(data.chatAttachedIds) && nextChatAttachedIds.length !== data.chatAttachedIds.length) {
    changed = true;
  }

  if (!changed) {
    return { changed: false, data };
  }

  return {
    changed: true,
    data: {
      ...data,
      workspaces: workspacesRes.removed.size > 0 ? workspacesRes.next : data.workspaces,
      projects: projectsRes.removed.size > 0 ? projectsRes.next : data.projects,
      personas: personasRes.removed.size > 0 ? personasRes.next : data.personas,
      activeWorkspaceId: nextActiveWorkspaceId,
      activeProjectId: nextActiveProjectId,
      activePersonaId: nextActivePersonaId,
      chatThreads: chatThreadsRes.removed.size > 0 ? chatThreadsRes.next : data.chatThreads,
      activeThreadId: nextActiveThreadId,
      homeLinkedTools: homeLinkedToolsRes.removed.size > 0 ? homeLinkedToolsRes.next : data.homeLinkedTools,
      chatAttachedIds: nextChatAttachedIds,
      homeLocalFiles: homeLocalFilesRes.removed.size > 0 ? homeLocalFilesRes.next : data.homeLocalFiles,
      studio: nextStudio,
      studioByProject: nextStudioByProject,
      canvas: data.canvas && (boardsRes.removed.size > 0 || skillsRes.removed.size > 0 || nextActiveBoardId !== data.canvas.activeBoardId)
        ? {
            ...data.canvas,
            activeBoardId: nextActiveBoardId,
            boards: boardsRes.removed.size > 0 ? boardsRes.next : data.canvas.boards,
            skills: skillsRes.removed.size > 0 ? skillsRes.next : data.canvas.skills,
          }
        : data.canvas,
      library: libraryRes.removed.size > 0 ? libraryRes.next : data.library,
      librarySelectedIds: nextLibrarySelectedIds,
      libraryPlayingId: nextLibraryPlayingId,
      calendar: data.calendar && eventsRes.removed.size > 0
        ? {
            ...data.calendar,
            events: eventsRes.next,
          }
        : data.calendar,
      plans: plansRes.removed.size > 0 ? plansRes.next : data.plans,
      activePlanId: nextActivePlanId,
      workflows: workflowsRes.removed.size > 0 ? workflowsRes.next : data.workflows,
      activeWorkflowId: nextActiveWorkflowId,
      closedLoop: data.closedLoop && (signalsRes.removed.size > 0 || analyticsRes.removed.size > 0 || nextSelectedSignalId !== data.closedLoop.selectedSignalId)
        ? {
            ...data.closedLoop,
            selectedSignalId: nextSelectedSignalId,
            signals: signalsRes.removed.size > 0 ? signalsRes.next : data.closedLoop.signals,
            analytics: analyticsRes.removed.size > 0 ? analyticsRes.next : data.closedLoop.analytics,
          }
        : data.closedLoop,
      community: communityRes.removed.size > 0 ? communityRes.next : data.community,
      notifications: notificationsRes.removed.size > 0 ? notificationsRes.next : data.notifications,
    },
  };
}

export function maybeMigrateLegacySampleArchive(
  data: WorkbenchData,
  options?: { storage?: MigrationMarkerStorage | null; forceCheck?: boolean },
): { migrated: boolean; data: WorkbenchData } {
  const storage = options?.storage === undefined ? defaultMarkerStorage() : options.storage;
  if (!options?.forceCheck && hasSamplePurgeMigrationRun(storage)) {
    return { migrated: false, data };
  }
  const purged = purgeLegacyFactorySamples(data);
  markSamplePurgeMigrationRun(storage);
  return {
    migrated: purged.changed,
    data: purged.data,
  };
}
