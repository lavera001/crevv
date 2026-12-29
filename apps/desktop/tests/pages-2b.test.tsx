// Batch 2b: library / calendar / campaigns / persona — render, navigation
// and all three fallback states per page. Offline mocks only.
import { afterEach, describe, expect, it } from "vitest";
import { act, type ComponentType } from "react";
import { cleanup, click, render } from "./render-utils";
import { App } from "../src/App";
// CV-48: the sidebar reads the workbench store, so <App/> renders need the provider.
import { SampleWorkbenchProvider } from "./sample-fixture";
import { LibraryView } from "../src/components/views/library";
import { CalendarView } from "../src/components/views/calendar";
import { CampaignsView } from "../src/components/views/campaigns";
import { PersonaView } from "../src/components/views/persona";
import type { ViewState } from "../src/components/views/shared";
import { addDaysLocalIso, getLocalTodayParts } from "../src/bridge-contract.draft";

afterEach(() => {
  cleanup();
});

async function expectThreeStates(
  View: ComponentType<{ state?: ViewState }>,
  skeletonId: string,
  emptyTitle: string,
  errorPrefix: string,
) {
  const empty = render(<SampleWorkbenchProvider><View state="empty" /></SampleWorkbenchProvider>);
  expect(empty.getByTestId("state-empty").textContent).toContain(emptyTitle);
  cleanup();

  const loading = render(<SampleWorkbenchProvider><View state="loading" /></SampleWorkbenchProvider>);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
  expect(loading.getByTestId(skeletonId)).toBeTruthy();
  cleanup();

  const failed = render(<SampleWorkbenchProvider><View state="error" /></SampleWorkbenchProvider>);
  expect(failed.getByTestId("state-error").textContent).toContain(errorPrefix);
}

describe("batch 2b — library", () => {
  it("renders tabs, toolbar and the asset grid", () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><LibraryView /></SampleWorkbenchProvider>);
    expect(getByTestId("page-library")).toBeTruthy();
    expect(getByTestId("lib-mode-card")).toBeTruthy();
    expect(getByTestId("lib-toolbar")).toBeTruthy();
    expect(getByTestId("libCardsGrid")).toBeTruthy();
    expect(getByTestId("lib-card-0")).toBeTruthy();
  });

  it("is reachable by clicking nav-library", async () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><App /></SampleWorkbenchProvider>);
    await click(getByTestId("nav-library"));
    expect(getByTestId("page-library")).toBeTruthy();
  });

  it("covers empty, skeleton and error states", async () => {
    await expectThreeStates(LibraryView, "library-skeleton", "Your library is empty", "Failed to load library");
  });
});

describe("batch 2b — calendar", () => {
  it("renders KPIs, controls and the month grid", () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><CalendarView /></SampleWorkbenchProvider>);
    expect(getByTestId("page-calendar")).toBeTruthy();
    expect(getByTestId("cal-plan-strip")).toBeTruthy();
    expect(getByTestId("cal-kpi-strip")).toBeTruthy();
    expect(getByTestId("cal-month-grid")).toBeTruthy();
    expect(getByTestId("cal-event-1")).toBeTruthy();
  });

  it("is reachable by clicking nav-calendar", async () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><App /></SampleWorkbenchProvider>);
    await click(getByTestId("nav-calendar"));
    expect(getByTestId("page-calendar")).toBeTruthy();
  });

  it("covers empty, skeleton and error states", async () => {
    await expectThreeStates(CalendarView, "calendar-skeleton", "No scheduled items match", "Failed to load calendar");
  });
});

describe("batch 2b — campaigns", () => {
  it("renders the plan list, stepper and five sections", () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><CampaignsView /></SampleWorkbenchProvider>);
    expect(getByTestId("page-campaigns")).toBeTruthy();
    expect(getByTestId("campaign-shell")).toBeTruthy();
    expect(getByTestId("campaign-list")).toBeTruthy();
    expect(getByTestId("plan-stepper")).toBeTruthy();
    expect(getByTestId("camp-grid")).toBeTruthy();
    expect(getByTestId("plan-day-row-4")).toBeTruthy();
  });

  // m1-ui-visual-b3：populated 照搬原型后的关键默认态文案。
  it("matches the prototype default-state copy (b3)", () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><CampaignsView /></SampleWorkbenchProvider>);
    expect(getByTestId("page-subtitle").textContent).toBe("Batch plans · prepare weeks or months of slots, then finalise once");
    const headInput = getByTestId("campaign-head").querySelector("input") as HTMLInputElement;
    expect(headInput.value).toBe("Autumn 35mm Essay Run");
    expect(getByTestId("campaign-head").textContent).toContain("Draft plan");
    expect(getByTestId("campaign-head").textContent).toContain("Manual approval");
    expect(getByTestId("camp-grid").textContent).toContain("90 items");
    expect(getByTestId("camp-grid").textContent).toContain("Show all 15 days");
    expect(getByTestId("camp-grid").textContent).toContain("0/3 confirmed");
    const tomorrow = addDaysLocalIso(getLocalTodayParts().todayIso, 1);
    const tomorrowLabel = `${Number(tomorrow.slice(5, 7))}·${Number(tomorrow.slice(8, 10))}`;
    expect(getByTestId("plan-day-row-0").textContent).toContain(tomorrowLabel);
  });

  it("is reachable by clicking nav-campaigns", async () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><App /></SampleWorkbenchProvider>);
    await click(getByTestId("nav-campaigns"));
    expect(getByTestId("page-campaigns")).toBeTruthy();
  });

  it("covers empty, skeleton and error states", async () => {
    await expectThreeStates(CampaignsView, "campaigns-skeleton", "No campaign plans yet", "Failed to load campaign plans");
  });
});

describe("batch 2b — persona", () => {
  it("renders the profile and four channel groups", () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><PersonaView /></SampleWorkbenchProvider>);
    expect(getByTestId("page-persona")).toBeTruthy();
    expect(getByTestId("persona-chips")).toBeTruthy();
    expect(getByTestId("persona-profile")).toBeTruthy();
    expect(getByTestId("persona-info-blocks")).toBeTruthy();
    expect(getByTestId("persona-group-3")).toBeTruthy();
  });

  // m1-ui-visual-b3：populated 照搬原型后的关键默认态文案与分组计数。
  it("matches the prototype default-state copy and group counts (b3)", () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><PersonaView /></SampleWorkbenchProvider>);
    expect(getByTestId("page-subtitle").textContent).toBe("Creator voices and the destination accounts each persona posts to");
    expect(getByTestId("persona-profile").textContent).toContain("0 connected channels");
    expect(getByTestId("persona-info-blocks").textContent).toContain("RedNote / Xiaohongshu");
    expect(getByTestId("persona-info-blocks").textContent).toContain("Blocks: crypto, get rich quick, drop-shipping");
    // No mock connected accounts on boot; Bluesky, X, and batch-1 platforms sit in the connectable group,
    // all remaining 26 destinations are Coming soon with zero local-note mock badges.
    expect(getByTestId("persona-group-1").children.length).toBe(15);
    expect(getByTestId("persona-group-2").children.length).toBe(16);
    expect(getByTestId("persona-group-3").children.length).toBe(10);
    expect(getByTestId("persona-group-1").textContent).toContain("Connect");
    expect(getByTestId("persona-group-1").textContent).not.toContain("Local note only");
    expect(getByTestId("persona-group-1").textContent).not.toContain("Not linked");
    expect(getByTestId("persona-group-1").textContent).not.toContain("Ready to connect");
    expect(document.body.textContent).not.toContain("Add note");
  });

  it("is reachable by clicking nav-persona", async () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><App /></SampleWorkbenchProvider>);
    await click(getByTestId("nav-persona"));
    expect(getByTestId("page-persona")).toBeTruthy();
  });

  it("covers empty, skeleton and error states", async () => {
    await expectThreeStates(PersonaView, "persona-skeleton", "No personas yet", "Failed to load personas");
  });
});
