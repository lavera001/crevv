import { describe, expect, it } from "vitest";
import { createInitialWorkbenchData, createInitialWorkbenchUi, createEmptyStudio } from "../src/components/state/initial";
import { workbenchReducer } from "../src/components/state/reducer";
import { buildEnvelope, hydrateFromEnvelope, stringifyEnvelope } from "../src/components/state/localSave";
import {
  collectAllDraftRecords,
  derivePlanStatus,
  derivePlanStatusBadge,
  deriveSlotDisplayStatus,
  eligibleDraftsForSlot,
  resolveSlotDraft,
  type DraftRecordWithOptionalProject,
} from "../src/lib/slotReconcile";
import type { CalendarEventWithDraft, CalendarScheduleRunState, WorkbenchStore } from "../src/components/state/types";
import type { Campaign } from "../src/bridge-contract.draft";
import type { DraftListResult } from "../src/bridge";

function makePlan(overrides: Partial<Campaign> = {}): Campaign {
  return {
    id: "plan-b2",
    name: "B2 Test Plan",
    kind: "batch",
    startDate: "2027-01-02",
    days: 3,
    perDay: 1,
    platforms: ["bluesky"],
    personaId: "per-1",
    autoApprove: false,
    status: "draft",
    assetIds: [],
    source: "",
    preparedAt: "Prepared just now",
    dryRunAt: "",
    expanded: false,
    lastAction: "Prepared",
    ...overrides,
  };
}

function makeEvent(overrides: Partial<CalendarEventWithDraft> = {}): CalendarEventWithDraft {
  return {
    id: "ev-b2-1",
    date: "2027-01-02",
    time: "09:00",
    title: "Slot Title",
    body: "Slot Body",
    status: "scheduled",
    personaId: "per-1",
    platforms: ["bluesky"],
    hashtags: [],
    bundleSummary: "Plan slot",
    projectId: "prj-a",
    assetIds: [],
    ...overrides,
  };
}

function makeDraft(overrides: Partial<DraftRecordWithOptionalProject> = {}): DraftRecordWithOptionalProject {
  return {
    draft_id: "draft-A",
    one_liner: "Draft A",
    engine: "cli",
    engine_id: "cli-antigravity",
    status: "succeeded",
    text: "SENTINEL_A_BODY",
    created_at: "2027-01-02T00:00:00Z",
    updated_at: "2027-01-02T00:00:00Z",
    ...overrides,
  };
}

function makeRunState(overrides: Partial<CalendarScheduleRunState> = {}): CalendarScheduleRunState {
  return {
    state: "awaiting_confirmation",
    occurrenceKey: "ev-b2-1|2027-01-02T09:00|draft-B",
    dueAtLocal: "2027-01-02T09:00",
    updatedAt: "2027-01-02T09:00:00Z",
    attempts: 1,
    runId: "sr-1",
    ...overrides,
  };
}

function makeBaseStore(): WorkbenchStore {
  const data = createInitialWorkbenchData();
  const ui = createInitialWorkbenchUi();
  return {
    data: {
      ...data,
      activeProjectId: "prj-a",
      projects: [
        { id: "prj-a", workspaceId: "ws-1", name: "Project A", icon: "A", brief: "A", boardId: "b-a", threadId: "t-a", updated: "Now", habit: "text-pics" },
        { id: "prj-b", workspaceId: "ws-1", name: "Project B", icon: "B", brief: "B", boardId: "b-b", threadId: "t-b", updated: "Now", habit: "text-pics" },
      ],
      personas: [
        { id: "per-1", name: "Builder", voice: "Clear", audience: "Devs", lockedRules: [], tone: "Direct", workspaceId: "ws-1" },
      ],
      plans: [makePlan()],
      activePlanId: "plan-b2",
      calendar: {
        ...data.calendar,
        todayIso: "2027-01-02",
        events: [],
        scheduleRuns: [],
      },
      studio: { ...createEmptyStudio(), draftId: "draft-B", title: "SENTINEL_B_TITLE", body: "SENTINEL_B_BODY" },
      studioByProject: {
        "prj-a": { ...createEmptyStudio(), draftId: "draft-B", title: "SENTINEL_B_TITLE", body: "SENTINEL_B_BODY" },
        "prj-b": { ...createEmptyStudio(), draftId: "draft-A", title: "SENTINEL_A_TITLE", body: "SENTINEL_A_BODY" },
      },
    },
    ui,
    past: [],
    future: [],
    dirty: false,
    hydrated: true,
  };
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("CV-145 B2: slot binding, orphan reconciliation, plan/event/UI consistency", () => {
  it("B2-AC1/AC3: draft/clearDeleted removes unlocked calendar slot bound to deleted draftId, supersedes non-terminal run, keeps terminal outcome, and leaves unrelated slots intact", () => {
    let store = makeBaseStore();
    store = {
      ...store,
      data: {
        ...store.data,
        calendar: {
          ...store.data.calendar,
          events: [
            makeEvent({
              id: "ev-del",
              planId: "plan-b2",
              draftId: "draft-B",
              title: "SENTINEL_B_TITLE",
              status: "scheduled",
              scheduleRun: makeRunState({ runId: "sr-del", state: "awaiting_confirmation" }),
            }),
            makeEvent({
              id: "ev-pub-del",
              planId: "plan-b2",
              draftId: "draft-B",
              title: "Published B",
              status: "published",
              scheduleRun: makeRunState({ runId: "sr-pub", state: "succeeded" }),
            }),
            makeEvent({ id: "ev-keep", planId: "plan-b2", draftId: "draft-A", title: "SENTINEL_A_TITLE", status: "scheduled" }),
            makeEvent({ id: "ev-manual", draftId: undefined, title: "Manual Slot", status: "draft" }),
          ],
          scheduleRuns: [
            {
              runId: "sr-del",
              eventId: "ev-del",
              eventTitle: "SENTINEL_B_TITLE",
              occurrenceKey: "ev-del|2027-01-02T09:00|draft-B",
              dueAtLocal: "2027-01-02T09:00",
              trigger: "on_time",
              startedAt: "2027-01-02T09:00:00Z",
              outcome: "awaiting_confirmation",
              attempts: 1,
            },
            {
              runId: "sr-pub",
              eventId: "ev-pub-del",
              eventTitle: "Published B",
              occurrenceKey: "ev-pub-del|2027-01-02T09:00|draft-B",
              dueAtLocal: "2027-01-02T09:00",
              trigger: "on_time",
              startedAt: "2027-01-02T08:00:00Z",
              finishedAt: "2027-01-02T08:01:00Z",
              outcome: "succeeded",
              attempts: 1,
            },
          ],
        },
      },
    };
    const next = workbenchReducer(store, { type: "draft/clearDeleted", draftId: "draft-B" });
    expect(next.data.calendar.events.map((e) => e.id)).toEqual(["ev-keep", "ev-manual"]);
    expect(next.data.calendar.scheduleRuns?.[0].eventDeleted).toBe(true);
    expect(next.data.calendar.scheduleRuns?.[0].outcome).toBe("superseded");
    expect(next.data.calendar.scheduleRuns?.[1].eventDeleted).toBe(true);
    expect(next.data.calendar.scheduleRuns?.[1].outcome).toBe("succeeded");
    expect(next.data.studio.draftId).toBeUndefined();
  });

  it("B2-AC1: calendar/autoSlot propagates studio.draftId on the no-drafts path", () => {
    const store = makeBaseStore();
    const next = workbenchReducer(store, {
      type: "calendar/autoSlot",
      newAssetId: "lib-auto-b2",
      newEventId: "ev-auto-b2",
    });
    const created = next.data.calendar.events.find((e) => e.id === "ev-auto-b2") as CalendarEventWithDraft | undefined;
    expect(created).toBeDefined();
    expect(created?.draftId).toBe("draft-B");
    expect(created?.projectId).toBe("prj-a");
  });

  it("B2-AC1: resolveSlotDraft binds strictly by draftId across reorder, project switch, and new draft creation", () => {
    const draftA = makeDraft({ draft_id: "draft-A", one_liner: "SENTINEL_A", text: "SENTINEL_A_BODY" });
    const draftB = makeDraft({ draft_id: "draft-B", one_liner: "SENTINEL_B", text: "SENTINEL_B_BODY" });
    const draftC = makeDraft({ draft_id: "draft-C", one_liner: "SENTINEL_C", text: "SENTINEL_C_BODY" });

    let store = makeBaseStore();
    store = workbenchReducer(store, {
      type: "calendar/upsertEvent",
      event: makeEvent({ id: "ev-day1", planId: "plan-b2", draftId: "draft-B", title: "SENTINEL_A" }),
      createLibraryAsset: false,
    });
    store = workbenchReducer(store, { type: "project/switch", projectId: "prj-b" });
    store = workbenchReducer(store, { type: "project/switch", projectId: "prj-a" });

    const slot = store.data.calendar.events.find((e) => e.id === "ev-day1")!;
    // Reordered drafts list with draftC first, draftA matching slot.title — must STILL resolve draftB by draftId!
    expect(resolveSlotDraft(slot, [draftC, draftA, draftB])?.draft_id).toBe("draft-B");
    expect(resolveSlotDraft(slot, [draftC, draftA])).toBeUndefined();
  });

  it("B2-AC2: hydrateFromEnvelope removes unlocked planId/projectId orphans and preserves locked orphans", () => {
    const store = makeBaseStore();
    const withOrphans: WorkbenchStore = {
      ...store,
      data: {
        ...store.data,
        calendar: {
          ...store.data.calendar,
          events: [
            makeEvent({ id: "ev-valid", planId: "plan-b2", projectId: "prj-a", draftId: "draft-B" }),
            makeEvent({ id: "ev-orphan-plan", planId: "plan-deleted", projectId: "prj-a", draftId: "draft-B" }),
            makeEvent({ id: "ev-orphan-prj", planId: "plan-b2", projectId: "prj-deleted", draftId: "draft-B" }),
            makeEvent({
              id: "ev-locked-orphan",
              planId: "plan-deleted",
              projectId: "prj-a",
              draftId: "draft-B",
              scheduleRun: makeRunState({ runId: "sr-lock", state: "executing", needsReconcile: true }),
            }),
          ],
        },
      },
    };
    const text = stringifyEnvelope(buildEnvelope(withOrphans, "2027-01-02T10:00:00Z"));
    const hydrated = hydrateFromEnvelope(text);
    expect(hydrated).not.toBeNull();
    expect(hydrated?.data.calendar.events.map((e) => e.id)).toEqual(["ev-valid", "ev-locked-orphan"]);
  });

  it("B2-AC2: collectAllDraftRecords paginates exhaustively, keeps non-succeeded drafts, and fails closed on error/repeat/truncation", async () => {
    const pages: Record<string, DraftListResult> = {
      "": { drafts: [makeDraft({ draft_id: "d-page1", status: "queued" })], next_cursor: "cur-2" },
      "cur-2": { drafts: [makeDraft({ draft_id: "d-page2", status: "succeeded", project_id: "prj-a" } as DraftRecordWithOptionalProject)] },
    };
    const ok = await collectAllDraftRecords(async (params) => pages[params?.cursor ?? ""]);
    expect(ok.complete).toBe(true);
    expect(Array.from(ok.knownDraftIds)).toEqual(["d-page1", "d-page2"]);

    // Non-succeeded draft on page 1 + succeeded draft on page 2 are preserved; missing draft is removed.
    let store = makeBaseStore();
    store = {
      ...store,
      data: {
        ...store.data,
        calendar: {
          ...store.data.calendar,
          events: [
            makeEvent({ id: "ev-p1", draftId: "d-page1", projectId: "prj-a" }),
            makeEvent({ id: "ev-p2", draftId: "d-page2", projectId: "prj-a" }),
            makeEvent({ id: "ev-other-prj", draftId: "d-page2", projectId: "prj-b" }),
            makeEvent({ id: "ev-missing", draftId: "d-gone", projectId: "prj-a" }),
          ],
        },
      },
    };
    const reconciled = workbenchReducer(store, {
      type: "calendar/reconcileOrphans",
      knownDraftIds: Array.from(ok.knownDraftIds),
      draftProjectById: ok.draftProjectById,
    });
    expect(reconciled.data.calendar.events.map((e) => e.id)).toEqual(["ev-p1", "ev-p2"]);

    // Failed page -> complete=false
    const errRes = await collectAllDraftRecords(async () => {
      throw new Error("network down");
    });
    expect(errRes.complete).toBe(false);

    // Repeating cursor -> complete=false
    const loopRes = await collectAllDraftRecords(async () => ({
      drafts: [makeDraft({ draft_id: "d-loop" })],
      next_cursor: "same",
    }));
    expect(loopRes.complete).toBe(false);

    // Hit maxPages while next_cursor still present -> complete=false
    let n = 0;
    const truncRes = await collectAllDraftRecords(async () => ({
      drafts: [makeDraft({ draft_id: `d-${n++}` })],
      next_cursor: `cur-${n}`,
    }), 2);
    expect(truncRes.complete).toBe(false);

    // Dropdown picker only offers succeeded + compatible project drafts.
    expect(eligibleDraftsForSlot({ projectId: "prj-a" }, ok.drafts).map((d) => d.draft_id)).toEqual(["d-page2"]);
    expect(eligibleDraftsForSlot({ projectId: "prj-b" }, ok.drafts)).toEqual([]);
  });

  it("B2-AC3: calendar/deleteEvent removes only the slot and leaves the draft intact in Studio", () => {
    let store = makeBaseStore();
    store = workbenchReducer(store, {
      type: "calendar/upsertEvent",
      event: makeEvent({ id: "ev-del-slot", planId: "plan-b2", draftId: "draft-B", status: "scheduled" }),
      createLibraryAsset: false,
    });
    store = workbenchReducer(store, { type: "calendar/deleteEvent", eventId: "ev-del-slot" });
    expect(store.data.calendar.events).toHaveLength(0);
    expect(store.data.studio.draftId).toBe("draft-B");
    expect(store.data.plans.find((p) => p.id === "plan-b2")?.status).toBe("draft");
  });

  it("B2-AC4: plan.status stays consistent across upsertEvent, scheduleUpdate, scheduleMarkPublished, writePlanSlots, and deleteEvent", () => {
    let store = makeBaseStore();
    store = workbenchReducer(store, {
      type: "calendar/upsertEvent",
      event: makeEvent({ id: "ev-p1", planId: "plan-b2", draftId: "draft-B", status: "scheduled" }),
      createLibraryAsset: false,
    });
    expect(store.data.plans.find((p) => p.id === "plan-b2")?.status).toBe("prepared");
    expect(derivePlanStatus(store.data.plans[0], store.data.calendar.events)).toBe("prepared");
    expect(derivePlanStatusBadge("prepared")).toEqual(["badge-sky", "Prepared"]);

    store = workbenchReducer(store, {
      type: "calendar/scheduleUpdate",
      eventId: "ev-p1",
      eventStatus: "draft",
      runState: makeRunState({ state: "failed" }),
    });
    expect(store.data.plans.find((p) => p.id === "plan-b2")?.status).toBe("draft");
    expect(deriveSlotDisplayStatus(store.data.calendar.events[0]).label).toBe("Failed");

    store = workbenchReducer(store, {
      type: "calendar/scheduleMarkPublished",
      eventId: "ev-p1",
      nowIso: "2027-01-02T10:05:00Z",
    });
    expect(store.data.plans.find((p) => p.id === "plan-b2")?.status).toBe("published");
    expect(deriveSlotDisplayStatus(store.data.calendar.events[0]).label).toBe("sent");

    // Replacing slots resets status to draft and preserves existing slot projectId.
    store = workbenchReducer(store, {
      type: "project/switch",
      projectId: "prj-b",
    });
    store = workbenchReducer(store, {
      type: "calendar/writePlanSlots",
      planId: "plan-b2",
      status: "draft",
      preparedAt: "Prepared again",
      events: [
        {
          id: "ev-p2",
          date: "2027-01-03",
          time: "09:00",
          title: "Day 1",
          body: "Body",
          personaId: "per-1",
          platforms: ["bluesky"],
          assetIds: [],
        },
      ],
    });
    expect(store.data.plans.find((p) => p.id === "plan-b2")?.status).toBe("draft");
    expect(store.data.calendar.events.find((e) => e.id === "ev-p2")?.projectId).toBe("prj-a");

    // Deleting last slot resets plan status to draft.
    store = workbenchReducer(store, { type: "calendar/deleteEvent", eventId: "ev-p2" });
    expect(store.data.plans.find((p) => p.id === "plan-b2")?.status).toBe("draft");
  });

  it("B2-AC4: deriveSlotDisplayStatus covers all schedule run states consistently", () => {
    expect(deriveSlotDisplayStatus({ status: "published" }).label).toBe("sent");
    expect(deriveSlotDisplayStatus({ status: "scheduled", scheduleRun: makeRunState({ needsReconcile: true }) }).label).toBe("Needs check");
    expect(deriveSlotDisplayStatus({ status: "scheduled", scheduleRun: makeRunState({ state: "executing" }) }).label).toBe("Publishing…");
    expect(deriveSlotDisplayStatus({ status: "scheduled", scheduleRun: makeRunState({ state: "failed" }) }).label).toBe("Failed");
    expect(deriveSlotDisplayStatus({ status: "scheduled", scheduleRun: makeRunState({ state: "awaiting_confirmation" }) }).label).toBe("Due");
    expect(deriveSlotDisplayStatus({ status: "scheduled", scheduleRun: makeRunState({ state: "missed" }) }).label).toBe("Missed");
    expect(deriveSlotDisplayStatus({ status: "scheduled", scheduleRun: makeRunState({ state: "canceled" }) }).label).toBe("Canceled");
    expect(deriveSlotDisplayStatus({ status: "scheduled" }).label).toBe("scheduled");
    expect(deriveSlotDisplayStatus({ status: "draft" }).label).toBe("draft");
  });

  it("B2-AC4: calendar/copyEvent never fabricates an unpublished duplicate with status=published", () => {
    let store = makeBaseStore();
    store = {
      ...store,
      data: {
        ...store.data,
        calendar: {
          ...store.data.calendar,
          events: [makeEvent({ id: "ev-pub", draftId: "draft-B", status: "published" })],
        },
      },
    };
    const next = workbenchReducer(store, { type: "calendar/copyEvent", eventId: "ev-pub", newId: "ev-pub-copy" });
    const copy = next.data.calendar.events.find((e) => e.id === "ev-pub-copy");
    expect(copy?.status).toBe("draft");
  });

  it("B2-AC5: 80 seeded random UX-order steps keep zero orphans, zero cross-project leaks, and consistent plan status", () => {
    const rng = mulberry32(20270102);
    let store = makeBaseStore();
    const liveDrafts = new Set<string>(["draft-A", "draft-B", "draft-C"]);
    let seq = 0;

    for (let step = 0; step < 80; step += 1) {
      const op = Math.floor(rng() * 8);
      if (op === 0) {
        // Switch Home -> Project -> Studio -> Campaigns -> Calendar
        const navs = ["home", "project", "studio", "campaigns", "calendar"] as const;
        store = workbenchReducer(store, { type: "nav/set", nav: navs[step % navs.length] });
      } else if (op === 1) {
        // Switch project
        const pid = rng() < 0.5 ? "prj-a" : "prj-b";
        store = workbenchReducer(store, { type: "project/switch", projectId: pid });
      } else if (op === 2) {
        // Create draft slot in active project
        seq += 1;
        const draftId = Array.from(liveDrafts)[Math.floor(rng() * Math.max(1, liveDrafts.size))];
        store = workbenchReducer(store, {
          type: "calendar/upsertEvent",
          event: makeEvent({
            id: `ev-rnd-${seq}`,
            planId: rng() < 0.7 ? "plan-b2" : undefined,
            projectId: store.data.activeProjectId,
            draftId,
            status: rng() < 0.5 ? "draft" : "scheduled",
            date: `2027-01-${String(2 + (seq % 20)).padStart(2, "0")}`,
          }),
          createLibraryAsset: false,
        });
      } else if (op === 3 && store.data.calendar.events.length > 0) {
        // Explicit rebind to a live draft
        const ev = store.data.calendar.events[Math.floor(rng() * store.data.calendar.events.length)];
        const draftId = liveDrafts.size > 0
          ? Array.from(liveDrafts)[Math.floor(rng() * liveDrafts.size)]
          : undefined;
        store = workbenchReducer(store, { type: "calendar/bindDraft", eventId: ev.id, draftId });
      } else if (op === 4 && store.data.calendar.events.length > 0) {
        // Move/reschedule event
        const ev = store.data.calendar.events[Math.floor(rng() * store.data.calendar.events.length)];
        store = workbenchReducer(store, {
          type: "calendar/moveEvent",
          eventId: ev.id,
          date: `2027-01-${String(2 + (step % 25)).padStart(2, "0")}`,
        });
      } else if (op === 5 && store.data.calendar.events.length > 0) {
        // Delete single slot (draft stays intact)
        const ev = store.data.calendar.events[Math.floor(rng() * store.data.calendar.events.length)];
        const prevDraftId = store.data.studio.draftId;
        store = workbenchReducer(store, { type: "calendar/deleteEvent", eventId: ev.id });
        expect(store.data.studio.draftId).toBe(prevDraftId);
      } else if (op === 6 && liveDrafts.size > 1) {
        // Delete a draft -> clears all bound unlocked slots
        const target = Array.from(liveDrafts)[Math.floor(rng() * liveDrafts.size)];
        liveDrafts.delete(target);
        store = workbenchReducer(store, { type: "draft/clearDeleted", draftId: target });
        expect(store.data.calendar.events.some((ev) => ev.draftId === target)).toBe(false);
      } else {
        // Reconcile against liveDrafts
        store = workbenchReducer(store, {
          type: "calendar/reconcileOrphans",
          knownDraftIds: Array.from(liveDrafts),
        });
      }

      // Invariants after every single step:
      const planIds = new Set(store.data.plans.map((p) => p.id));
      const projectIds = new Set(store.data.projects.map((p) => p.id));
      for (const ev of store.data.calendar.events) {
        if (ev.planId) expect(planIds.has(ev.planId)).toBe(true);
        if (ev.projectId) expect(projectIds.has(ev.projectId)).toBe(true);
        if (ev.draftId) expect(liveDrafts.has(ev.draftId)).toBe(true);
      }
      for (const plan of store.data.plans) {
        expect(plan.status).toBe(derivePlanStatus(plan, store.data.calendar.events));
      }
    }
  });
});
