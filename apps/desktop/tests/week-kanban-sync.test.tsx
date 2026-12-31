// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "./render-utils";
import { CalendarView } from "../src/components/views/calendar";
import { CampaignsView } from "../src/components/views/campaigns";
import { WorkbenchProvider, useWorkbenchStore } from "../src/components/state/WorkbenchProvider";
import { createSampleWorkbenchData } from "./sample-fixture";
import type { CalendarEventWithDraft, WorkbenchData } from "../src/components/state/types";

vi.mock("../src/bridge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/bridge")>();
  return {
    ...actual,
    callBridge: vi.fn(async () => ({ events: [] })),
    draftList: vi.fn(async () => ({ drafts: [] })),
    engineList: vi.fn(async () => ({ engines: [] })),
  };
});

let latestStore: () => ReturnType<typeof useWorkbenchStore>;

function StoreProbe() {
  const store = useWorkbenchStore();
  latestStore = () => store;
  return null;
}

function makeData(patch?: (d: WorkbenchData) => void): WorkbenchData {
  const data = createSampleWorkbenchData();
  data.calendar.viewMode = "week";
  data.calendar.todayIso = "2026-12-16";
  data.calendar.focusedDate = "2026-12-16";
  data.calendar.year = 2026;
  data.calendar.month = 11;
  patch?.(data);
  return data;
}

function makeDataTransfer() {
  const store = new Map<string, string>();
  return {
    effectAllowed: "",
    dropEffect: "",
    setData: (k: string, v: string) => { store.set(k, v); },
    getData: (k: string) => store.get(k) ?? "",
  };
}

function fireDragDrop(source: Element, target: Element) {
  const dt = makeDataTransfer();
  const dragStart = new Event("dragstart", { bubbles: true, cancelable: true }) as Event & { dataTransfer: ReturnType<typeof makeDataTransfer> };
  Object.defineProperty(dragStart, "dataTransfer", { value: dt });
  source.dispatchEvent(dragStart);

  const dragOver = new Event("dragover", { bubbles: true, cancelable: true }) as Event & { dataTransfer: ReturnType<typeof makeDataTransfer> };
  Object.defineProperty(dragOver, "dataTransfer", { value: dt });
  target.dispatchEvent(dragOver);

  const drop = new Event("drop", { bubbles: true, cancelable: true }) as Event & { dataTransfer: ReturnType<typeof makeDataTransfer> };
  Object.defineProperty(drop, "dataTransfer", { value: dt });
  target.dispatchEvent(drop);
}

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe("Week kanban Mon–Sun, drag, approval & Calendar–Campaigns sync", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it("renders Mon–Sun columns for the anchor week (including Sunday anchor)", async () => {
    const view = render(
      <WorkbenchProvider initialData={makeData((d) => { d.calendar.focusedDate = "2026-12-20"; })} initialHydrated>
        <StoreProbe />
        <CalendarView />
      </WorkbenchProvider>,
    );
    await flush();
    const cells = Array.from(view.getByTestId("cal-week-grid").querySelectorAll("[data-cal-cell-date]"));
    expect(cells.map((c) => c.getAttribute("data-cal-cell-date"))).toEqual([
      "2026-12-14",
      "2026-12-15",
      "2026-12-16",
      "2026-12-17",
      "2026-12-18",
      "2026-12-19",
      "2026-12-20",
    ]);
    expect(cells[0].textContent).toContain("Mon 12·14");
    expect(cells[6].textContent).toContain("Sun 12·20");
    expect(view.getByTestId("cal-month-label").textContent).toBe("Week of 2026-12-14");
  });

  it("drags an unlocked event to another day column and blocks dragging locked events", async () => {
    const data = makeData((d) => {
      d.calendar.events = [
        {
          id: "ev-drag",
          title: "Draggable Draft",
          body: "hello",
          date: "2026-12-14",
          time: "09:00",
          status: "draft",
          personaId: d.personas[0]?.id ?? "per-1",
          platforms: ["bluesky"],
          hashtags: [],
          bundleSummary: "Draft",
          projectId: d.activeProjectId,
          assetIds: [],
        },
        {
          id: "ev-lock",
          title: "Locked Run",
          body: "in flight",
          date: "2026-12-15",
          time: "10:00",
          status: "scheduled",
          personaId: d.personas[0]?.id ?? "per-1",
          platforms: ["bluesky"],
          hashtags: [],
          bundleSummary: "Scheduled",
          projectId: d.activeProjectId,
          assetIds: [],
          scheduleRun: {
            state: "executing",
            needsReconcile: true,
            occurrenceKey: "occ-lock",
            dueAtLocal: "2026-12-15T10:00",
            updatedAt: "2026-12-15T10:00:00Z",
            attempts: 1,
            runId: "srun-lock",
            idempotencyKey: "idem-lock",
          },
        } as CalendarEventWithDraft,
      ];
    });
    const view = render(
      <WorkbenchProvider initialData={data} initialHydrated>
        <StoreProbe />
        <CalendarView />
      </WorkbenchProvider>,
    );
    await flush();

    const dragCard = view.getByTestId("cal-week-event-ev-drag");
    const lockCard = view.getByTestId("cal-week-event-ev-lock");
    expect(dragCard.getAttribute("draggable")).toBe("true");
    expect(lockCard.getAttribute("draggable")).toBe("false");

    const fridayCell = view.getByTestId("cal-week-grid").querySelector('[data-cal-cell-date="2026-12-18"]')!;
    await act(async () => {
      fireDragDrop(dragCard, fridayCell);
    });
    await flush();
    expect(latestStore().data.calendar.events.find((e) => e.id === "ev-drag")?.date).toBe("2026-12-18");

    await act(async () => {
      fireDragDrop(lockCard, fridayCell);
    });
    await flush();
    expect(latestStore().data.calendar.events.find((e) => e.id === "ev-lock")?.date).toBe("2026-12-15");
  });

  it("approves a draft in Week kanban and syncs counts to Calendar plan strip and Campaigns", async () => {
    const data = makeData((d) => {
      const planId = d.plans[0].id;
      d.calendar.events = [
        {
          id: "ev-plan-draft",
          planId,
          title: "Campaign Slot Draft",
          body: "copy",
          date: "2026-12-16",
          time: "09:30",
          status: "draft",
          personaId: d.plans[0].personaId,
          platforms: ["bluesky"],
          hashtags: [],
          bundleSummary: "Plan slot",
          projectId: d.activeProjectId,
          assetIds: [],
        },
      ];
    });
    const planId = data.plans[0].id;
    const view = render(
      <WorkbenchProvider initialData={data} initialHydrated>
        <StoreProbe />
        <CalendarView />
        <CampaignsView />
      </WorkbenchProvider>,
    );
    await flush();

    expect(view.getByTestId(`cal-plan-counts-${planId}`).textContent).toBe("1 draft · 0 scheduled · 0 sent");
    expect(view.getByTestId("camp-grid").textContent).toContain("1 draft");

    await act(async () => {
      (view.getByTestId("cal-week-event-ev-plan-draft-approve") as HTMLElement).click();
    });
    await flush();

    expect(latestStore().data.calendar.events.find((e) => e.id === "ev-plan-draft")?.status).toBe("scheduled");
    expect(view.getByTestId(`cal-plan-counts-${planId}`).textContent).toBe("0 draft · 1 scheduled · 0 sent");
    expect(view.getByTestId("camp-grid").textContent).toContain("1 scheduled");
    expect(document.querySelector('[data-testid="cal-week-event-ev-plan-draft-approve"]')).toBeNull();
  });

  it("syncs Campaigns header approval badge with autoApprove while keeping manual final confirmation", async () => {
    const data = makeData((d) => {
      d.plans[0].autoApprove = false;
    });
    const view = render(
      <WorkbenchProvider initialData={data} initialHydrated>
        <StoreProbe />
        <CampaignsView />
      </WorkbenchProvider>,
    );
    await flush();

    expect(view.getByTestId("campApprovalBadge").textContent).toContain("Manual approval");
    await act(async () => {
      (view.getByTestId("campAutoApprove") as HTMLElement).click();
    });
    await flush();
    expect(latestStore().data.plans[0].autoApprove).toBe(true);
    expect(view.getByTestId("campApprovalBadge").textContent).toContain("Auto-approve on");
  });
});
