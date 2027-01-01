import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CalendarView } from "../src/components/views/calendar";
import { setInvoke } from "../src/bridge";
import { MARKETING_CALENDAR_STORAGE_KEY } from "../src/bridge-contract.draft";
import { cleanup, flushEffects, render } from "./render-utils";

// The UI grid renders MOCK_CALENDAR.month=11 (JS zero-indexed = December
// 2026), so the mark fixture uses a December date that is actually on screen.
const boxingDay = {
  id: "boxing_day",
  name: "Boxing Day",
  date: "2026-12-26",
  category: "holiday",
  content_angles: ["Post-Christmas sale launch", "Boxing Day travel and sport edits"],
  approximate: false,
};

function mockCalendar(events: unknown[]) {
  setInvoke(async (command) => {
    if (command === "bridge_marketing_calendar_list") {
      return {
        ok: true,
        result: {
          year: 2026,
          effective_regions: ["US"],
          invalid_selection: false,
          events,
        },
      };
    }
    throw new Error(`unexpected command: ${command}`);
  });
}

beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(2026, 11, 16, 10, 0, 0)); });
afterEach(() => { vi.useRealTimers();
  cleanup();
  setInvoke(async () => {
    throw new Error("bridge 未接入：桌面宿主未注入 invoke");
  });
  if (typeof localStorage !== "undefined") localStorage.removeItem(MARKETING_CALENDAR_STORAGE_KEY);
});

// AC-MCAL-9 / AC-MCAL-10: marks render in the day cell with a readable title.
describe("Calendar marketing marks (AC-MCAL-9/10)", () => {
  it("renders a badge-pill mark on the event's date cell", async () => {
    mockCalendar([boxingDay]);
    const view = render(<CalendarView />);
    await flushEffects();
    const mark = view.getByTestId("cal-mkt-boxing_day-2026-12-26");
    expect(mark.textContent).toContain("Boxing Day");
    expect(mark.className).toContain("badge-pill");
    expect(mark.className).toContain("badge-amber");
  });

  it("title carries the en name and both content angles", async () => {
    mockCalendar([boxingDay]);
    const view = render(<CalendarView />);
    await flushEffects();
    const mark = view.getByTestId("cal-mkt-boxing_day-2026-12-26");
    expect(mark.getAttribute("title")).toBe(
      "Boxing Day — Post-Christmas sale launch · Boxing Day travel and sport edits",
    );
  });
});
