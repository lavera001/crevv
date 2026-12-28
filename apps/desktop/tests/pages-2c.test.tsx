// Batch 2c: workflows / community / plugins / settings — render, navigation
// and all three fallback states per page. Offline mocks only.
import { afterEach, describe, expect, it } from "vitest";
import { act, type ComponentType } from "react";
import { cleanup, click, render } from "./render-utils";
import { App } from "../src/App";
// CV-48: the sidebar reads the workbench store, so <App/> renders need the provider.
import { SampleWorkbenchProvider } from "./sample-fixture";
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

describe("batch 2c — workflows", () => {
  it("renders signals, stepper and workflow steps", () => {
    const { getByTestId } = render(<SampleWorkbenchProvider hydrated><WorkflowsView /></SampleWorkbenchProvider>);
    expect(getByTestId("page-workflows")).toBeTruthy();
    expect(getByTestId("workflow-chips")).toBeTruthy();
    expect(getByTestId("workflow-cards-2col")).toBeTruthy();
    expect(getByTestId("wf-stepper")).toBeTruthy();
    expect(getByTestId("wf-steps")).toBeTruthy();
  });

  // m1-ui-visual-b3：populated 照搬原型后的关键默认态文案。
  it("matches the prototype default-state copy (b3)", () => {
    const { getByTestId } = render(<SampleWorkbenchProvider hydrated><WorkflowsView /></SampleWorkbenchProvider>);
    expect(getByTestId("page-subtitle").textContent).toBe("01 Collect → 02 Analyze → 03 Draft (optional) → 04 Distribute (approval) → 05 Evolve");
    expect(getByTestId("workflow-chips").textContent).toContain("New Closed-Loop Workflow");
    expect(getByTestId("workflow-cards-2col").textContent).toContain("94/100");
    expect(getByTestId("workflow-cards-2col").textContent).toContain("Applied to Memory");
    expect(getByTestId("workflow-head").textContent).not.toContain("Last run");
    expect(getByTestId("page-workflows").textContent).toContain("Last run · Never");
    // locked rules badge / Step readout in workflow card.
    expect(getByTestId("page-workflows").textContent).toContain("3 locked rules");
    expect(getByTestId("page-workflows").textContent).toContain("7 steps");
    expect(getByTestId("page-workflows").textContent).toContain("Not yet approved");
    expect(getByTestId("wf-stepper").textContent).toContain("You approve first");
    expect(getByTestId("wf-steps").children.length).toBe(7);
    expect(getByTestId("wfStepProvider-st-1").textContent).toBe("Local step");
    expect(getByTestId("wfStepProvider-st-4").textContent).toBe("Local step");
  });

  it("is reachable by clicking nav-workflows", async () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><App /></SampleWorkbenchProvider>);
    await click(getByTestId("nav-workflows"));
    expect(getByTestId("page-workflows")).toBeTruthy();
  });

  it("covers empty, skeleton and error states", async () => {
    await expectThreeStates(WorkflowsView, "workflows-skeleton", "No workflows yet", "Failed to load workflow");
  });
});

describe("batch 2c — community", () => {
  it("renders filters and five community cards sorted by remixes", () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><CommunityView /></SampleWorkbenchProvider>);
    expect(getByTestId("page-community")).toBeTruthy();
    expect(getByTestId("community-filters")).toBeTruthy();
    expect(getByTestId("comCardsGrid")).toBeTruthy();
    expect(getByTestId("com-thumb-0")).toBeTruthy();
    // batch4: prototype mocks exactly 5 templates (remixes descending).
    expect(getByTestId("com-card-4")).toBeTruthy();
    expect(() => getByTestId("com-card-5")).toThrow();
    expect(getByTestId("com-card-0").textContent).toContain("418 remixes");
    expect(getByTestId("com-card-4").textContent).toContain("174 remixes");
  });

  it("is reachable by clicking nav-community", async () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><App /></SampleWorkbenchProvider>);
    await click(getByTestId("nav-community"));
    expect(getByTestId("page-community")).toBeTruthy();
  });

  it("covers empty, skeleton and error states", async () => {
    await expectThreeStates(CommunityView, "community-skeleton", "No community workflows match", "Failed to load community");
  });
});

describe("batch 2c — plugins", () => {
  it("renders category tabs and six plugin cards", () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><PluginsView /></SampleWorkbenchProvider>);
    expect(getByTestId("page-plugins")).toBeTruthy();
    expect(getByTestId("plugins-filters")).toBeTruthy();
    expect(getByTestId("pluginsGridBox")).toBeTruthy();
    // batch4: prototype mocks 6 plugins (plg-xhs/x/flux/tt/an/whisper).
    expect(getByTestId("plugin-card-0")).toBeTruthy();
    expect(getByTestId("plugin-card-5")).toBeTruthy();
    expect(() => getByTestId("plugin-card-6")).toThrow();
  });

  it("is reachable by clicking nav-plugins", async () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><App /></SampleWorkbenchProvider>);
    await click(getByTestId("nav-plugins"));
    expect(getByTestId("page-plugins")).toBeTruthy();
  });

  it("covers empty, skeleton and error states", async () => {
    await expectThreeStates(PluginsView, "plugins-skeleton", "No matching plugins", "Failed to load plugins");
  });
});

describe("batch 2c — settings", () => {
  it("renders the fixed left nav and the models content card by default", () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><SettingsView /></SampleWorkbenchProvider>);
    expect(getByTestId("page-settings")).toBeTruthy();
    expect(getByTestId("settings-shell")).toBeTruthy();
    expect(getByTestId("settings-nav-pane")).toBeTruthy();
    expect(getByTestId("settings-nav-models")).toBeTruthy();
    expect(getByTestId("settings-content-card")).toBeTruthy();
    // batch4: no monolithic form anymore — sections render real content.
    expect(getByTestId("settings-content-card").textContent).toContain("Installed CLIs");
  });

  it("is reachable by clicking nav-settings", async () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><App /></SampleWorkbenchProvider>);
    await click(getByTestId("nav-settings"));
    expect(getByTestId("page-settings")).toBeTruthy();
  });

  it("covers empty, skeleton and error states", async () => {
    await expectThreeStates(SettingsView, "settings-skeleton", "Nothing here yet", "Failed to load settings");
  });
});

describe("batch 4 — settings section switching", () => {
  it("switches models → mcp → general, migrating the active nav item", async () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><SettingsView /></SampleWorkbenchProvider>);
    const navItem = (id: string) => getByTestId(`settings-nav-${id}`) as HTMLButtonElement;
    // default section: models, active on the nav item.
    expect(navItem("models").className).toContain("active");
    expect(navItem("mcp").className).not.toContain("active");
    expect(getByTestId("settings-content-card").textContent).toContain("Installed CLIs");

    // models → mcp: active migrates, right pane swaps to MCP servers.
    await click(navItem("mcp"));
    expect(navItem("mcp").className).toContain("active");
    expect(navItem("models").className).not.toContain("active");
    const content = getByTestId("settings-content-card").textContent;
    expect(content).toContain("Crevv MCP Servers");
    expect(content).toContain("Creator Trend & Signal MCP");
    expect(content).not.toContain("Installed CLIs");

    // mcp → general: active migrates again, pane shows general defaults.
    await click(navItem("general"));
    expect(navItem("general").className).toContain("active");
    expect(navItem("mcp").className).not.toContain("active");
    expect(getByTestId("settings-content-card").textContent).toContain("Manual approval");
  });
});
