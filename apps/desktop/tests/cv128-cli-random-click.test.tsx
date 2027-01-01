import { describe, expect, it, afterEach } from "vitest";
import { SampleWorkbenchProvider } from "./sample-fixture";
import { cleanup, click, render } from "./render-utils";
import { SettingsView } from "../src/components/views/settings";

afterEach(() => cleanup());

// CV-128 seeded random-click / UX-order: user pokes CLI settings in random
// order with zero CLIs installed; guidance must stay honest, no crash,
// no "undefined" text leaking into the UI.
describe("CV-128 CLI settings random-click", () => {
  it("50 seeded clicks keep zero-CLI guidance honest", async () => {
    const ui = render(
      <SampleWorkbenchProvider>
        <SettingsView />
      </SampleWorkbenchProvider>,
    );
    const targets = ["setCliRescan", "setProviderTabApi", "setCliSearch"];
    let seed = 128;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let i = 0; i < 50; i++) {
      const id = targets[Math.floor(rand() * targets.length)];
      const el = document.querySelector("[data-testid=" + id + "]");
      if (el) await click(el as HTMLElement);
      expect(document.body.textContent ?? "").not.toContain("undefined");
    }
    const guidance = document.querySelector("[data-testid=setZeroCliGuidance]");
    if (guidance) expect(guidance.textContent).toMatch(/API key|install OpenCode/i);
  });
});
