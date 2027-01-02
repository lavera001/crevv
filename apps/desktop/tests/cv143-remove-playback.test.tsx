import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, click, flushEffects, render } from "./render-utils";
import { SampleWorkbenchProvider } from "./sample-fixture";
import { DialogHost } from "../src/components/dialogs/DialogHost";
import { WorkflowsView } from "../src/components/views/workflows";
import { ProjectView } from "../src/components/views/project";
import { resetLocalSaveForTests } from "../src/components/state/localSave";
import { setInvoke } from "../src/bridge";

beforeEach(() => {
  localStorage.clear();
  resetLocalSaveForTests();
  setInvoke(async () => ({ ok: true, result: { main: null, backup: null } }));
});
afterEach(() => cleanup());

async function mount() {
  const view = render(
    <SampleWorkbenchProvider hydrated>
      <DialogHost>
        <WorkflowsView />
        <ProjectView />
      </DialogHost>
    </SampleWorkbenchProvider>,
  );
  await flushEffects();
  return view;
}

describe("CV-143 remove Run playback, keep right panel hide", () => {
  it("Workflow has no Run playback panel or GIF/MP4 export controls", async () => {
    await mount();
    const text = document.body.textContent ?? "";
    expect(text).not.toContain("Run playback");
    expect(text).not.toContain("Export GIF");
    expect(text).not.toContain("Export MP4");
    expect(document.querySelector('[data-testid="workflow-playback"]')).toBeNull();
    expect(document.querySelector('[data-testid="playback-play"]')).toBeNull();
    expect(document.querySelector('[data-testid="playback-export-gif"]')).toBeNull();
    expect(document.querySelector('[data-testid="playback-export-mp4"]')).toBeNull();
  });

  it("right panel Hide -> Show -> Hide really toggles DOM", async () => {
    const view = await mount();
    expect(view.getByTestId("project-copilot-stream")).toBeTruthy();
    await click(view.getByTestId("right-panel-hide"));
    expect(view.getByTestId("right-panel-show")).toBeTruthy();
    expect(document.querySelector('[data-testid="project-copilot-stream"]')).toBeNull();
    await click(view.getByTestId("right-panel-show"));
    expect(view.getByTestId("project-copilot-stream")).toBeTruthy();
    await click(view.getByTestId("right-panel-hide"));
    expect(view.getByTestId("right-panel-show")).toBeTruthy();
  });

  it("UI random-click seeded 60x on whitelisted controls, no crash, no playback", async () => {
    await mount();
    let seed = 143;
    const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed; };
    for (let i = 0; i < 60; i++) {
      const hide = document.querySelector('[data-testid="right-panel-hide"]') as HTMLElement | null;
      const show = document.querySelector('[data-testid="right-panel-show"]') as HTMLElement | null;
      const chips = Array.from(document.querySelectorAll('[data-testid^="wfChip-"]')) as HTMLElement[];
      const pool = [hide, show, ...chips].filter(Boolean) as HTMLElement[];
      expect(pool.length).toBeGreaterThan(0);
      await click(pool[rnd() % pool.length]);
      expect(document.querySelector('[data-testid="workflow-playback"]')).toBeNull();
    }
    expect((document.body.textContent ?? "").length).toBeGreaterThan(0);
  });
});
