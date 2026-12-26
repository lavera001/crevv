// Batch 2b: library / calendar / campaigns / persona — render, navigation
// and all three fallback states per page. Offline mocks only.
import { afterEach, describe, expect, it } from "vitest";
import { act, type ComponentType } from "react";
import { cleanup, click, render } from "./render-utils";
import { App } from "../src/App";
// CV-48: the sidebar reads the workbench store, so <App/> renders need the provider.
import { WorkbenchProvider } from "../src/components/state/WorkbenchProvider";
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
  const empty = render(<View state="empty" />);
  expect(empty.getByTestId("state-empty").textContent).toContain(emptyTitle);
  cleanup();

  const loading = render(<View state="loading" />);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
  expect(loading.getByTestId(skeletonId)).toBeTruthy();
  cleanup();

  const failed = render(<View state="error" />);
  expect(failed.getByTestId("state-error").textContent).toContain(errorPrefix);
}

describe("batch 2b — library", () => {
  it("renders tabs, toolbar and the asset grid", () => {
    const { getByTestId } = render(<LibraryView />);
    expect(getByTestId("page-library")).toBeTruthy();
    expect(getByTestId("lib-mode-card")).toBeTruthy();
    expect(getByTestId("lib-toolbar")).toBeTruthy();
    expect(getByTestId("libCardsGrid")).toBeTruthy();
    expect(getByTestId("lib-card-0")).toBeTruthy();
  });

  it("is reachable by clicking nav-library", async () => {
    const { getByTestId } = render(<WorkbenchProvider><App /></WorkbenchProvider>);
    await click(getByTestId("nav-library"));
    expect(getByTestId("page-library")).toBeTruthy();
  });

  it("covers empty, skeleton and error states", async () => {
    await expectThreeStates(LibraryView, "library-skeleton", "素材库还是空的", "素材库加载失败");
  });
});

describe("batch 2b — calendar", () => {
  it("renders KPIs, controls and the month grid", () => {
    const { getByTestId } = render(<CalendarView />);
    expect(getByTestId("page-calendar")).toBeTruthy();
    expect(getByTestId("cal-plan-strip")).toBeTruthy();
    expect(getByTestId("cal-kpi-strip")).toBeTruthy();
    expect(getByTestId("cal-month-grid")).toBeTruthy();
    expect(getByTestId("cal-event-1")).toBeTruthy();
  });

  it("is reachable by clicking nav-calendar", async () => {
    const { getByTestId } = render(<WorkbenchProvider><App /></WorkbenchProvider>);
    await click(getByTestId("nav-calendar"));
    expect(getByTestId("page-calendar")).toBeTruthy();
  });

  it("covers empty, skeleton and error states", async () => {
    await expectThreeStates(CalendarView, "calendar-skeleton", "当前筛选下没有排期", "日历数据加载失败");
  });
});

describe("batch 2b — campaigns", () => {
  it("renders the plan list, stepper and five sections", () => {
    const { getByTestId } = render(<CampaignsView />);
    expect(getByTestId("page-campaigns")).toBeTruthy();
    expect(getByTestId("campaign-shell")).toBeTruthy();
    expect(getByTestId("campaign-list")).toBeTruthy();
    expect(getByTestId("plan-stepper")).toBeTruthy();
    expect(getByTestId("camp-grid")).toBeTruthy();
    expect(getByTestId("plan-day-row-4")).toBeTruthy();
  });

  // m1-ui-visual-b3：populated 照搬原型后的关键默认态文案。
  it("matches the prototype default-state copy (b3)", () => {
    const { getByTestId } = render(<CampaignsView />);
    expect(getByTestId("page-subtitle").textContent).toBe("Batch plans · prepare weeks or months of slots, then finalise once");
    const headInput = getByTestId("campaign-head").querySelector("input") as HTMLInputElement;
    expect(headInput.value).toBe("Autumn 35mm Essay Run");
    expect(getByTestId("campaign-head").textContent).toContain("Draft plan");
    expect(getByTestId("campaign-head").textContent).toContain("Manual approval");
    expect(getByTestId("camp-grid").textContent).toContain("90 items");
    expect(getByTestId("camp-grid").textContent).toContain("Show all 15 days");
    expect(getByTestId("camp-grid").textContent).toContain("3/3 confirmed");
    const tomorrow = addDaysLocalIso(getLocalTodayParts().todayIso, 1);
    const tomorrowLabel = `${Number(tomorrow.slice(5, 7))}·${Number(tomorrow.slice(8, 10))}`;
    expect(getByTestId("plan-day-row-0").textContent).toContain(tomorrowLabel);
  });

  it("is reachable by clicking nav-campaigns", async () => {
    const { getByTestId } = render(<WorkbenchProvider><App /></WorkbenchProvider>);
    await click(getByTestId("nav-campaigns"));
    expect(getByTestId("page-campaigns")).toBeTruthy();
  });

  it("covers empty, skeleton and error states", async () => {
    await expectThreeStates(CampaignsView, "campaigns-skeleton", "还没有批量计划", "批量计划加载失败");
  });
});

describe("batch 2b — persona", () => {
  it("renders the profile and four channel groups", () => {
    const { getByTestId } = render(<PersonaView />);
    expect(getByTestId("page-persona")).toBeTruthy();
    expect(getByTestId("persona-chips")).toBeTruthy();
    expect(getByTestId("persona-profile")).toBeTruthy();
    expect(getByTestId("persona-info-blocks")).toBeTruthy();
    expect(getByTestId("persona-group-3")).toBeTruthy();
  });

  // m1-ui-visual-b3：populated 照搬原型后的关键默认态文案与分组计数。
  it("matches the prototype default-state copy and group counts (b3)", () => {
    const { getByTestId } = render(<PersonaView />);
    expect(getByTestId("page-subtitle").textContent).toBe("Creator voices and the destination accounts each persona posts to");
    expect(getByTestId("persona-profile").textContent).toContain("8 connected channels");
    expect(getByTestId("persona-info-blocks").textContent).toContain("RedNote / Xiaohongshu");
    expect(getByTestId("persona-info-blocks").textContent).toContain("Blocks: crypto, get rich quick, drop-shipping");
    // Connected 8 / Ready 4 / Coming soon · Global 21 / Coming soon · Chinese 8。
    expect(getByTestId("persona-group-0").children.length).toBe(8);
    expect(getByTestId("persona-group-1").children.length).toBe(4);
    expect(getByTestId("persona-group-2").children.length).toBe(21);
    expect(getByTestId("persona-group-3").children.length).toBe(8);
    expect(getByTestId("persona-group-0").textContent).toContain("@mayacreates.studio · 42.8K");
    expect(getByTestId("persona-group-1").textContent).toContain("You supply the webhook or token");
  });

  it("is reachable by clicking nav-persona", async () => {
    const { getByTestId } = render(<WorkbenchProvider><App /></WorkbenchProvider>);
    await click(getByTestId("nav-persona"));
    expect(getByTestId("page-persona")).toBeTruthy();
  });

  it("covers empty, skeleton and error states", async () => {
    await expectThreeStates(PersonaView, "persona-skeleton", "还没有 Persona", "Persona 加载失败");
  });
});
