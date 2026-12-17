// Batch 2a: home / project / canvas / studio — render, navigation and all
// three fallback states per page. Offline mocks only, no bridge, no network.
import { afterEach, describe, expect, it } from "vitest";
import { act, type ComponentType } from "react";
import { cleanup, click, render } from "./render-utils";
import { App } from "../src/App";
// CV-48: the sidebar reads the workbench store, so <App/> renders need the provider.
import { WorkbenchProvider } from "../src/components/state/WorkbenchProvider";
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

describe("batch 2a — home", () => {
  it("renders the four-step workbench with page-home hook", () => {
    const { getByTestId } = render(<HomeView />);
    expect(getByTestId("page-home")).toBeTruthy();
    expect(getByTestId("home-hero")).toBeTruthy();
    expect(getByTestId("home-path")).toBeTruthy();
    expect(getByTestId("chat-stream")).toBeTruthy();
    expect(getByTestId("composer-card")).toBeTruthy();
  });

  it("is reachable by clicking nav-home", async () => {
    const { getByTestId } = render(<WorkbenchProvider><App /></WorkbenchProvider>);
    await click(getByTestId("nav-home"));
    expect(getByTestId("page-home")).toBeTruthy();
  });

  it("covers empty, skeleton and error states", async () => {
    await expectThreeStates(HomeView, "home-skeleton", "还没有对话", "会话加载失败");
  });
});

describe("batch 2a — project", () => {
  it("renders the project grid with its key hooks", () => {
    const { getByTestId } = render(<ProjectView />);
    expect(getByTestId("page-project")).toBeTruthy();
    expect(getByTestId("project-space-grid")).toBeTruthy();
    expect(getByTestId("project-bundle-grid")).toBeTruthy();
    expect(getByTestId("project-copilot-panel")).toBeTruthy();
  });

  it("is reachable by clicking nav-project", async () => {
    const { getByTestId } = render(<WorkbenchProvider><App /></WorkbenchProvider>);
    await click(getByTestId("nav-project"));
    expect(getByTestId("page-project")).toBeTruthy();
  });

  it("covers empty, skeleton and error states", async () => {
    await expectThreeStates(ProjectView, "project-skeleton", "这个项目还没有简报", "项目工作台加载失败");
  });
});

describe("batch 2a — canvas", () => {
  it("renders the canvas stage, HUD, rail and minimap", () => {
    const { getByTestId } = render(<CanvasView />);
    expect(getByTestId("page-canvas")).toBeTruthy();
    expect(getByTestId("canvas-stage")).toBeTruthy();
    expect(getByTestId("canvas-hud")).toBeTruthy();
    expect(getByTestId("canvas-tool-rail")).toBeTruthy();
    expect(getByTestId("canvas-minimap")).toBeTruthy();
  });

  it("is reachable by clicking nav-canvas", async () => {
    const { getByTestId } = render(<WorkbenchProvider><App /></WorkbenchProvider>);
    await click(getByTestId("nav-canvas"));
    expect(getByTestId("page-canvas")).toBeTruthy();
  });

  it("covers empty, skeleton and error states", async () => {
    await expectThreeStates(CanvasView, "canvas-skeleton", "在画布任意位置双击即可创建节点", "画布加载失败");
  });
});

describe("batch 2a — studio", () => {
  it("renders mode pills, habit bar and studio grid", () => {
    const { getByTestId } = render(<StudioView />);
    expect(getByTestId("page-studio")).toBeTruthy();
    expect(getByTestId("studio-mode-pills")).toBeTruthy();
    expect(getByTestId("studio-habit-bar")).toBeTruthy();
    expect(getByTestId("studio-grid")).toBeTruthy();
    expect(getByTestId("studio-seg-tabs")).toBeTruthy();
  });

  it("is reachable by clicking nav-studio", async () => {
    const { getByTestId } = render(<WorkbenchProvider><App /></WorkbenchProvider>);
    await click(getByTestId("nav-studio"));
    expect(getByTestId("page-studio")).toBeTruthy();
  });

  it("covers empty, skeleton and error states", async () => {
    await expectThreeStates(StudioView, "studio-skeleton", "这里还没有创作层", "工作台草稿加载失败");
  });
});
