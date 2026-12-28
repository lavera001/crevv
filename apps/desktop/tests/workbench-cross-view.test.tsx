// workbench-cross-view.test.tsx — CV-47 跨视图一致性（SPEC-DESKTOP-STATE-001 §8）
//
// 证明：分发 project/switch、persona/setActive 后，通过 hook 读取同一 store 的
// 多个"视图"得到同一结果；外壳的换页（Sidebar onNavigate → PAGE_RENDERERS）与
// 弹窗打开入口（useOpenDialog / ⌘K）在 Provider 挂载后仍可用（不回归）。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSampleWorkbenchData, SampleWorkbenchProvider } from "./sample-fixture";
import { act } from "react";
import { cleanup, click, flushEffects, render } from "./render-utils";
import { AppWithAuth } from "../src/components/AppWithAuth";
import { useWorkbenchData, useWorkbenchDispatch, useWorkbenchUi } from "../src/components/state/WorkbenchProvider";
import { STORAGE_KEY } from "../src/components/AuthGate";

function signIn() {
  localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify({ auth: { signedIn: true, user: { name: "Maya Lin", email: "maya@example.invalid", initial: "M" } } }),
  );
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
});

/// 两个独立的"视图"组件读同一 store：跨视图一致性的探针。
function ProjectProbe({ testid }: { testid: string }) {
  const data = useWorkbenchData();
  const project = data.projects.find((p: { id: string }) => p.id === data.activeProjectId);
  return (
    <span data-testid={testid}>
      {project?.name ?? "none"}|{data.activeNav}
    </span>
  );
}

function PersonaProbe({ testid }: { testid: string }) {
  const data = useWorkbenchData();
  const persona = data.personas.find((p: { id: string }) => p.id === data.activePersonaId);
  return <span data-testid={testid}>{persona?.name ?? "none"}</span>;
}

function Switcher({ projectId, personaId }: { projectId?: string; personaId?: string }) {
  const dispatch = useWorkbenchDispatch();
  return (
    <button
      type="button"
      data-testid="switch-btn"
      onClick={() => {
        if (projectId) dispatch({ type: "project/switch", projectId });
        if (personaId) dispatch({ type: "persona/setActive", personaId });
      }}
    >
      switch
    </button>
  );
}

describe("跨视图一致性", () => {
  it("project/switch 后两个视图看到同一当前项目", async () => {
    const { getByTestId } = render(
      <SampleWorkbenchProvider>
        <ProjectProbe testid="probe-a" />
        <ProjectProbe testid="probe-b" />
        <Switcher projectId="prj-2" />
      </SampleWorkbenchProvider>,
    );
    expect(getByTestId("probe-a").textContent).toBe("Morning Pour & 35mm|home");
    expect(getByTestId("probe-b").textContent).toBe("Morning Pour & 35mm|home");
    await click(getByTestId("switch-btn"));
    expect(getByTestId("probe-a").textContent).toBe("Harbor Noir Ch.4|home");
    expect(getByTestId("probe-b").textContent).toBe("Harbor Noir Ch.4|home");
  });

  it("persona/setActive 后两个视图看到同一当前人设", async () => {
    const { getByTestId } = render(
      <SampleWorkbenchProvider>
        <PersonaProbe testid="persona-a" />
        <PersonaProbe testid="persona-b" />
        <Switcher personaId="per-noir" />
      </SampleWorkbenchProvider>,
    );
    expect(getByTestId("persona-a").textContent).toBe("Maya Creates");
    await click(getByTestId("switch-btn"));
    expect(getByTestId("persona-a").textContent).toBe("Harbor Fiction Desk");
    expect(getByTestId("persona-b").textContent).toBe("Harbor Fiction Desk");
  });
});

describe("外壳不回归（Provider 挂载后）", () => {
  it("登录后外壳渲染：侧栏 + Home 页 + 换页入口可用", async () => {
    signIn();
    const { getByTestId } = render(<AppWithAuth initialWorkbenchData={createSampleWorkbenchData()} />);
    await flushEffects();
    expect(getByTestId("auth-shell")).toBeTruthy();
    expect(getByTestId("sidebar")).toBeTruthy();
    // Home 页默认渲染。
    expect(getByTestId("composer-card")).toBeTruthy();
    // 侧栏换页入口仍可点击换页（nav-contract：nav-studio 触发跳页）。
    await click(getByTestId("nav-studio"));
    expect(getByTestId("page-studio")).toBeTruthy();
  });

  it("⌘K 打开命令面板的入口仍可用", async () => {
    signIn();
    const { getByTestId } = render(<AppWithAuth initialWorkbenchData={createSampleWorkbenchData()} />);
    await flushEffects();
    await click(getByTestId("openCmdkBtn"));
    expect(getByTestId("dialog-cmdkDialog")).toBeTruthy();
  });

  it("store 的 ui/openDialog 与 DialogHost 现有入口并存（状态层可用）", async () => {
    function UiProbe() {
      const ui = useWorkbenchUi();
      return <span data-testid="ui-probe">{ui.openDialog ?? "none"}</span>;
    }
    function Opener() {
      const dispatch = useWorkbenchDispatch();
      return (
        <button type="button" data-testid="open-picker" onClick={() => dispatch({ type: "ui/openDialog", id: "pickerDialog" })}>
          open
        </button>
      );
    }
    const { getByTestId } = render(
      <SampleWorkbenchProvider>
        <UiProbe />
        <Opener />
      </SampleWorkbenchProvider>,
    );
    expect(getByTestId("ui-probe").textContent).toBe("none");
    await act(async () => {
      getByTestId("open-picker").click();
    });
    expect(getByTestId("ui-probe").textContent).toBe("pickerDialog");
  });
});
