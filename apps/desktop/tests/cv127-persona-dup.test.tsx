import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSampleWorkbenchData } from "./sample-fixture";
import { cleanup, click, render } from "./render-utils";
import { AppWithAuth } from "../src/components/AppWithAuth";
import { STORAGE_KEY } from "../src/components/AuthGate";
beforeEach(() => localStorage.clear());
afterEach(() => { cleanup(); document.body.className = ""; });
async function renderShell() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify({ auth: { signedIn: true, user: { name: "Maya Lin", email: "maya@crevv.studio", initial: "M" } } }));
  return render(<AppWithAuth initialWorkbenchData={createSampleWorkbenchData()} />);
}
describe("CV-127 duplicate Persona row", () => {
  it("top Persona pill absent, workspace row opens Persona & Projects", async () => {
    const { getByTestId } = await renderShell();
    expect(document.querySelector('[data-testid="sidebarPersonaBadge"]')).toBeNull();
    const row = getByTestId("sidebarSpaceBtn");
    expect(row.textContent).toContain("member");
    await click(row);
    expect(getByTestId("dialog-workspaceDialog")).toBeTruthy();
    expect(document.body.textContent).toContain("Persona & Projects");
  });
  it("seeded random-click UX order never resurrects pill, Home stays reachable", async () => {
    const { getByTestId } = await renderShell();
    const ids = ["nav-home","nav-persona","nav-studio","nav-canvas","nav-calendar","nav-campaigns"];
    let seed = 127; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let i = 0; i < 25; i++) {
      const el = document.querySelector(`[data-testid="${ids[Math.floor(rnd()*ids.length)]}"]`) as HTMLElement | null;
      if (el) await click(el);
      expect(document.querySelector('[data-testid="sidebarPersonaBadge"]')).toBeNull();
      expect(getByTestId("sidebarSpaceBtn")).toBeTruthy();
    }
    await click(getByTestId("nav-home"));
    expect(document.querySelector('[data-testid="sidebarPersonaBadge"]')).toBeNull();
  });
});
