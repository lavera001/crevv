// Batch 2b: library / calendar / campaigns / persona — render, navigation
// and all three fallback states per page. Offline mocks only.
import { afterEach, describe, expect, it } from "vitest";
import { act, type ComponentType } from "react";
import { cleanup, click, render } from "./render-utils";
import { App } from "../src/App";
import { LibraryView } from "../src/components/views/library";
import { CalendarView } from "../src/components/views/calendar";
import { CampaignsView } from "../src/components/views/campaigns";
import { PersonaView } from "../src/components/views/persona";
import type { ViewState } from "../src/components/views/shared";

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
    const { getByTestId } = render(<App />);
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
    const { getByTestId } = render(<App />);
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

  it("is reachable by clicking nav-campaigns", async () => {
    const { getByTestId } = render(<App />);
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

  it("is reachable by clicking nav-persona", async () => {
    const { getByTestId } = render(<App />);
    await click(getByTestId("nav-persona"));
    expect(getByTestId("page-persona")).toBeTruthy();
  });

  it("covers empty, skeleton and error states", async () => {
    await expectThreeStates(PersonaView, "persona-skeleton", "还没有 Persona", "Persona 加载失败");
  });
});
