// Batch 2a: home / project / canvas / studio — render, navigation and all
// three fallback states per page. Offline mocks only, no bridge, no network.
import { afterEach, describe, expect, it } from "vitest";
import { act, type ComponentType } from "react";
import { cleanup, click, render } from "./render-utils";
import { App } from "../src/App";
// CV-48: the sidebar reads the workbench store, so <App/> renders need the provider.
import { SampleWorkbenchProvider } from "./sample-fixture";
import { HomeView } from "../src/components/views/home";
import { ProjectView } from "../src/components/views/project";
import { CanvasView } from "../src/components/views/canvas";
import { StudioView } from "../src/components/views/studio";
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

describe("batch 2a — home", () => {
  it("renders the four-step workbench with page-home hook", () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><HomeView /></SampleWorkbenchProvider>);
    expect(getByTestId("page-home")).toBeTruthy();
    expect(getByTestId("home-hero")).toBeTruthy();
    expect(getByTestId("home-path")).toBeTruthy();
    expect(getByTestId("chat-stream")).toBeTruthy();
    expect(getByTestId("composer-card")).toBeTruthy();
  });

  it("is reachable by clicking nav-home", async () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><App /></SampleWorkbenchProvider>);
    await click(getByTestId("nav-home"));
    expect(getByTestId("page-home")).toBeTruthy();
  });

  it("covers empty, skeleton and error states", async () => {
    await expectThreeStates(HomeView, "home-skeleton", "No conversations yet", "Failed to load conversations");
  });
});

describe("batch 2a — project", () => {
  it("renders the project grid with its key hooks", () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><ProjectView /></SampleWorkbenchProvider>);
    expect(getByTestId("page-project")).toBeTruthy();
    expect(getByTestId("project-space-grid")).toBeTruthy();
    expect(getByTestId("project-bundle-grid")).toBeTruthy();
    expect(getByTestId("project-copilot-panel")).toBeTruthy();
  });

  it("is reachable by clicking nav-project", async () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><App /></SampleWorkbenchProvider>);
    await click(getByTestId("nav-project"));
    expect(getByTestId("page-project")).toBeTruthy();
  });

  it("covers empty, skeleton and error states", async () => {
    await expectThreeStates(ProjectView, "project-skeleton", "does not have a brief yet", "Failed to load project workbench");
  });
});

describe("batch 2a — canvas", () => {
  it("renders the canvas stage, HUD, rail and minimap", () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><CanvasView /></SampleWorkbenchProvider>);
    expect(getByTestId("page-canvas")).toBeTruthy();
    expect(getByTestId("canvas-stage")).toBeTruthy();
    expect(getByTestId("canvas-hud")).toBeTruthy();
    expect(getByTestId("canvas-tool-rail")).toBeTruthy();
    expect(getByTestId("canvas-minimap")).toBeTruthy();
  });

  it("is reachable by clicking nav-canvas", async () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><App /></SampleWorkbenchProvider>);
    await click(getByTestId("nav-canvas"));
    expect(getByTestId("page-canvas")).toBeTruthy();
  });

  it("covers empty, skeleton and error states", async () => {
    await expectThreeStates(CanvasView, "canvas-skeleton", "Double-click anywhere on the canvas", "Failed to load canvas");
  });
});

describe("batch 2a — studio", () => {
  it("renders mode pills, habit bar and studio grid", () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><StudioView /></SampleWorkbenchProvider>);
    expect(getByTestId("page-studio")).toBeTruthy();
    expect(getByTestId("studio-mode-pills")).toBeTruthy();
    expect(getByTestId("studio-habit-bar")).toBeTruthy();
    expect(getByTestId("studio-grid")).toBeTruthy();
    expect(getByTestId("studio-seg-tabs")).toBeTruthy();
  });

  it("is reachable by clicking nav-studio", async () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><App /></SampleWorkbenchProvider>);
    await click(getByTestId("nav-studio"));
    expect(getByTestId("page-studio")).toBeTruthy();
  });

  it("covers empty, skeleton and error states", async () => {
    await expectThreeStates(StudioView, "studio-skeleton", "No content layers yet", "Failed to load studio drafts");
  });
});
