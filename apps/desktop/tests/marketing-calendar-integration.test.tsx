import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CalendarView } from "../src/components/views/calendar";
import { setInvoke } from "../src/bridge";
import { MARKETING_CALENDAR_STORAGE_KEY } from "../src/bridge-contract.draft";
import { cleanup, flushEffects, render } from "./render-utils";

const boxingDay = {
  id: "boxing_day",
  name: "Boxing Day",
  date: "2026-12-26",
  category: "holiday",
  content_angles: ["Post-Christmas sale launch", "Boxing Day travel and sport edits"],
  approximate: false,
};
const thanksgiving = {
  id: "christmas",
  name: "Christmas Day",
  date: "2026-12-25",
  category: "holiday",
  content_angles: ["Christmas gift guides", "Festive recipe and decor content"],
  approximate: false,
};

type Captured = Array<{ command: string; args: Record<string, unknown> | undefined }>;

beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(2026, 11, 16, 10, 0, 0)); });
afterEach(() => { vi.useRealTimers();
  cleanup();
  setInvoke(async () => {
    throw new Error("bridge 未接入：桌面宿主未注入 invoke");
  });
  if (typeof localStorage !== "undefined") localStorage.removeItem(MARKETING_CALENDAR_STORAGE_KEY);
});

// AC-MCAL-12: the persisted selection drives the bridge request and the marks.
describe("Calendar / Settings integration (AC-MCAL-12)", () => {
  it("sends manual=UK,CA and shows UK-only marks", async () => {
    localStorage.setItem(MARKETING_CALENDAR_STORAGE_KEY, "default=US|manual=UK,CA");
    const captured: Captured = [];
    setInvoke(async (command, args) => {
      captured.push({ command, args });
      return {
        ok: true,
        result: {
          year: 2026,
          effective_regions: ["UK", "CA"],
          invalid_selection: false,
          events: [boxingDay],
        },
      };
    });
    const view = render(<CalendarView />);
    await flushEffects();
    expect(captured.length).toBe(1);
    expect(captured[0].command).toBe("bridge_marketing_calendar_list");
    expect(captured[0].args).toEqual({
      params: { year: 2026, selection: "default=US|manual=UK,CA" },
    });
    expect(view.getByTestId("cal-mkt-boxing_day-2026-12-26")).toBeTruthy();
  });

  it("sends the default selection when manual regions are cleared", async () => {
    localStorage.setItem(MARKETING_CALENDAR_STORAGE_KEY, "default=US|manual=");
    const captured: Captured = [];
    setInvoke(async (command, args) => {
      captured.push({ command, args });
      return {
        ok: true,
        result: {
          year: 2026,
          effective_regions: ["US"],
          invalid_selection: false,
          events: [thanksgiving],
        },
      };
    });
    const view = render(<CalendarView />);
    await flushEffects();
    expect(captured[0].args).toEqual({
      params: { year: 2026, selection: "default=US|manual=" },
    });
    expect(view.getByTestId("cal-mkt-christmas-2026-12-25")).toBeTruthy();
  });
});
