import { afterEach, describe, expect, it } from "vitest";
import { act } from "react";
import { SettingsView } from "../src/components/views/settings";
import { MARKETING_CALENDAR_STORAGE_KEY } from "../src/bridge-contract.draft";
import { cleanup, click, render } from "./render-utils";

async function goGeneral(view: { getByTestId: (id: string) => HTMLElement }): Promise<void> {
  await click(view.getByTestId("settings-nav-general"));
}

/// React tracks input values; set via the native prototype setter so the
/// synthetic onChange fires when the click event is dispatched.
function toggle(el: HTMLElement): void {
  const input = el as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "checked",
  )!.set!;
  act(() => {
    setter.call(input, !input.checked);
    input.dispatchEvent(new Event("click", { bubbles: true }));
  });
}

afterEach(() => {
  cleanup();
  if (typeof localStorage !== "undefined") localStorage.removeItem(MARKETING_CALENDAR_STORAGE_KEY);
});

// AC-MCAL-11: default radio + four manual checkboxes + localStorage roundtrip.
describe("Settings marketing region multi-select (AC-MCAL-11)", () => {
  it("saves UK+CA as the raw encode string and restores on remount", async () => {
    const first = render(<SettingsView />);
    await goGeneral(first);
    toggle(first.getByTestId("settings-mkt-region-UK"));
    toggle(first.getByTestId("settings-mkt-region-CA"));
    await click(first.getByTestId("settings-mkt-save"));
    expect(localStorage.getItem(MARKETING_CALENDAR_STORAGE_KEY)).toBe("default=US|manual=UK,CA");
    cleanup();

    const second = render(<SettingsView />);
    await goGeneral(second);
    expect((second.getByTestId("settings-mkt-region-UK") as HTMLInputElement).checked).toBe(true);
    expect((second.getByTestId("settings-mkt-region-CA") as HTMLInputElement).checked).toBe(true);
    expect((second.getByTestId("settings-mkt-region-US") as HTMLInputElement).checked).toBe(false);
  });

  it("falls back to the default when the stored value is malformed", async () => {
    localStorage.setItem(MARKETING_CALENDAR_STORAGE_KEY, "garbage");
    const view = render(<SettingsView />);
    await goGeneral(view);
    expect((view.getByTestId("settings-mkt-region-US") as HTMLInputElement).checked).toBe(false);
    expect((view.getByTestId("settings-mkt-region-UK") as HTMLInputElement).checked).toBe(false);
  });
});
