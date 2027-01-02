import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { cleanup, click, flushEffects, render } from "./render-utils";
import { BridgeCallError, setInvoke, type PublishHistoryRecordWire, type PublishPreflightResult } from "../src/bridge";
import { WorkbenchProvider } from "../src/components/state/WorkbenchProvider";
import { createInitialWorkbenchData, createInitialWorkbenchUi } from "../src/components/state/initial";
import {
  buildEnvelope,
  hydrateFromEnvelope,
  persistWorkbenchNow,
  resetLocalSaveForTests,
  stringifyEnvelope,
  validateWorkbenchData,
} from "../src/components/state/localSave";
import { buildLegacyFactorySample, isLegacyFactorySample } from "../src/components/state/sampleMigration";
import { workbenchReducer } from "../src/components/state/reducer";
import type {
  CalendarEventWithDraft,
  CalendarScheduleRunLogEntry,
  CalendarScheduleRunState,
  WorkbenchData,
  WorkbenchStore,
} from "../src/components/state/types";
import { CalendarView } from "../src/components/views/calendar";
import { CalendarDialog } from "../src/components/dialogs/calendarDialog";
import { PublishConfirmModal } from "../src/components/ui/PublishConfirmModal";
import {
  MAX_PUBLISH_HISTORY_LIMIT,
  MAX_SCHEDULE_PREFLIGHT_ITEMS,
  MAX_SCHEDULE_RUN_LOG_ENTRIES,
  MAX_SCHEDULE_TEXT_LEN,
  buildExecutingTransition,
  buildPublishErrorTransition,
  evaluateSchedulePreflight,
  executeSchedulePreflightForEvent,
  isValidIsoDate,
  makeOccurrenceKey,
  pruneScheduleRuns,
  reconcileCalendarScheduleRun,
  resetCalendarSchedulerFlagsForTests,
  resolveLocalDateTimeInTimeZone,
  sanitizeScheduleLogEntry,
  sanitizeScheduleTime,
  scanDueCalendarEvents,
  type CalendarSchedulerClock,
} from "../src/lib/calendarScheduler";

function makeStore(data?: WorkbenchData): WorkbenchStore {
  return {
    data: data ?? createInitialWorkbenchData(),
    ui: createInitialWorkbenchUi(),
    past: [],
    future: [],
    dirty: false,
    hydrated: true,
  };
}

function makeEvent(overrides: Partial<CalendarEventWithDraft> = {}): CalendarEventWithDraft {
  return {
    id: "ev-sched-1",
    date: "2026-12-29",
    time: "10:00",
    title: "Launch announcement",
    body: "Hello Bluesky!",
    status: "scheduled",
    personaId: "per-1",
    platforms: ["bluesky"],
    hashtags: ["#launch"],
    bundleSummary: "Bundle",
    projectId: "prj-1",
    assetIds: [],
    draftId: "dr-1",
    ...overrides,
  };
}

function makeRunState(overrides: Partial<CalendarScheduleRunState> = {}): CalendarScheduleRunState {
  return {
    state: "awaiting_confirmation",
    occurrenceKey: "ev-sched-1|2026-12-29T10:00|dr-1",
    dueAtLocal: "2026-12-29T10:00",
    updatedAt: "2026-12-29T10:00:00.000Z",
    attempts: 1,
    runId: "srun-1",
    idempotencyKey: "cal-ev-sched-1-key-1",
    ...overrides,
  };
}

function makeLogEntry(overrides: Partial<CalendarScheduleRunLogEntry> = {}): CalendarScheduleRunLogEntry {
  return {
    runId: "srun-1",
    eventId: "ev-sched-1",
    eventTitle: "Launch announcement",
    occurrenceKey: "ev-sched-1|2026-12-29T10:00|dr-1",
    dueAtLocal: "2026-12-29T10:00",
    trigger: "on_time",
    startedAt: "2026-12-29T10:00:00.000Z",
    outcome: "awaiting_confirmation",
    attempts: 1,
    ...overrides,
  };
}

function makePreflightOk(overrides: Partial<PublishPreflightResult> = {}): PublishPreflightResult {
  return {
    ok: true,
    platform: "bluesky",
    account: { handle: "maya.bsky.social", did: "did:plc:abc" },
    connection: "connected",
    checks: [
      { id: "draft_exists", ok: true, level: "block", message: "Draft exists" },
      { id: "draft_status", ok: true, level: "block", message: "Draft ready" },
    ],
    graphemes: 14,
    grapheme_limit: 300,
    bytes: 14,
    byte_limit: 300,
    links: [],
    text_sha256: "abc123",
    draft_updated_at: "2026-12-29T09:00:00.000Z",
    ...overrides,
  };
}

function makeClock(iso: string, timeZone = "UTC"): CalendarSchedulerClock {
  const ms = Date.parse(iso);
  return {
    nowMs: () => ms,
    nowIso: () => iso,
    timeZone,
  };
}

function makeHistoryRecord(overrides: Partial<PublishHistoryRecordWire> = {}): PublishHistoryRecordWire {
  return {
    record_id: "rec-1",
    platform: "bluesky",
    draft_id: "dr-1",
    did: "did:plc:abc",
    rkey: "rkey-1",
    idempotency_key: "cal-ev-sched-1-key-1",
    text_sha256: "abc123",
    status: "published",
    uri: "at://did:plc:abc/app.bsky.feed.post/rkey-1",
    cid: "cid-1",
    url: "https://bsky.app/profile/maya.bsky.social/post/rkey-1",
    created_at: "2026-12-29T10:01:00.000Z",
    updated_at: "2026-12-29T10:01:00.000Z",
    ...overrides,
  };
}

function makeCalendarData(events: CalendarEventWithDraft[], scheduleRuns?: CalendarScheduleRunLogEntry[]): WorkbenchData {
  const data = createInitialWorkbenchData();
  return {
    ...data,
    activeProjectId: "prj-1",
    activePersonaId: "per-1",
    projects: [{ id: "prj-1", workspaceId: "ws-1", name: "Main Project", icon: "folder", updated: "now", threadId: "t-1", boardId: "b-1", habit: "text-pics", brief: "" }],
    personas: [{ id: "per-1", name: "Maya", voice: "warm", audience: "creators", lockedRules: [], tone: "warm", accounts: { bluesky: { connected: true, handle: "@maya.bsky.social", followers: "1k", isDefault: true } } }],
    plans: [{ id: "plan-1", name: "Launch Plan", kind: "launch", personaId: "per-1", platforms: ["bluesky"], startDate: "2026-12-29", days: 2, perDay: 1, autoApprove: true, status: "active", expanded: true, assetIds: [], preparedAt: "now", lastAction: "" }],
    calendar: {
      ...data.calendar,
      year: 2026,
      month: 11,
      todayIso: "2026-12-29",
      focusedDate: "2026-12-29",
      viewMode: "month",
      events,
      ...(scheduleRuns !== undefined ? { scheduleRuns } : {}),
    },
  };
}

afterEach(() => {
  cleanup();
  resetLocalSaveForTests();
  resetCalendarSchedulerFlagsForTests();
  setInvoke(async () => ({ ok: true, result: {} }));
  vi.restoreAllMocks();
});

describe("Calendar scheduled execution — due detection & invariants", () => {
  it("does not trigger before due time, triggers once when due, and dedupes repeated scans", async () => {
    const ev = makeEvent({ date: "2026-12-29", time: "10:00" });
    let store = makeStore(makeCalendarData([ev]));
    const preflightFn = vi.fn(async () => makePreflightOk());
    const dispatch = (action: Parameters<typeof workbenchReducer>[1]) => {
      store = workbenchReducer(store, action);
    };

    const earlyCount = await scanDueCalendarEvents({
      events: store.data.calendar.events,
      scheduleRuns: store.data.calendar.scheduleRuns,
      clock: makeClock("2026-12-29T09:59:59.000Z"),
      trigger: "on_time",
      dispatch,
      getLatestEvent: (id) => store.data.calendar.events.find((e) => e.id === id),
      preflightDeps: { preflightFn },
    });
    expect(earlyCount).toBe(0);
    expect(preflightFn).not.toHaveBeenCalled();

    const dueCount = await scanDueCalendarEvents({
      events: store.data.calendar.events,
      scheduleRuns: store.data.calendar.scheduleRuns,
      clock: makeClock("2026-12-29T10:00:00.000Z"),
      trigger: "on_time",
      dispatch,
      getLatestEvent: (id) => store.data.calendar.events.find((e) => e.id === id),
      preflightDeps: { preflightFn },
    });
    expect(dueCount).toBe(1);
    expect(preflightFn).toHaveBeenCalledTimes(1);
    expect(store.data.calendar.events[0].scheduleRun?.state).toBe("awaiting_confirmation");
    expect(store.data.calendar.scheduleRuns).toHaveLength(1);

    const repeatCount = await scanDueCalendarEvents({
      events: store.data.calendar.events,
      scheduleRuns: store.data.calendar.scheduleRuns,
      clock: makeClock("2026-12-29T10:05:00.000Z"),
      trigger: "on_time",
      dispatch,
      getLatestEvent: (id) => store.data.calendar.events.find((e) => e.id === id),
      preflightDeps: { preflightFn },
    });
    expect(repeatCount).toBe(0);
    expect(preflightFn).toHaveBeenCalledTimes(1);
    expect(store.data.calendar.scheduleRuns).toHaveLength(1);
  });

  it("never triggers draft or published events and never calls publish.post even with autoApprove=true", async () => {
    const calls: string[] = [];
    setInvoke(async (cmd) => {
      calls.push(cmd);
      if (cmd === "bridge_publish_preflight") return { ok: true, result: makePreflightOk() };
      return { ok: true, result: {} };
    });

    const data = makeCalendarData([
      makeEvent({ id: "ev-draft", status: "draft", planId: "plan-1" }),
      makeEvent({ id: "ev-pub", status: "published", planId: "plan-1" }),
      makeEvent({ id: "ev-sched", status: "scheduled", planId: "plan-1" }),
    ]);
    data.studio.autoApprove = true;
    let store = makeStore(data);
    const dispatch = (action: Parameters<typeof workbenchReducer>[1]) => {
      store = workbenchReducer(store, action);
    };

    const count = await scanDueCalendarEvents({
      events: store.data.calendar.events,
      scheduleRuns: store.data.calendar.scheduleRuns,
      clock: makeClock("2026-12-29T10:00:00.000Z"),
      trigger: "on_time",
      dispatch,
      getLatestEvent: (id) => store.data.calendar.events.find((e) => e.id === id),
    });

    expect(count).toBe(1);
    expect(calls).not.toContain("bridge_publish_post");
    expect(store.data.calendar.events.find((e) => e.id === "ev-draft")?.scheduleRun).toBeUndefined();
    expect(store.data.calendar.events.find((e) => e.id === "ev-pub")?.scheduleRun).toBeUndefined();
    expect(store.data.calendar.events.find((e) => e.id === "ev-sched")?.scheduleRun?.state).toBe("awaiting_confirmation");
  });

  it("leaves unprocessed events alone when core is unavailable, and fails already-due events", async () => {
    const unprocessed = makeEvent({ id: "ev-new" });
    const inDue = makeEvent({
      id: "ev-due",
      scheduleRun: makeRunState({ state: "due", occurrenceKey: "ev-due|2026-12-29T10:00|dr-1", runId: "srun-due" }),
    });
    let store = makeStore(makeCalendarData([unprocessed, inDue], [makeLogEntry({ runId: "srun-due", eventId: "ev-due", outcome: "due" })]));
    await scanDueCalendarEvents({
      events: store.data.calendar.events,
      scheduleRuns: store.data.calendar.scheduleRuns,
      clock: makeClock("2026-12-29T10:05:00.000Z"),
      trigger: "on_time",
      coreAvailable: false,
      dispatch: (a) => {
        store = workbenchReducer(store, a);
      },
      getLatestEvent: (id) => store.data.calendar.events.find((e) => e.id === id),
    });
    expect(store.data.calendar.events.find((e) => e.id === "ev-new")?.scheduleRun).toBeUndefined();
    expect(store.data.calendar.events.find((e) => e.id === "ev-due")?.scheduleRun?.reasonCode).toBe("preflight_error");
  });
});

describe("Calendar scheduled execution — preflight mapping & reconcile", () => {
  it("maps every preflight condition accurately", async () => {
    expect((await evaluateSchedulePreflight(makeEvent({ date: "2026-02-30" }))).reasonCode).toBe("invalid_date");
    expect((await evaluateSchedulePreflight(makeEvent({ draftId: undefined }))).reasonCode).toBe("no_draft_bound");
    expect((await evaluateSchedulePreflight(makeEvent({ platforms: ["instagram"] }))).reasonCode).toBe("platform_unsupported");

    expect(
      (await evaluateSchedulePreflight(makeEvent(), {
        preflightFn: async () => makePreflightOk({ ok: false, connection: "disconnected" }),
      })).reasonCode,
    ).toBe("not_connected");

    expect(
      (await evaluateSchedulePreflight(makeEvent(), {
        preflightFn: async () => makePreflightOk({ ok: false, connection: "unreachable" }),
      })).reasonCode,
    ).toBe("unreachable");

    expect(
      (await evaluateSchedulePreflight(makeEvent(), {
        preflightFn: async () => makePreflightOk({ ok: false, connection: "unsupported" }),
      })).reasonCode,
    ).toBe("platform_unsupported");

    expect(
      (await evaluateSchedulePreflight(makeEvent(), {
        preflightFn: async () =>
          makePreflightOk({
            ok: false,
            checks: [{ id: "draft_exists", ok: false, level: "block", message: "Draft not found" }],
          }),
        draftReadFn: async () => {
          throw new Error("Draft not found");
        },
      })).reasonCode,
    ).toBe("draft_deleted");

    expect(
      (await evaluateSchedulePreflight(makeEvent(), {
        preflightFn: async () =>
          makePreflightOk({
            ok: false,
            checks: [{ id: "draft_exists", ok: false, level: "block", message: "Permission denied" }],
          }),
        draftReadFn: async () => {
          throw new Error("IO error reading draft");
        },
      })).reasonCode,
    ).toBe("draft_unreadable");

    expect(
      (await evaluateSchedulePreflight(makeEvent(), {
        preflightFn: async () =>
          makePreflightOk({
            ok: false,
            checks: [
              { id: "draft_exists", ok: true, level: "block", message: "ok" },
              { id: "draft_status", ok: false, level: "block", message: "Draft is still generating" },
            ],
          }),
      })).reasonCode,
    ).toBe("draft_not_ready");

    const dupResult = await evaluateSchedulePreflight(makeEvent(), {
      preflightFn: async () =>
        makePreflightOk({
          ok: false,
          checks: [
            { id: "draft_exists", ok: true, level: "block", message: "ok" },
            { id: "draft_status", ok: true, level: "block", message: "ok" },
            { id: "duplicate", ok: false, level: "block", message: "Already published once" },
          ],
        }),
    });
    expect(dupResult.outcome).toBe("awaiting_confirmation");
    expect(dupResult.preflight?.blocking).toContain("Already published once");

    expect(
      (await evaluateSchedulePreflight(makeEvent(), {
        preflightFn: async () => {
          throw new Error("Socket timeout");
        },
      })).reasonCode,
    ).toBe("preflight_error");

    expect(
      (await evaluateSchedulePreflight(makeEvent(), {
        preflightFn: async () => {
          throw new BridgeCallError("Corrupt history", -32000, "Corrupt history", { kind: "history_corrupt" });
        },
      })).reasonCode,
    ).toBe("history_corrupt");
  });

  it("fails closed on reconcile errors, missing records, corrupt history, and 200-entry caps", async () => {
    const ev = makeEvent({ scheduleRun: makeRunState({ idempotencyKey: "k-1", needsReconcile: true }) });

    const corrupt = await reconcileCalendarScheduleRun(ev, async () => {
      throw new BridgeCallError("corrupt", -32000, "corrupt", { kind: "history_corrupt" });
    });
    expect(corrupt.status).toBe("blocked");
    if (corrupt.status === "blocked") expect(corrupt.reasonCode).toBe("history_corrupt");

    const rpcErr = await reconcileCalendarScheduleRun(ev, async () => {
      throw new Error("core unreachable");
    });
    expect(rpcErr.status).toBe("blocked");

    const missing = await reconcileCalendarScheduleRun(ev, async () => ({ records: [] }));
    expect(missing.status).toBe("blocked");

    const capped = await reconcileCalendarScheduleRun(ev, async () => ({
      records: Array.from({ length: MAX_PUBLISH_HISTORY_LIMIT }, (_, i) =>
        makeHistoryRecord({ record_id: `r-${i}`, idempotency_key: `other-${i}` }),
      ),
    }));
    expect(capped.status).toBe("blocked");
    if (capped.status === "blocked") expect(capped.message).toMatch(/200/);

    const unknown = await reconcileCalendarScheduleRun(ev, async () => ({
      records: [makeHistoryRecord({ idempotency_key: "k-1", status: "unknown" })],
    }));
    expect(unknown.status).toBe("blocked");

    const confirmedFailed = await reconcileCalendarScheduleRun(ev, async () => ({
      records: [makeHistoryRecord({ idempotency_key: "k-1", status: "failed" })],
    }));
    expect(confirmedFailed.status).toBe("confirmed_failed");

    const published = await reconcileCalendarScheduleRun(ev, async () => ({
      records: [makeHistoryRecord({ idempotency_key: "k-1", status: "published" })],
    }));
    expect(published.status).toBe("published");
  });
});

describe("Calendar scheduled execution — startup catch-up, recovery & import", () => {
  it("catches up within 24h and marks overdue >24h as missed without preflight", async () => {
    const within = makeEvent({ id: "ev-within", date: "2026-12-28", time: "12:00" });
    const over = makeEvent({ id: "ev-over", date: "2026-12-27", time: "08:00" });
    let store = makeStore(makeCalendarData([within, over]));
    const preflightFn = vi.fn(async () => makePreflightOk());

    await scanDueCalendarEvents({
      events: store.data.calendar.events,
      scheduleRuns: store.data.calendar.scheduleRuns,
      clock: makeClock("2026-12-29T10:00:00.000Z"),
      trigger: "startup_catch_up",
      dispatch: (a) => {
        store = workbenchReducer(store, a);
      },
      getLatestEvent: (id) => store.data.calendar.events.find((e) => e.id === id),
      preflightDeps: { preflightFn },
    });

    expect(preflightFn).toHaveBeenCalledTimes(1);
    expect(store.data.calendar.events.find((e) => e.id === "ev-within")?.scheduleRun?.state).toBe("awaiting_confirmation");
    expect(store.data.calendar.events.find((e) => e.id === "ev-over")?.scheduleRun?.state).toBe("missed");
  });

  it("recovers residual due and executing runs on startup and import", async () => {
    const dueEv = makeEvent({
      id: "ev-due",
      scheduleRun: makeRunState({ state: "due", runId: "r-due" }),
    });
    const execEv = makeEvent({
      id: "ev-exec",
      scheduleRun: makeRunState({ state: "executing", runId: "r-exec" }),
    });
    const logs = [
      makeLogEntry({ runId: "r-due", eventId: "ev-due", outcome: "due" }),
      makeLogEntry({ runId: "r-exec", eventId: "ev-exec", outcome: "executing" }),
    ];

    const startupRecovered = workbenchReducer(makeStore(makeCalendarData([dueEv, execEv], logs)), {
      type: "calendar/scheduleRecoverStartup",
      nowIso: "2026-12-29T12:00:00.000Z",
    });
    expect(startupRecovered.data.calendar.events.find((e) => e.id === "ev-due")?.scheduleRun?.reasonCode).toBe("interrupted_during_preflight");
    expect(startupRecovered.data.calendar.events.find((e) => e.id === "ev-exec")?.scheduleRun?.needsReconcile).toBe(true);
    expect(startupRecovered.data.calendar.events.find((e) => e.id === "ev-exec")?.scheduleRun?.failureKind).toBe("unknown_outcome");

    // Import normalization + post-import scan does not call preflight.
    const overdueWithin = makeEvent({ id: "ev-imp-within", date: "2026-12-29", time: "09:00" });
    const overdueOld = makeEvent({ id: "ev-imp-old", date: "2026-12-20", time: "09:00" });
    let imported = workbenchReducer(makeStore(makeCalendarData([dueEv, execEv, overdueWithin, overdueOld], logs)), {
      type: "calendar/scheduleImportNormalize",
      nowIso: "2026-12-29T12:00:00.000Z",
    });
    const preflightFn = vi.fn(async () => makePreflightOk());
    await scanDueCalendarEvents({
      events: imported.data.calendar.events,
      scheduleRuns: imported.data.calendar.scheduleRuns,
      clock: makeClock("2026-12-29T12:00:00.000Z"),
      trigger: "startup_catch_up",
      postImportOnly: true,
      dispatch: (a) => {
        imported = workbenchReducer(imported, a);
      },
      getLatestEvent: (id) => imported.data.calendar.events.find((e) => e.id === id),
      preflightDeps: { preflightFn },
    });
    expect(preflightFn).not.toHaveBeenCalled();
    expect(imported.data.calendar.events.find((e) => e.id === "ev-imp-old")?.scheduleRun?.state).toBe("missed");
    expect(imported.data.calendar.events.find((e) => e.id === "ev-imp-within")?.scheduleRun).toBeUndefined();
  });
});

describe("Calendar scheduled execution — reducer guards, undo isolation & logs", () => {
  it("blocks edits, deletes, autoSlot, and writePlanSlots when executing or needsReconcile", () => {
    const locked = makeEvent({
      id: "ev-lock",
      planId: "plan-1",
      scheduleRun: makeRunState({ state: "executing", needsReconcile: true }),
    });
    const base = makeStore(makeCalendarData([locked], [makeLogEntry({ eventId: "ev-lock", outcome: "executing" })]));

    expect(workbenchReducer(base, { type: "calendar/moveEvent", eventId: "ev-lock", date: "2026-12-30" }).data).toBe(base.data);
    expect(workbenchReducer(base, { type: "calendar/bindDraft", eventId: "ev-lock", draftId: "dr-2" }).data).toBe(base.data);
    expect(workbenchReducer(base, { type: "calendar/deleteEvent", eventId: "ev-lock" }).data).toBe(base.data);
    expect(workbenchReducer(base, { type: "project/delete", projectId: "prj-1" }).data).toBe(base.data);
    expect(
      workbenchReducer(base, {
        type: "calendar/upsertEvent",
        event: { ...locked, time: "15:00" },
        createLibraryAsset: false,
      }).data,
    ).toBe(base.data);
    expect(
      workbenchReducer(base, {
        type: "calendar/writePlanSlots",
        planId: "plan-1",
        status: "draft",
        events: [{ id: "ev-new", date: "2026-12-30", time: "10:00", title: "Slot", body: "", personaId: "per-1", platforms: ["bluesky"], assetIds: [] }],
        preparedAt: "now",
      }).data,
    ).toBe(base.data);

    // Locked draft event blocks autoSlot.
    const lockedDraft = makeEvent({
      id: "ev-lock-draft",
      status: "draft",
      scheduleRun: makeRunState({ state: "failed", needsReconcile: true }),
    });
    const draftStore = makeStore(makeCalendarData([lockedDraft]));
    expect(workbenchReducer(draftStore, { type: "calendar/autoSlot", newAssetId: "a1", newEventId: "e1" }).data).toBe(draftStore.data);
  });

  it("preserves scheduleRun on non-schedule edits, supersedes on schedule edits, strips on copy, and flags deleted logs", () => {
    const ev = makeEvent({ id: "ev-1", scheduleRun: makeRunState({ state: "awaiting_confirmation", runId: "r-1" }) });
    let store = makeStore(makeCalendarData([ev], [makeLogEntry({ runId: "r-1", eventId: "ev-1" })]));

    // Title/body edit without scheduleRun preserves existing scheduleRun.
    const { scheduleRun: _omitted, ...rebuiltFromForm } = ev;
    store = workbenchReducer(store, {
      type: "calendar/upsertEvent",
      event: { ...rebuiltFromForm, title: "Updated title", body: "Updated body" },
      createLibraryAsset: false,
    });
    expect(store.data.calendar.events[0].scheduleRun?.runId).toBe("r-1");

    // copyEvent strips scheduleRun.
    store = workbenchReducer(store, { type: "calendar/copyEvent", eventId: "ev-1", newId: "ev-copy" });
    expect(store.data.calendar.events.find((e) => e.id === "ev-copy")?.scheduleRun).toBeUndefined();

    // Schedule edit supersedes old run log and clears scheduleRun.
    store = workbenchReducer(store, { type: "calendar/moveEvent", eventId: "ev-1", date: "2026-12-30" });
    expect(store.data.calendar.events.find((e) => e.id === "ev-1")?.scheduleRun).toBeUndefined();
    expect(store.data.calendar.scheduleRuns?.[0].outcome).toBe("superseded");

    // Deleting an unlocked event preserves log entry with eventDeleted=true.
    store = workbenchReducer(store, { type: "calendar/deleteEvent", eventId: "ev-1" });
    expect(store.data.calendar.scheduleRuns?.[0].eventDeleted).toBe(true);

    // CV-145 B2: draft/clearDeleted removes unlocked calendar events bound to the deleted draft.
    const withDraft = makeStore(makeCalendarData([makeEvent({ id: "ev-d", draftId: "dr-del" })]));
    const afterDel = workbenchReducer(withDraft, { type: "draft/clearDeleted", draftId: "dr-del" });
    expect(afterDel.data.calendar.events).toHaveLength(0);
  });

  it("never pushes scheduler actions to undo stack and survives undo without reverting scheduleRun", () => {
    const ev = makeEvent({ id: "ev-1" });
    let store = makeStore(makeCalendarData([ev]));
    store = workbenchReducer(store, { type: "history/checkpoint", label: "edit" });
    expect(store.past).toHaveLength(1);

    store = workbenchReducer(store, {
      type: "calendar/scheduleUpdate",
      eventId: "ev-1",
      runState: makeRunState({ state: "awaiting_confirmation", runId: "r-keep" }),
      logEntry: makeLogEntry({ runId: "r-keep", eventId: "ev-1" }),
    });
    expect(store.past).toHaveLength(1);
    expect(store.future).toHaveLength(0);

    const undone = workbenchReducer(store, { type: "history/undo" });
    expect(undone.data.calendar.events[0].scheduleRun?.runId).toBe("r-keep");
    expect(undone.data.calendar.scheduleRuns).toHaveLength(1);
  });

  it("sanitizes, truncates, and caps scheduleRuns at 500 entries", () => {
    const entry = sanitizeScheduleLogEntry(
      makeLogEntry({
        eventTitle: `Bearer secret-token-123 sk-1234567890abcdef https://example.com/a ${"x".repeat(300)}`,
        reason: `Authorization Bearer abcdef123456 ${"y".repeat(300)}`,
        preflight: {
          ok: false,
          blocking: Array.from({ length: 15 }, (_, i) => `err-${i} sk-1234567890abcdef`),
          warnings: Array.from({ length: 15 }, (_, i) => `warn-${i}`),
        },
      }),
    );
    expect(entry.eventTitle.length).toBeLessThanOrEqual(MAX_SCHEDULE_TEXT_LEN);
    expect(entry.eventTitle).not.toContain("sk-1234567890abcdef");
    expect(entry.eventTitle).not.toContain("https://example.com");
    expect(entry.reason?.length).toBeLessThanOrEqual(MAX_SCHEDULE_TEXT_LEN);
    expect(entry.preflight?.blocking).toHaveLength(MAX_SCHEDULE_PREFLIGHT_ITEMS);
    expect(entry.preflight?.warnings).toHaveLength(MAX_SCHEDULE_PREFLIGHT_ITEMS);

    const many = Array.from({ length: 520 }, (_, i) =>
      makeLogEntry({
        runId: `run-${i}`,
        startedAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
      }),
    );
    const pruned = pruneScheduleRuns(many);
    expect(pruned).toHaveLength(MAX_SCHEDULE_RUN_LOG_ENTRIES);
    expect(pruned[0].runId).toBe("run-20");
    expect(pruned[pruned.length - 1].runId).toBe("run-519");
  });

  it("updates the same log entry on manual retry (increments attempts & appends manualActions)", async () => {
    const ev = makeEvent({
      scheduleRun: makeRunState({ state: "failed", runId: "r-same", attempts: 1 }),
    });
    let store = makeStore(makeCalendarData([ev], [makeLogEntry({ runId: "r-same", outcome: "failed", attempts: 1 })]));
    await executeSchedulePreflightForEvent({
      ev,
      existingLog: store.data.calendar.scheduleRuns?.[0],
      trigger: "manual_retry",
      clock: makeClock("2026-12-29T10:10:00.000Z"),
      dispatch: (a) => {
        store = workbenchReducer(store, a);
      },
      getLatestEvent: (id) => store.data.calendar.events.find((e) => e.id === id),
      preflightDeps: { preflightFn: async () => makePreflightOk() },
    });
    expect(store.data.calendar.scheduleRuns).toHaveLength(1);
    expect(store.data.calendar.scheduleRuns?.[0].attempts).toBe(2);
    expect(store.data.calendar.scheduleRuns?.[0].manualActions).toHaveLength(1);
    expect(store.data.calendar.scheduleRuns?.[0].manualActions?.[0].trigger).toBe("manual_retry");
  });
});

describe("Calendar scheduled execution — persistence, DST & legacy compatibility", () => {
  it("persists immediately when autoSave is false and aborts publish.post if persist fails", async () => {
    const written: string[] = [];
    setInvoke(async (cmd, args) => {
      if (cmd === "bridge_workbench_write") {
        written.push(String((args as { params?: { payload?: string } })?.params?.payload ?? ""));
        return { ok: true, result: {} };
      }
      return { ok: true, result: {} };
    });

    const data = makeCalendarData([makeEvent()]);
    data.settings.general.autoSave = false;
    const res = await persistWorkbenchNow(data);
    expect(res.ok).toBe(true);
    expect(written).toHaveLength(1);

    // PublishConfirmModal aborts publish.post when onBeforePost returns ok:false.
    const calls: string[] = [];
    setInvoke(async (cmd) => {
      calls.push(cmd);
      if (cmd === "bridge_publish_preflight") return { ok: true, result: makePreflightOk() };
      if (cmd === "bridge_draft_read") return { ok: true, result: { draft_id: "dr-1", text: "Hello", updated_at: "2026-12-29T09:00:00.000Z" } };
      if (cmd === "bridge_publish_post") return { ok: true, result: { status: "published", record_id: "r1", platform: "bluesky", draft_id: "dr-1", uri: "at://x", cid: "c1", published_at: "now" } };
      return { ok: true, result: {} };
    });

    const view = render(
      <PublishConfirmModal
        draftId="dr-1"
        platforms={["bluesky"]}
        postTitle="Test"
        previewText="Hello"
        onBeforePost={async () => ({ ok: false, error: "Disk full" })}
        onClose={() => {}}
      />,
    );
    await flushEffects();
    await click(view.getByTestId("publishConfirmSubmit"));
    expect(calls).not.toContain("bridge_publish_post");
    expect(view.getByTestId("publish-error-__single__").textContent).toContain("Disk full");
  });

  it("handles DST spring-forward, fall-back dedupe, invalid time normalization, and invalid dates", () => {
    // 2026-03-08 02:30 does not exist in America/New_York -> first valid instant is 03:00 EDT (07:00Z).
    const springMs = resolveLocalDateTimeInTimeZone("2026-03-08", "02:30", "America/New_York");
    expect(springMs).toBe(Date.parse("2026-03-08T07:00:00.000Z"));

    // 2026-11-01 01:30 repeats in America/New_York -> earliest instant is 01:30 EDT (05:30Z).
    const fallMs = resolveLocalDateTimeInTimeZone("2026-11-01", "01:30", "America/New_York");
    expect(fallMs).toBe(Date.parse("2026-11-01T05:30:00.000Z"));
    expect(makeOccurrenceKey(makeEvent({ date: "2026-11-01", time: "01:30" }))).toBe(
      makeOccurrenceKey(makeEvent({ date: "2026-11-01", time: "01:30" })),
    );

    expect(sanitizeScheduleTime("bad")).toMatchObject({ time: "18:00", normalized: true });
    expect(sanitizeScheduleTime("25:99")).toMatchObject({ time: "23:59", normalized: true });
    expect(isValidIsoDate("2026-12-29")).toBe(true);
    expect(isValidIsoDate("2026-02-30")).toBe(false);
    expect(resolveLocalDateTimeInTimeZone("invalid", "10:00", "UTC")).toBeNull();
  });

  it("keeps legacy archives valid, prevents sampleMigration on scheduled data, and round-trips new fields", () => {
    const sample = buildLegacyFactorySample("2026-12-29");
    expect(isLegacyFactorySample(sample)).toBe(true);

    const modified = {
      ...sample,
      calendar: {
        ...sample.calendar,
        scheduleRuns: [makeLogEntry()],
      },
    };
    expect(isLegacyFactorySample(modified)).toBe(false);
    expect(validateWorkbenchData(modified)?.repaired).toEqual([]);

    const data = makeCalendarData([makeEvent({ scheduleRun: makeRunState() })], [makeLogEntry()]);
    const env = buildEnvelope(makeStore(data), "2026-12-29T10:00:00.000Z");
    const hydrated = hydrateFromEnvelope(stringifyEnvelope(env));
    expect(hydrated?.data.calendar.events[0].scheduleRun?.idempotencyKey).toBe("cal-ev-sched-1-key-1");
    expect(hydrated?.data.calendar.scheduleRuns).toHaveLength(1);
  });

  it("marks idempotency conflict (-32602) as needsReconcile and preserves executing state when modal closes", () => {
    const ev = makeEvent({ scheduleRun: makeRunState({ state: "awaiting_confirmation" }) });
    const exec = buildExecutingTransition({
      ev,
      idempotencyKey: "k-exec",
      nowIso: "2026-12-29T10:01:00.000Z",
    });
    expect(exec.runState.state).toBe("executing");
    expect(exec.runState.idempotencyKey).toBe("k-exec");

    const errTx = buildPublishErrorTransition({
      ev: { ...ev, scheduleRun: exec.runState },
      error: { kind: undefined, message: "conflict", idempotencyKey: "k-exec", isConflict: true },
      nowIso: "2026-12-29T10:02:00.000Z",
    });
    expect(errTx.runState.needsReconcile).toBe(true);
    expect(errTx.needsImmediatePersist).toBe(true);
  });
});

describe("Calendar scheduled execution — UI & all 5 publish entry points", () => {
  it("renders badges, summary banner, Schedule activity, and reconciles locked items across entries", async () => {
    const calls: string[] = [];
    setInvoke(async (cmd) => {
      calls.push(cmd);
      if (cmd === "bridge_marketing_calendar_list") return { ok: true, result: { events: [] } };
      if (cmd === "bridge_publish_history") return { ok: true, result: { records: [] } };
      if (cmd === "bridge_workbench_write") return { ok: true, result: {} };
      return { ok: true, result: {} };
    });

    const data = makeCalendarData(
      [
        makeEvent({ id: "ev-await", title: "Ready Post", scheduleRun: makeRunState({ state: "awaiting_confirmation", runId: "r-await" }) }),
        makeEvent({ id: "ev-lock", planId: "plan-1", title: "Locked Post", scheduleRun: makeRunState({ state: "failed", needsReconcile: true, runId: "r-lock", reason: "Check history" }) }),
        makeEvent({ id: "ev-miss", title: "Missed Post", scheduleRun: makeRunState({ state: "missed", runId: "r-miss" }) }),
      ],
      [makeLogEntry({ runId: "r-await", eventId: "ev-await", eventTitle: "Ready Post" })],
    );

    const view = render(
      <WorkbenchProvider initialData={data} initialHydrated>
        <CalendarView />
      </WorkbenchProvider>,
    );
    await flushEffects();

    expect(view.getByTestId("cal-schedule-banner").textContent).toContain("1 Due · needs confirmation");
    expect(view.getByTestId("cal-schedule-banner").textContent).toContain("1 Needs check");
    expect(view.getByTestId("cal-schedule-banner").textContent).toContain("1 Missed");
    expect(view.getByTestId("cal-event-await-schedule-badge").textContent).toBe("Due · needs confirmation");
    expect(view.getByTestId("cal-event-lock-schedule-badge").textContent).toBe("Needs check");
    expect(view.getByTestId("cal-event-miss-schedule-badge").textContent).toBe("Missed");

    // Open Schedule activity panel.
    await click(view.getByTestId("cal-schedule-activity-toggle"));
    expect(view.getByTestId("cal-schedule-activity-panel").textContent).toContain("Ready Post");

    // Month entry point: clicking Check publish history on locked event queries publish.history, never publish.post.
    await click(view.getByTestId("cal-event-lock-check-history"));
    expect(calls).toContain("bridge_publish_history");
    expect(calls).not.toContain("bridge_publish_post");

    // Plan batch Confirm & Publish skips locked slot without calling publish.post.
    calls.length = 0;
    await click(view.getByTestId("cal-plan-publish-plan-1"));
    expect(calls).not.toContain("bridge_publish_post");

    // Week entry point.
    await click(view.getByTestId("cal-view-week"));
    expect(view.getByTestId("cal-week-event-ev-lock-check-history")).toBeTruthy();
    await click(view.getByTestId("cal-week-event-ev-lock-check-history"));
    expect(calls).toContain("bridge_publish_history");
    expect(calls).not.toContain("bridge_publish_post");

    // Agenda entry point + Dismiss on missed item.
    calls.length = 0;
    await click(view.getByTestId("cal-view-agenda"));
    expect(view.getByTestId("cal-agenda-check-history-ev-lock")).toBeTruthy();
    await click(view.getByTestId("cal-agenda-check-history-ev-lock"));
    expect(calls).toContain("bridge_publish_history");
    expect(calls).not.toContain("bridge_publish_post");

    await click(view.getByTestId("cal-agenda-dismiss-ev-miss"));
    expect(view.getByTestId("cal-agenda-schedule-badge-ev-miss").textContent).toBe("Canceled");

    // CalendarDialog entry point reconciles locked event instead of opening publish modal.
    cleanup();
    calls.length = 0;
    const dlg = render(
      <WorkbenchProvider initialData={data} initialHydrated>
        <CalendarDialog payload={{ editingId: "ev-lock" }} onClose={() => {}} />
      </WorkbenchProvider>,
    );
    await flushEffects();
    await click(dlg.getByTestId("calendar-publish-now"));
    expect(calls).toContain("bridge_publish_history");
    expect(calls).not.toContain("bridge_publish_post");

    // Legacy PublishConfirmModal without onBeforePost still works normally.
    calls.length = 0;
    cleanup();
    setInvoke(async (cmd) => {
      calls.push(cmd);
      if (cmd === "bridge_publish_preflight") return { ok: true, result: makePreflightOk() };
      if (cmd === "bridge_draft_read") return { ok: true, result: { draft_id: "dr-1", text: "Hello", updated_at: "2026-12-29T09:00:00.000Z" } };
      if (cmd === "bridge_publish_post") return { ok: true, result: { status: "published", record_id: "r1", platform: "bluesky", draft_id: "dr-1", uri: "at://x", cid: "c1", published_at: "now" } };
      return { ok: true, result: {} };
    });
    const legacyModal = render(
      <PublishConfirmModal
        draftId="dr-1"
        platforms={["bluesky"]}
        postTitle="Legacy"
        previewText="Hello"
        onClose={() => {}}
      />,
    );
    await flushEffects();
    await act(async () => {
      legacyModal.getByTestId("publishConfirmSubmit").click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(calls).toContain("bridge_publish_post");
  });

  it("background scans preserve dirty flag while manual schedule actions mark dirty", async () => {
    const dueEv = makeEvent({ id: "ev-bg-due", date: "2026-12-29", time: "09:00", draftId: undefined, platforms: ["x"] });
    const missedEv = makeEvent({ id: "ev-bg-missed", date: "2026-12-20", time: "09:00" });
    let store = makeStore(makeCalendarData([dueEv, missedEv]));
    expect(store.dirty).toBe(false);

    await scanDueCalendarEvents({
      events: store.data.calendar.events,
      scheduleRuns: store.data.calendar.scheduleRuns,
      clock: makeClock("2026-12-29T10:00:00.000Z"),
      trigger: "startup_catch_up",
      dispatch: (a) => {
        store = workbenchReducer(store, a);
      },
      getLatestEvent: (id) => store.data.calendar.events.find((e) => e.id === id),
    });

    expect(store.dirty).toBe(false);
    expect(store.data.calendar.events.find((e) => e.id === "ev-bg-due")?.scheduleRun?.state).toBe("failed");
    expect(store.data.calendar.events.find((e) => e.id === "ev-bg-missed")?.scheduleRun?.state).toBe("missed");

    // Existing dirty=true is preserved (never cleared by background scan).
    let dirtyStore = { ...makeStore(makeCalendarData([dueEv])), dirty: true };
    await scanDueCalendarEvents({
      events: dirtyStore.data.calendar.events,
      scheduleRuns: dirtyStore.data.calendar.scheduleRuns,
      clock: makeClock("2026-12-29T10:00:00.000Z"),
      trigger: "on_time",
      dispatch: (a) => {
        dirtyStore = workbenchReducer(dirtyStore, a);
      },
      getLatestEvent: (id) => dirtyStore.data.calendar.events.find((e) => e.id === id),
    });
    expect(dirtyStore.dirty).toBe(true);

    // Manual retry explicitly marks dirty=true.
    let manualStore = { ...store, dirty: false };
    await executeSchedulePreflightForEvent({
      ev: manualStore.data.calendar.events.find((e) => e.id === "ev-bg-due")!,
      trigger: "manual_retry",
      clock: makeClock("2026-12-29T10:05:00.000Z"),
      dispatch: (a) => {
        manualStore = workbenchReducer(manualStore, a);
      },
      getLatestEvent: (id) => manualStore.data.calendar.events.find((e) => e.id === id),
    });
    expect(manualStore.dirty).toBe(true);
  });
});
