// Batch 2c: workflows / community / plugins / settings — render, navigation
// and all three fallback states per page. Offline mocks only.
import { afterEach, describe, expect, it } from "vitest";
import { act, type ComponentType } from "react";
import { cleanup, click, render } from "./render-utils";
import { App } from "../src/App";
import { WorkflowsView } from "../src/components/views/workflows";
import { CommunityView } from "../src/components/views/community";
import { PluginsView } from "../src/components/views/plugins";
import { SettingsView } from "../src/components/views/settings";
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

describe("batch 2c — workflows", () => {
  it("renders signals, stepper and workflow steps", () => {
    const { getByTestId } = render(<WorkflowsView />);
    expect(getByTestId("page-workflows")).toBeTruthy();
    expect(getByTestId("workflow-chips")).toBeTruthy();
    expect(getByTestId("workflow-cards-2col")).toBeTruthy();
    expect(getByTestId("wf-stepper")).toBeTruthy();
    expect(getByTestId("wf-steps")).toBeTruthy();
  });

  it("is reachable by clicking nav-workflows", async () => {
    const { getByTestId } = render(<App />);
    await click(getByTestId("nav-workflows"));
    expect(getByTestId("page-workflows")).toBeTruthy();
  });

  it("covers empty, skeleton and error states", async () => {
    await expectThreeStates(WorkflowsView, "workflows-skeleton", "还没有闭环工作流", "工作流数据加载失败");
  });
});

describe("batch 2c — community", () => {
  it("renders filters and six community cards", () => {
    const { getByTestId } = render(<CommunityView />);
    expect(getByTestId("page-community")).toBeTruthy();
    expect(getByTestId("community-filters")).toBeTruthy();
    expect(getByTestId("comCardsGrid")).toBeTruthy();
    expect(getByTestId("com-thumb-0")).toBeTruthy();
    expect(getByTestId("com-card-5")).toBeTruthy();
  });

  it("is reachable by clicking nav-community", async () => {
    const { getByTestId } = render(<App />);
    await click(getByTestId("nav-community"));
    expect(getByTestId("page-community")).toBeTruthy();
  });

  it("covers empty, skeleton and error states", async () => {
    await expectThreeStates(CommunityView, "community-skeleton", "当前筛选下没有匹配的社区工作流", "社区列表加载失败");
  });
});

describe("batch 2c — plugins", () => {
  it("renders category tabs and four plugin cards", () => {
    const { getByTestId } = render(<PluginsView />);
    expect(getByTestId("page-plugins")).toBeTruthy();
    expect(getByTestId("plugins-filters")).toBeTruthy();
    expect(getByTestId("pluginsGridBox")).toBeTruthy();
    expect(getByTestId("plugin-card-3")).toBeTruthy();
  });

  it("is reachable by clicking nav-plugins", async () => {
    const { getByTestId } = render(<App />);
    await click(getByTestId("nav-plugins"));
    expect(getByTestId("page-plugins")).toBeTruthy();
  });

  it("covers empty, skeleton and error states", async () => {
    await expectThreeStates(PluginsView, "plugins-skeleton", "没有匹配的插件", "插件列表加载失败");
  });
});

describe("batch 2c — settings", () => {
  it("renders the fixed left nav and right form skeleton", () => {
    const { getByTestId } = render(<SettingsView />);
    expect(getByTestId("page-settings")).toBeTruthy();
    expect(getByTestId("settings-shell")).toBeTruthy();
    expect(getByTestId("settings-nav-pane")).toBeTruthy();
    expect(getByTestId("settings-nav-models")).toBeTruthy();
    expect(getByTestId("settings-content-card")).toBeTruthy();
    expect(getByTestId("settings-form")).toBeTruthy();
  });

  it("is reachable by clicking nav-settings", async () => {
    const { getByTestId } = render(<App />);
    await click(getByTestId("nav-settings"));
    expect(getByTestId("page-settings")).toBeTruthy();
  });

  it("covers empty, skeleton and error states", async () => {
    await expectThreeStates(SettingsView, "settings-skeleton", "这里还没有记录", "设置读取失败");
  });
});
