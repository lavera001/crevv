// cv53-p1a-shell-chrome.test.tsx — CV-53 P1 A 组 5 条硬缺失验收
//
// S08 窄屏菜单/遮罩、S12 顶栏 Undo、S13 顶栏 Redo、K02 ⌘Z/⌘⇧Z、K03 `[`。
// 全部在 WorkbenchProvider 挂载下走真实 store / reducer / 全局键盘监听，
// 不用 mock 代替行为；每条都能被针对该条实现的单点 mutation 打成真红。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SampleWorkbenchProvider } from "./sample-fixture";
import { act } from "react";
import { cleanup, click, flushEffects, render } from "./render-utils";
import { Sidebar } from "../src/components/Sidebar";
import { PageFrame } from "../src/components/views/shared";
import { STORAGE_KEY } from "../src/components/AuthGate";
import shellCssSource from "../src/components/shell.css.ts?raw";
import {
  useWorkbenchData,
  useWorkbenchDispatch,
  useWorkbenchHotkeys,
  useWorkbenchStore,
  useWorkbenchUi,
} from "../src/components/state/WorkbenchProvider";

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify({
      auth: { signedIn: true, user: { name: "Maya Lin", email: "maya@example.invalid", initial: "M" } },
    }),
  );
});

afterEach(() => {
  cleanup();
});

/** 在真实 document 上派发 keydown，冒泡到 useWorkbenchHotkeys 的监听。 */
async function pressKey(init: KeyboardEventInit, target: HTMLElement = document.body): Promise<KeyboardEvent> {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  await act(async () => {
    target.dispatchEvent(event);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
  return event;
}

/** 真实外壳：Sidebar + PageFrame(12 页共用) + 热键 + 探针。 */
function Harness() {
  useWorkbenchHotkeys();
  const dispatch = useWorkbenchDispatch();
  const store = useWorkbenchStore();
  const data = useWorkbenchData();
  const ui = useWorkbenchUi();
  return (
    <>
      <Sidebar active="home" onNavigate={() => {}} />
      <PageFrame id="home" title="Home">
        <div data-testid="page-body">body</div>
      </PageFrame>
      <button
        type="button"
        data-testid="push-history"
        onClick={() => dispatch({ type: "workflow/update", workflowId: "wf-1", patch: { name: "Changed by test" } })}
      >
        push
      </button>
      <input data-testid="typing-field" />
      <span data-testid="past-len">{store.past.length}</span>
      <span data-testid="future-len">{store.future.length}</span>
      <span data-testid="collapsed">{String(data.sidebarCollapsed)}</span>
      <span data-testid="mobile-open">{String(ui.mobileNavOpen)}</span>
      <span data-testid="toast">{ui.toast?.text ?? "none"}</span>
      <span data-testid="wf-name">{data.workflows[0]?.name ?? "none"}</span>
    </>
  );
}

function mount() {
  return render(
    <SampleWorkbenchProvider>
      <Harness />
    </SampleWorkbenchProvider>,
  );
}

type Rendered = ReturnType<typeof mount>;

async function setup(): Promise<Rendered> {
  const r = mount();
  await flushEffects();
  return r;
}

const text = (r: Rendered, id: string): string => r.getByTestId(id).textContent ?? "";

describe("S08 窄屏菜单 / 遮罩", () => {
  it("CSS 静态：920px 断点含抽屉与遮罩规则（含 fixed / transform / z-index）", () => {
    expect(shellCssSource).toContain("@media (max-width: 920px)");
    expect(shellCssSource).toContain(".mobile-bar { display: flex; }");
    expect(shellCssSource).toContain("transform: translateX(-105%)");
    expect(shellCssSource).toContain(".sidebar.open { transform: translateX(0); }");
    expect(shellCssSource).toContain(".sidebar-backdrop { position: fixed; inset: 0; background: var(--sidebar-backdrop); z-index: 38; }");
    expect(shellCssSource).toContain(".sidebar-backdrop[hidden] { display: none; }");
  });

  it("菜单按钮打开抽屉与遮罩，点遮罩关闭", async () => {
    const r = await setup();
    const menuBtn = r.getByTestId("mobileMenuBtn");
    const backdrop = r.getByTestId("sidebarBackdrop");
    const sidebar = r.getByTestId("sidebar");
    expect(text(r, "mobile-open")).toBe("false");
    expect(backdrop.hasAttribute("hidden")).toBe(true);
    expect(sidebar.classList.contains("open")).toBe(false);

    await click(menuBtn);
    expect(text(r, "mobile-open")).toBe("true");
    expect(backdrop.hasAttribute("hidden")).toBe(false);
    expect(sidebar.classList.contains("open")).toBe(true);

    await click(backdrop);
    expect(text(r, "mobile-open")).toBe("false");
    expect(backdrop.hasAttribute("hidden")).toBe(true);
    expect(sidebar.classList.contains("open")).toBe(false);
  });
});

describe("S12 顶栏 Undo", () => {
  it("历史栈非空才渲染 Undo；点击回退快照并 toast", async () => {
    const r = await setup();
    expect(() => r.getByTestId("topbarUndoBtn")).toThrow();

    await click(r.getByTestId("push-history"));
    expect(text(r, "past-len")).toBe("1");
    const undo = r.getByTestId("topbarUndoBtn") as HTMLButtonElement;
    expect(undo.disabled).toBe(false);
    expect(text(r, "wf-name")).toBe("Changed by test");

    await click(undo);
    expect(text(r, "past-len")).toBe("0");
    expect(text(r, "future-len")).toBe("1");
    expect(text(r, "toast")).toMatch(/^Undid: /);
  });
});

describe("S13 顶栏 Redo", () => {
  it("Undo 后出现 Redo；点击重做快照并 toast", async () => {
    const r = await setup();
    await click(r.getByTestId("push-history"));
    await click(r.getByTestId("topbarUndoBtn"));
    expect(text(r, "future-len")).toBe("1");

    const redo = r.getByTestId("topbarRedoBtn") as HTMLButtonElement;
    expect(redo.disabled).toBe(false);
    await click(redo);
    expect(text(r, "past-len")).toBe("1");
    expect(text(r, "future-len")).toBe("0");
    expect(text(r, "wf-name")).toBe("Changed by test");
    expect(text(r, "toast")).toMatch(/^Redid: /);
  });
});

describe("K02 ⌘Z / ⌘⇧Z", () => {
  it("真实入栈后 ⌘Z 撤销、⌘⇧Z 重做，并顺带补 toast", async () => {
    const r = await setup();
    const original = text(r, "wf-name");
    await click(r.getByTestId("push-history"));
    expect(text(r, "past-len")).toBe("1");

    const undoEvent = await pressKey({ key: "z", metaKey: true });
    expect(undoEvent.defaultPrevented).toBe(true);
    expect(text(r, "past-len")).toBe("0");
    expect(text(r, "future-len")).toBe("1");
    expect(text(r, "wf-name")).toBe(original);
    expect(text(r, "toast")).toMatch(/^Undid: /);

    const redoEvent = await pressKey({ key: "z", metaKey: true, shiftKey: true });
    expect(redoEvent.defaultPrevented).toBe(true);
    expect(text(r, "past-len")).toBe("1");
    expect(text(r, "future-len")).toBe("0");
    expect(text(r, "wf-name")).toBe("Changed by test");
    expect(text(r, "toast")).toMatch(/^Redid: /);
  });

  it("输入框聚焦时 ⌘Z 不拦截（typing guard）", async () => {
    const r = await setup();
    await click(r.getByTestId("push-history"));
    const input = r.getByTestId("typing-field");
    const ev = await pressKey({ key: "z", metaKey: true }, input);
    expect(ev.defaultPrevented).toBe(false);
    expect(text(r, "past-len")).toBe("1");
  });
});

describe("K03 `[` 侧栏折叠", () => {
  it("非输入态按 `[` 折叠 / 再按展开；输入框与 meta 组合不触发", async () => {
    const r = await setup();
    expect(text(r, "collapsed")).toBe("false");
    expect(r.getByTestId("sidebar").classList.contains("sidebar-collapsed")).toBe(false);

    const ev1 = await pressKey({ key: "[" });
    expect(ev1.defaultPrevented).toBe(true);
    expect(text(r, "collapsed")).toBe("true");
    expect(r.getByTestId("sidebar").classList.contains("sidebar-collapsed")).toBe(true);

    await pressKey({ key: "[" });
    expect(text(r, "collapsed")).toBe("false");

    const input = r.getByTestId("typing-field");
    const ev3 = await pressKey({ key: "[" }, input);
    expect(ev3.defaultPrevented).toBe(false);
    expect(text(r, "collapsed")).toBe("false");

    const ev4 = await pressKey({ key: "[", metaKey: true });
    expect(ev4.defaultPrevented).toBe(false);
    expect(text(r, "collapsed")).toBe("false");
  });
});
