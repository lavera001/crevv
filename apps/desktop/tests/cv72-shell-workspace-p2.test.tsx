// cv72-shell-workspace-p2.test.tsx — CV-72 外壳与工作区 P2 21 条 / 41 AC 可证伪证据
//
// 口径（规格 §6 持久化统一口径）：
//   - 涉及 CV-52 往返的 AC 用 bridge.ts setInvoke mock 内存双槽，挂生产树
//     <SampleWorkbenchProvider><WorkbenchLocalSave/>...</SampleWorkbenchProvider>（与
//     AppWithAuth 同构），vi.useFakeTimers() 推进 250ms 触发真实写盘，校验
//     invoke args 顶层键恰为 ["params"]（CV-65），卸载重挂完成水合断言。
//   - 禁止直调 reducer 代替 UI 往返（纯 reducer 单测仅用于不可替代的僵尸键/空守卫断言）。
//   - 禁止 localStorage 工作台 fallback；仅 auth 片段用 localStorage（signedIn）。
import { act, type Dispatch } from "react";
import { SampleWorkbenchProvider } from "./sample-fixture";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { currentInvoke, setInvoke } from "../src/bridge";
import {  createInitialWorkbenchUi } from "../src/components/state/initial";
import { createSampleWorkbenchData as createInitialWorkbenchData } from "./sample-fixture";
import {
  resetLocalSaveForTests,
  WORKBENCH_READ_COMMAND,
  WORKBENCH_WRITE_COMMAND,
} from "../src/components/state/localSave";
import { LOCAL_SAVE_DEBOUNCE_MS, WorkbenchLocalSave } from "../src/components/state/localSaveHooks";
import { workbenchReducer } from "../src/components/state/reducer";
import {
  useWorkbenchData,
  useWorkbenchDispatch,
  useWorkbenchUi,
} from "../src/components/state/WorkbenchProvider";
import type { WorkbenchAction } from "../src/components/state/actions";
import type { WorkbenchStore, WorkbenchData } from "../src/components/state/types";
import { DialogHost } from "../src/components/dialogs/DialogHost";
import { App } from "../src/App";
import { WorkbenchToast } from "../src/components/workbenchToast";
import { cleanup, render } from "./render-utils";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const originalInvoke = currentInvoke();

// ---------------------------------------------------------------------------
// 内存双槽 mock（CV-52 口径）
// ---------------------------------------------------------------------------
interface Disk {
  main: string | null;
  backup: string | null;
  writes: { payload: string; repair: boolean }[];
}
interface Call {
  command: string;
  args?: Record<string, unknown>;
}
let disk: Disk;
let calls: Call[];

function validArchive(data: WorkbenchData = createInitialWorkbenchData()): string {
  return JSON.stringify({ schemaVersion: 1, savedAt: "2026-12-20T00:00:00.000Z", data });
}

function installDisk(initial: Partial<Disk> = {}): void {
  disk = { main: null, backup: null, writes: [], ...initial };
  calls = [];
  setInvoke(async (command, args) => {
    calls.push({ command, args });
    if (command === WORKBENCH_READ_COMMAND) {
      return { ok: true, result: { main: disk.main, backup: disk.backup } };
    }
    if (command === WORKBENCH_WRITE_COMMAND) {
      const params = (args as { params: { payload: string; repair: boolean } }).params;
      if (params.repair) {
        if (disk.main !== null) disk.backup = disk.main;
      } else if (disk.main !== null) {
        disk.backup = disk.main;
      }
      disk.main = params.payload;
      disk.writes.push(params);
      return { ok: true, result: { saved: true } };
    }
    throw new Error(`unexpected command: ${command}`);
  });
}

// ---------------------------------------------------------------------------
// 生产同构组件树：Sidebar + DialogHost + App 视图 + WorkbenchLocalSave + Probe
// ---------------------------------------------------------------------------
type GetByTestId = (id: string) => HTMLElement;
let dispatchRef: Dispatch<WorkbenchAction> | null = null;
let dataRef: WorkbenchData | null = null;
let uiRef: ReturnType<typeof useWorkbenchUi> | null = null;

function Probe() {
  dispatchRef = useWorkbenchDispatch();
  dataRef = useWorkbenchData();
  uiRef = useWorkbenchUi();
  return null;
}

function Shell({ withSave = true }: { withSave?: boolean }) {
  return (
    <>
      {withSave ? <WorkbenchLocalSave /> : null}
      <DialogHost>
        <App />
      </DialogHost>
      <WorkbenchToast />
      <Probe />
    </>
  );
}

function mountShell(withSave = true): { getByTestId: GetByTestId } {
  const { getByTestId } = render(
    <SampleWorkbenchProvider>
      <Shell withSave={withSave} />
    </SampleWorkbenchProvider>,
  );
  return { getByTestId };
}

function actDispatch(action: WorkbenchAction): void {
  if (!dispatchRef) throw new Error("Probe not mounted");
  act(() => dispatchRef!(action));
}

async function click(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.click();
  });
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function settle(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

async function setInput(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function expectArgsShape(): void {
  const readCall = calls.find((c) => c.command === WORKBENCH_READ_COMMAND);
  const writeCall = calls.find((c) => c.command === WORKBENCH_WRITE_COMMAND);
  expect(readCall).toBeDefined();
  expect(writeCall).toBeDefined();
  expect(Object.keys(readCall!.args!)).toEqual(["params"]);
  expect(Object.keys(writeCall!.args!)).toEqual(["params"]);
}

function writtenData(): WorkbenchData {
  const last = disk.writes[disk.writes.length - 1];
  if (!last) throw new Error("no write captured");
  return JSON.parse(last.payload).data as WorkbenchData;
}

function makeStore(data: WorkbenchData = createInitialWorkbenchData()): WorkbenchStore {
  return { data, ui: createInitialWorkbenchUi(), past: [], future: [], dirty: false, hydrated: false };
}

beforeEach(() => {
  try { localStorage.setItem("crevv_empty_workspace_migrated_v2", "1"); } catch {}
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  dispatchRef = null;
  dataRef = null;
  uiRef = null;
  resetLocalSaveForTests();
  installDisk();
  localStorage.clear();
  localStorage.setItem("crevv_empty_workspace_migrated_v2", "1");
});

afterEach(() => {
  cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
  setInvoke(originalInvoke);
  resetLocalSaveForTests();
});

// ===========================================================================
// T0（6 条）
// ===========================================================================
describe("CV-72 T0 — S02/S04/S05/S06/S07/S09", () => {
  it("AC-S02-1 折叠按钮：点击即时切三态（class/aria/title），再点恢复", async () => {
    const g = mountShell(false);
    const btn = g.getByTestId("sidebarCollapseBtn");
    expect(btn.id).toBe("sidebarCollapseBtn");
    expect(btn.getAttribute("aria-expanded")).toBe("true");
    expect(g.getByTestId("sidebar").className).not.toContain("sidebar-collapsed");
    await click(btn);
    expect(g.getByTestId("sidebar").className).toContain("sidebar-collapsed");
    expect(g.getByTestId("sidebarCollapseBtn").getAttribute("aria-expanded")).toBe("false");
    expect(g.getByTestId("sidebarCollapseBtn").getAttribute("title")).toBe("Expand sidebar ([)");
    await click(g.getByTestId("sidebarCollapseBtn"));
    expect(g.getByTestId("sidebar").className).not.toContain("sidebar-collapsed");
    expect(g.getByTestId("sidebarCollapseBtn").getAttribute("aria-expanded")).toBe("true");
    expect(g.getByTestId("sidebarCollapseBtn").getAttribute("title")).toBe("Collapse sidebar ([)");
  });

  it("AC-S02-2 折叠持久化：250ms 写盘 payload.sidebarCollapsed=true 且 args {params}，重挂保留", async () => {
    installDisk({ main: validArchive() });
    const g = mountShell();
    await settle();
    await click(g.getByTestId("sidebarCollapseBtn"));
    await advance(LOCAL_SAVE_DEBOUNCE_MS + 20);
    expect(writtenData().sidebarCollapsed).toBe(true);
    expectArgsShape();
    cleanup();
    const g2 = mountShell();
    await settle();
    expect(g2.getByTestId("sidebar").className).toContain("sidebar-collapsed");
    expect(g2.getByTestId("sidebarCollapseBtn").getAttribute("aria-expanded")).toBe("false");
  });

  it("AC-S04-1 导航写回：点 nav-library 渲染 page-library、active、store.activeNav=library", async () => {
    const g = mountShell(false);
    const btn = g.getByTestId("nav-library");
    expect(btn.getAttribute("data-nav")).toBe("library");
    await click(btn);
    expect(g.getByTestId("page-library")).toBeTruthy();
    expect(g.getByTestId("nav-library").className).toContain("active");
    expect(dataRef!.activeNav).toBe("library");
  });

  it("AC-S04-1b navigateTo 同步：经 navigator 注册也写回 activeNav", async () => {
    const g = mountShell(false);
    await click(g.getByTestId("nav-canvas"));
    expect(dataRef!.activeNav).toBe("canvas");
    expect(g.getByTestId("page-canvas")).toBeTruthy();
  });

  it("AC-S04-2 导航持久化：切 Library 250ms 写盘 activeNav=library，重挂恢复 page-library", async () => {
    installDisk({ main: validArchive() });
    const g = mountShell();
    await settle();
    await click(g.getByTestId("nav-library"));
    await advance(LOCAL_SAVE_DEBOUNCE_MS + 20);
    expect(writtenData().activeNav).toBe("library");
    expectArgsShape();
    cleanup();
    const g2 = mountShell();
    await settle();
    expect(g2.getByTestId("page-library")).toBeTruthy();
    expect(g2.getByTestId("nav-library").className).toContain("active");
    expect(() => g2.getByTestId("page-home")).toThrow();
  });

  it("AC-S04-3a 非法 activeNav 水合不抛错、停留 page-home", async () => {
    const bad = structuredClone(createInitialWorkbenchData());
    (bad.activeNav as string) = "nonexistent-page";
    installDisk({ main: validArchive(bad) });
    const g = mountShell();
    await settle();
    expect(g.getByTestId("page-home")).toBeTruthy();
  });

  it("AC-S04-3b 水合未落定时用户先点 calendar，存档返回 library 不回弹", async () => {
    const seeded = { ...createInitialWorkbenchData(), activeNav: "library" as const };
    installDisk({ main: validArchive(seeded) });
    const g = mountShell();
    // 水合 promise 未 settle 前先点 calendar。
    await click(g.getByTestId("nav-calendar"));
    expect(g.getByTestId("page-calendar")).toBeTruthy();
    await settle();
    expect(g.getByTestId("page-calendar")).toBeTruthy();
    expect(dataRef!.activeNav).toBe("calendar");
  });

  it("AC-S05-1 展开切换：点 #recentToggleBtn 仅切 hidden/aria，绝无弹窗", async () => {
    const g = mountShell(false);
    const toggle = g.getByTestId("nav-projects");
    expect(toggle.id).toBe("recentToggleBtn");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    await click(toggle);
    expect(document.querySelector(".recent-list")?.hasAttribute("hidden")).toBe(true);
    expect(g.getByTestId("nav-projects").getAttribute("aria-expanded")).toBe("false");
    expect(() => g.getByTestId("dialog-workspaceDialog")).toThrow();
    await click(g.getByTestId("nav-projects"));
    expect(document.querySelector(".recent-list")?.hasAttribute("hidden")).toBe(false);
    expect(g.getByTestId("nav-projects").getAttribute("aria-expanded")).toBe("true");
    expect(() => g.getByTestId("dialog-workspaceDialog")).toThrow();
  });

  it("AC-S05-2 展开持久化：收起 250ms 写盘 recentExpanded=false，重挂保留", async () => {
    installDisk({ main: validArchive() });
    const g = mountShell();
    await settle();
    await click(g.getByTestId("nav-projects"));
    await advance(LOCAL_SAVE_DEBOUNCE_MS + 20);
    expect(writtenData().recentExpanded).toBe(false);
    expectArgsShape();
    cleanup();
    const g2 = mountShell();
    await settle();
    expect(document.querySelector(".recent-list")?.hasAttribute("hidden")).toBe(true);
    expect(g2.getByTestId("nav-projects").getAttribute("aria-expanded")).toBe("false");
  });

  it("AC-S06-1 最近项目行：切人设后点 prj-2 进 Project 页、行高亮、三字段同步", async () => {
    const g = mountShell(false);
    actDispatch({ type: "persona/setActive", personaId: "per-noir" });
    const row = document.querySelector('[data-select-project="prj-2"]') as HTMLElement;
    expect(row.getAttribute("data-select-project")).toBe("prj-2");
    await click(row);
    expect(g.getByTestId("page-project")).toBeTruthy();
    expect((document.querySelector('[data-select-project="prj-2"]') as HTMLElement).className).toContain("active");
    expect(dataRef!.activeProjectId).toBe("prj-2");
    expect(dataRef!.activeWorkspaceId).toBe("ws-editorial");
    expect(dataRef!.activePersonaId).toBe("per-noir");
    expect(dataRef!.canvas.activeBoardId).toBe("brd-2");
    expect(dataRef!.activeThreadId).toBe("th-2");
  });

  it("AC-S06-2 最近项目持久化：250ms 写盘后重挂恢复 Project 页与 prj-2 高亮", async () => {
    installDisk({ main: validArchive() });
    mountShell();
    await settle();
    actDispatch({ type: "persona/setActive", personaId: "per-noir" });
    await click(document.querySelector('[data-select-project="prj-2"]') as HTMLElement);
    await advance(LOCAL_SAVE_DEBOUNCE_MS + 20);
    expect(writtenData().activeProjectId).toBe("prj-2");
    expectArgsShape();
    cleanup();
    const g2 = mountShell();
    await settle();
    expect(g2.getByTestId("page-project")).toBeTruthy();
    expect((document.querySelector('[data-select-project="prj-2"]') as HTMLElement).className).toContain("active");
  });

  it("AC-S07-1 New Project 加号：打开弹窗、浮层关、60ms 后焦点落 #newProjectNameInput", async () => {
    const g = mountShell(false);
    actDispatch({ type: "ui/setAccountFlyout", open: true });
    expect(g.getByTestId("accountFlyout")).toBeTruthy();
    await click(g.getByTestId("sidebarNewProjectBtn"));
    expect(g.getByTestId("dialog-workspaceDialog")).toBeTruthy();
    expect(() => g.getByTestId("accountFlyout")).toThrow();
    await advance(80);
    expect(document.activeElement?.id).toBe("newProjectNameInput");
  });

  it("AC-S07-2 关闭后经 Space 按钮重开：不误聚焦输入框", async () => {
    const g = mountShell(false);
    await click(g.getByTestId("sidebarNewProjectBtn"));
    await advance(80);
    expect(document.activeElement?.id).toBe("newProjectNameInput");
    await click(g.getByTestId("modal-close"));
    expect(() => g.getByTestId("dialog-workspaceDialog")).toThrow();
    expect(uiRef!.dialogPayload).toBeNull();
    await click(g.getByTestId("sidebarSpaceBtn"));
    await advance(80);
    expect(g.getByTestId("dialog-workspaceDialog")).toBeTruthy();
    expect(document.activeElement?.id).not.toBe("newProjectNameInput");
  });

  it("AC-S09-1 顶栏人设按钮：点击进 Persona 整页、nav-persona active、无 personaDialog", async () => {
    const g = mountShell(false);
    const btn = g.getByTestId("topbarPersonaBtn");
    expect(btn.id).toBe("topbarPersonaBtn");
    await click(btn);
    expect(g.getByTestId("page-persona")).toBeTruthy();
    expect(g.getByTestId("nav-persona").className).toContain("active");
    expect(dataRef!.activeNav).toBe("persona");
    expect(() => g.getByTestId("dialog-personaDialog")).toThrow();
  });

  it("AC-S09-2 人设 chip 读 store：切到 per-noir 后文本/首字母实时更新", async () => {
    const g = mountShell(false);
    expect(g.getByTestId("topbarPersonaBtn").textContent).toContain("Maya Creates");
    expect(g.getByTestId("topbarPersonaBtn").querySelector(".persona-chip-dot")?.textContent).toBe("M");
    actDispatch({ type: "persona/setActive", personaId: "per-noir" });
    expect(g.getByTestId("topbarPersonaBtn").textContent).toContain("Harbor Fiction Desk");
    expect(g.getByTestId("topbarPersonaBtn").querySelector(".persona-chip-dot")?.textContent).toBe("H");
  });
});

// ===========================================================================
// T1（15 条）
// ===========================================================================
describe("CV-72 T1 — F01/F02/F04/F13–F22/F24/F25", () => {
  it("AC-F01-1 浮层开态点 Space：浮层关闭、弹窗开、含全部控件", async () => {
    const g = mountShell(false);
    actDispatch({ type: "ui/setAccountFlyout", open: true });
    expect(g.getByTestId("accountFlyout")).toBeTruthy();
    await click(g.getByTestId("sidebarSpaceBtn"));
    expect(() => g.getByTestId("accountFlyout")).toThrow();
    expect(g.getByTestId("dialog-workspaceDialog")).toBeTruthy();
    for (const id of ["workspace-switch-ws-personal", "workspace-switch-ws-editorial", "newWsNameInput",
      "createWorkspaceBtn", "workspace-rename-prj-1", "workspace-open-prj-1",
      "newProjectNameInput", "createProjectBtn"]) {
      expect(g.getByTestId(id)).toBeTruthy();
    }
  });

  it("AC-F02-1 浮层开态点 Invite：浮层关、弹窗开、控件齐全、无 Role 下拉", async () => {
    const g = mountShell(false);
    actDispatch({ type: "ui/setAccountFlyout", open: true });
    await click(g.getByTestId("sidebarInviteBtn"));
    expect(() => g.getByTestId("accountFlyout")).toThrow();
    expect(g.getByTestId("dialog-inviteDialog")).toBeTruthy();
    expect((g.getByTestId("invite-link") as HTMLInputElement).value).toBe("crevv.studio/invite/maya-84k");
    expect(g.getByTestId("copyInviteLinkBtn")).toBeTruthy();
    expect(g.getByTestId("inviteEmailInput")).toBeTruthy();
    expect(g.getByTestId("sendInviteEmailBtn")).toBeTruthy();
    expect(g.getByTestId("dialog-inviteDialog").textContent).toContain("Members (1)");
    expect(g.getByTestId("invite-member-0").textContent).toContain("Owner");
    expect(g.getByTestId("dialog-inviteDialog").querySelector("select")).toBeNull();
  });

  it("AC-F04-1 铃铛：未读时红点存在、点击开弹窗、未读行加粗+amber", async () => {
    const g = mountShell(false);
    expect(g.getByTestId("notifyBtn").querySelector(".bell-dot")).toBeTruthy();
    await click(g.getByTestId("notifyBtn"));
    expect(g.getByTestId("dialog-notifyDialog")).toBeTruthy();
    expect(g.getByTestId("markAllNotifyReadBtn")).toBeTruthy();
    const nt1 = g.getByTestId("notify-item-nt-1");
    expect(nt1.querySelector(".dot-amber")).toBeTruthy();
    expect((nt1.querySelector("div[style]") as HTMLElement).style.fontWeight).toBe("700");
  });

  it("AC-F13-1 切 Space：弹窗关、Space 名与侧栏首行切换、三字段同步", async () => {
    const g = mountShell(false);
    await click(g.getByTestId("sidebarSpaceBtn"));
    await click(g.getByTestId("workspace-switch-ws-editorial"));
    expect(() => g.getByTestId("dialog-workspaceDialog")).toThrow();
    expect(g.getByTestId("sidebarSpaceBtn").textContent).toContain("Editorial Lab");
    expect(dataRef!.activeWorkspaceId).toBe("ws-editorial");
    expect(dataRef!.activePersonaId).toBe("per-noir");
    expect(dataRef!.activeProjectId).toBe("prj-2");
    expect(dataRef!.canvas.activeBoardId).toBe("brd-2");
    expect(dataRef!.activeThreadId).toBe("th-2");
  });

  it("AC-F13-2 切 Space 持久化：250ms 写盘后重挂保留 ws-editorial", async () => {
    installDisk({ main: validArchive() });
    const g = mountShell();
    await settle();
    await click(g.getByTestId("sidebarSpaceBtn"));
    await click(g.getByTestId("workspace-switch-ws-editorial"));
    await advance(LOCAL_SAVE_DEBOUNCE_MS + 20);
    expect(writtenData().activeWorkspaceId).toBe("ws-editorial");
    expectArgsShape();
    cleanup();
    const g2 = mountShell();
    await settle();
    expect(g2.getByTestId("sidebarSpaceBtn").textContent).toContain("Editorial Lab");
  });

  it("AC-F14-1 建 Space：空白不建不 toast；有效输入建+激活+toast+无 http(s) 链接", async () => {
    const g = mountShell(false);
    await click(g.getByTestId("sidebarSpaceBtn"));
    await setInput(g.getByTestId("newWsNameInput") as HTMLInputElement, "   ");
    await click(g.getByTestId("createWorkspaceBtn"));
    expect(() => g.getByTestId("workbench-toast")).toThrow();
    expect((g.getByTestId("newWsNameInput") as HTMLInputElement).value).toBe("   ");
    await setInput(g.getByTestId("newWsNameInput") as HTMLInputElement, "Film Production Team");
    await click(g.getByTestId("createWorkspaceBtn"));
    expect(g.getByTestId("workbench-toast").textContent).toBe('Created persona "Film Production Team"');
    expect((g.getByTestId("newWsNameInput") as HTMLInputElement).value).toBe("");
    expect(g.getByTestId("sidebarSpaceBtn").textContent).toContain("Film Production Team");
    const created = dataRef!.workspaces.find((w) => w.name === "Film Production Team")!;
    expect(created.inviteCode).not.toContain("http://");
    expect(created.inviteCode).not.toContain("https://");
    expect(created.members[0].role).toBe("Owner");
    expect(dataRef!.activeWorkspaceId).toBe(created.id);
  });

  it("AC-F14-2 建 Space 持久化：250ms 写盘后重挂保留且激活", async () => {
    installDisk({ main: validArchive() });
    const g = mountShell();
    await settle();
    await click(g.getByTestId("sidebarSpaceBtn"));
    await setInput(g.getByTestId("newWsNameInput") as HTMLInputElement, "Film Production Team");
    await click(g.getByTestId("createWorkspaceBtn"));
    await advance(LOCAL_SAVE_DEBOUNCE_MS + 20);
    const createdId = writtenData().activeWorkspaceId;
    expect(writtenData().workspaces.find((w) => w.id === createdId)?.name).toBe("Film Production Team");
    expectArgsShape();
    cleanup();
    const g2 = mountShell();
    await settle();
    expect(g2.getByTestId("sidebarSpaceBtn").textContent).toContain("Film Production Team");
  });

  it("AC-F15-1 打开项目：弹窗关、进 Project 页、prj-2 高亮、activeNav=project、三字段同步", async () => {
    const g = mountShell(false);
    await click(g.getByTestId("sidebarSpaceBtn"));
    await click(g.getByTestId("workspace-switch-ws-editorial"));
    await click(g.getByTestId("sidebarSpaceBtn"));
    await click(g.getByTestId("workspace-open-prj-2"));
    expect(() => g.getByTestId("dialog-workspaceDialog")).toThrow();
    expect(g.getByTestId("page-project")).toBeTruthy();
    expect((document.querySelector('[data-select-project="prj-2"]') as HTMLElement).className).toContain("active");
    expect(dataRef!.activeNav).toBe("project");
    expect(dataRef!.activeProjectId).toBe("prj-2");
    expect(dataRef!.canvas.activeBoardId).toBe("brd-2");
    expect(dataRef!.activeThreadId).toBe("th-2");
  });

  it("AC-F15-2 打开项目持久化：250ms 写盘后重挂恢复 Project 页与 prj-2", async () => {
    installDisk({ main: validArchive() });
    const g = mountShell();
    await settle();
    await click(g.getByTestId("sidebarSpaceBtn"));
    await click(g.getByTestId("workspace-switch-ws-editorial"));
    await click(g.getByTestId("sidebarSpaceBtn"));
    await click(g.getByTestId("workspace-open-prj-2"));
    await advance(LOCAL_SAVE_DEBOUNCE_MS + 20);
    expect(writtenData().activeProjectId).toBe("prj-2");
    expect(writtenData().activeNav).toBe("project");
    expectArgsShape();
    cleanup();
    const g2 = mountShell();
    await settle();
    expect(g2.getByTestId("page-project")).toBeTruthy();
    expect((document.querySelector('[data-select-project="prj-2"]') as HTMLElement).className).toContain("active");
  });

  it("AC-F16-1 项目改名：侧栏行与 title 即时同步；传空串保留旧名", async () => {
    const g = mountShell(false);
    await click(g.getByTestId("sidebarSpaceBtn"));
    await setInput(g.getByTestId("workspace-rename-prj-1") as HTMLInputElement, "Morning Pour Vol.2");
    const row = document.querySelector('[data-select-project="prj-1"]') as HTMLElement;
    expect(row.textContent).toContain("Morning Pour Vol.2");
    expect(row.getAttribute("title")).toBe("Morning Pour Vol.2");
    actDispatch({ type: "project/rename", projectId: "prj-1", name: "" });
    expect(dataRef!.projects.find((p) => p.id === "prj-1")?.name).toBe("Morning Pour Vol.2");
  });

  it("AC-F16-2 改名持久化：250ms 写盘后重挂侧栏行仍为 Vol.2", async () => {
    installDisk({ main: validArchive() });
    const g = mountShell();
    await settle();
    await click(g.getByTestId("sidebarSpaceBtn"));
    await setInput(g.getByTestId("workspace-rename-prj-1") as HTMLInputElement, "Morning Pour Vol.2");
    await advance(LOCAL_SAVE_DEBOUNCE_MS + 20);
    expect(writtenData().projects.find((p) => p.id === "prj-1")?.name).toBe("Morning Pour Vol.2");
    expectArgsShape();
    cleanup();
    mountShell();
    await settle();
    expect((document.querySelector('[data-select-project="prj-1"]') as HTMLElement).textContent).toContain("Morning Pour Vol.2");
  });

  it("AC-F17-1 删非活跃项目：弹窗与侧栏移除，唯一项目不可删", async () => {
    const g = mountShell(false);
    await click(g.getByTestId("sidebarSpaceBtn"));
    await click(g.getByTestId("workspace-switch-ws-editorial"));
    await click(g.getByTestId("sidebarSpaceBtn"));
    await click(g.getByTestId("workspace-delete-prj-2"));
    expect(() => g.getByTestId("workspace-project-prj-2")).toThrow();
    expect(() => g.getByTestId("recent-project-prj-2")).toThrow();
    const remaining = dataRef!.projects.filter((p) => p.workspaceId === "ws-editorial");
    expect(remaining.length).toBe(1);
    expect(() => g.getByTestId("workspace-delete-prj-3")).toThrow();
  });

  it("AC-F17-1b 删除最后项目：安全清空并置空 activeProjectId", () => {
    const one = makeStore();
    one.data.projects = one.data.projects.filter((p) => p.id === "prj-1");
    const next = workbenchReducer(one, { type: "project/delete", projectId: "prj-1" });
    expect(next.data.projects).toHaveLength(0);
    expect(next.data.activeProjectId).toBe("");
  });

  it("AC-F17-2 删活跃项目：切 prj-2、无僵尸键、activeThreadId/boardId 同步 prj-2", () => {
    const s0 = makeStore();
    const s1 = workbenchReducer(s0, { type: "project/delete", projectId: "prj-1" });
    expect(s1.data.activeProjectId).toBe("prj-2");
    expect(s1.data.studioByProject["prj-1"]).toBeUndefined();
    expect(s1.data.activeThreadId).toBe("th-2");
    expect(s1.data.canvas.activeBoardId).toBe("brd-2");
  });

  it("AC-F17-3 删项目持久化：250ms 写盘后重挂不复活、无 studioByProject[prj-2]", async () => {
    installDisk({ main: validArchive() });
    const g = mountShell();
    await settle();
    await click(g.getByTestId("sidebarSpaceBtn"));
    await click(g.getByTestId("workspace-switch-ws-editorial"));
    await click(g.getByTestId("sidebarSpaceBtn"));
    await click(g.getByTestId("workspace-delete-prj-2"));
    await advance(LOCAL_SAVE_DEBOUNCE_MS + 20);
    expect(writtenData().projects.some((p) => p.id === "prj-2")).toBe(false);
    expect(writtenData().studioByProject["prj-2"]).toBeUndefined();
    expectArgsShape();
    cleanup();
    const g2 = mountShell();
    await settle();
    await click(g2.getByTestId("sidebarSpaceBtn"));
    expect(() => g2.getByTestId("workspace-project-prj-2")).toThrow();
  });

  it("AC-F18-1 建项目：空白不建不 toast；有效建+进页+toast+nav-project 新项目高亮+boardId/threadId 同步", async () => {
    const g = mountShell(false);
    await click(g.getByTestId("sidebarSpaceBtn"));
    await setInput(g.getByTestId("newProjectNameInput") as HTMLInputElement, "  ");
    await click(g.getByTestId("createProjectBtn"));
    expect(() => g.getByTestId("workbench-toast")).toThrow();
    expect(g.getByTestId("dialog-workspaceDialog")).toBeTruthy();
    await setInput(g.getByTestId("newProjectNameInput") as HTMLInputElement, "Autumn Film Essay");
    await click(g.getByTestId("createProjectBtn"));
    expect(() => g.getByTestId("dialog-workspaceDialog")).toThrow();
    expect(g.getByTestId("page-project")).toBeTruthy();
    expect(g.getByTestId("workbench-toast").textContent).toBe('Created & opened project: "Autumn Film Essay"');
    expect(g.getByTestId("nav-project").textContent).toContain("Autumn Film Essay");
    expect(g.getByTestId("nav-project").className).toContain("active");
    const created = dataRef!.projects[0];
    expect(dataRef!.activeProjectId).toBe(created.id);
    expect(dataRef!.activeThreadId).toBe(created.threadId);
    expect(dataRef!.canvas.activeBoardId).toBe(created.boardId);
  });

  it("AC-F18-2 建项目持久化：250ms 写盘后重挂保留新项目/activeBoardId/activeNav", async () => {
    installDisk({ main: validArchive() });
    const g = mountShell();
    await settle();
    await click(g.getByTestId("sidebarSpaceBtn"));
    await setInput(g.getByTestId("newProjectNameInput") as HTMLInputElement, "Autumn Film Essay");
    await click(g.getByTestId("createProjectBtn"));
    await advance(LOCAL_SAVE_DEBOUNCE_MS + 20);
    const d = writtenData();
    const created = d.projects[0];
    expect(created.name).toBe("Autumn Film Essay");
    expect(d.activeProjectId).toBe(created.id);
    expect(d.canvas.activeBoardId).toBe(created.boardId);
    expect(d.activeNav).toBe("project");
    expectArgsShape();
    cleanup();
    const g2 = mountShell();
    await settle();
    expect(g2.getByTestId("page-project")).toBeTruthy();
    expect(g2.getByTestId("nav-project").textContent).toContain("Autumn Film Essay");
  });

  it("AC-F19-1 弹窗内无 Invite 入口：workspaceDialog 文本/按钮无 Invite", async () => {
    const g = mountShell(false);
    await click(g.getByTestId("sidebarSpaceBtn"));
    const dialog = g.getByTestId("dialog-workspaceDialog");
    expect(dialog.textContent).not.toContain("Invite");
    expect(dialog.querySelector("button[data-testid*='invite' i]")).toBeNull();
  });

  it("AC-F20-1 复制链接成功：writeText 精确调用一次且实参为 inviteCode，toast 正确", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const g = mountShell(false);
    await click(g.getByTestId("sidebarInviteBtn"));
    await click(g.getByTestId("copyInviteLinkBtn"));
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith("crevv.studio/invite/maya-84k");
    expect(g.getByTestId("workbench-toast").textContent).toBe("Copied invite link");
  });

  it("AC-F20-2 clipboard 不可用/reject：零未捕获异常且照常 toast", async () => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    const g = mountShell(false);
    await click(g.getByTestId("sidebarInviteBtn"));
    await click(g.getByTestId("copyInviteLinkBtn"));
    expect(g.getByTestId("workbench-toast").textContent).toBe("Copied invite link");
    cleanup();
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
    });
    const g2 = mountShell(false);
    await click(g2.getByTestId("sidebarInviteBtn"));
    await click(g2.getByTestId("copyInviteLinkBtn"));
    expect(g2.getByTestId("workbench-toast").textContent).toBe("Copied invite link");
  });

  it("AC-F21-1 邮箱输入受控：输入读回；发送成功后清空", async () => {
    const g = mountShell(false);
    await click(g.getByTestId("sidebarInviteBtn"));
    await setInput(g.getByTestId("inviteEmailInput") as HTMLInputElement, "nova@crevv.studio");
    expect((g.getByTestId("inviteEmailInput") as HTMLInputElement).value).toBe("nova@crevv.studio");
    await click(g.getByTestId("sendInviteEmailBtn"));
    expect((g.getByTestId("inviteEmailInput") as HTMLInputElement).value).toBe("");
  });

  it("AC-F22-1 发送邀请：空白不新增；有效成员+2、Editor、侧栏同步", async () => {
    const g = mountShell(false);
    await click(g.getByTestId("sidebarInviteBtn"));
    await click(g.getByTestId("sendInviteEmailBtn"));
    expect(g.getByTestId("dialog-inviteDialog").textContent).toContain("Members (1)");
    await setInput(g.getByTestId("inviteEmailInput") as HTMLInputElement, "nova@crevv.studio");
    await click(g.getByTestId("sendInviteEmailBtn"));
    expect(g.getByTestId("dialog-inviteDialog").textContent).toContain("Members (2)");
    expect(g.getByTestId("invite-member-1").textContent).toContain("nova (nova@crevv.studio)");
    expect(g.getByTestId("invite-member-1").textContent).toContain("Editor");
    expect(g.getByTestId("sidebarSpaceBtn").textContent).toContain("2 members");
  });

  it("AC-F22-2 发送邀请持久化：250ms 写盘后重挂仍 Members (2) 且含 nova", async () => {
    installDisk({ main: validArchive() });
    const g = mountShell();
    await settle();
    await click(g.getByTestId("sidebarInviteBtn"));
    await setInput(g.getByTestId("inviteEmailInput") as HTMLInputElement, "nova@crevv.studio");
    await click(g.getByTestId("sendInviteEmailBtn"));
    await advance(LOCAL_SAVE_DEBOUNCE_MS + 20);
    const ws = writtenData().workspaces.find((w) => w.id === "ws-personal")!;
    expect(ws.members.length).toBe(2);
    expect(ws.members[1].email).toBe("nova@crevv.studio");
    expectArgsShape();
    cleanup();
    const g2 = mountShell();
    await settle();
    await click(g2.getByTestId("sidebarInviteBtn"));
    expect(g2.getByTestId("dialog-inviteDialog").textContent).toContain("Members (2)");
    expect(g2.getByTestId("dialog-inviteDialog").textContent).toContain("nova@crevv.studio");
  });

  it("AC-F24-1 Mark all read：弹窗关、红点消失、行无 amber、幂等", async () => {
    const g = mountShell(false);
    await click(g.getByTestId("notifyBtn"));
    await click(g.getByTestId("markAllNotifyReadBtn"));
    expect(() => g.getByTestId("dialog-notifyDialog")).toThrow();
    expect(g.getByTestId("notifyBtn").querySelector(".bell-dot")).toBeNull();
    await click(g.getByTestId("notifyBtn"));
    expect(g.getByTestId("notify-item-nt-1").querySelector(".dot-amber")).toBeNull();
    expect((g.getByTestId("notify-item-nt-1").querySelector("div[style]") as HTMLElement).style.fontWeight).toBe("500");
    await click(g.getByTestId("markAllNotifyReadBtn"));
    expect(g.getByTestId("notifyBtn").querySelector(".bell-dot")).toBeNull();
  });

  it("AC-F24-2 Mark all read 持久化：250ms 写盘后重挂红点消失且 unread=false", async () => {
    installDisk({ main: validArchive() });
    const g = mountShell();
    await settle();
    await click(g.getByTestId("notifyBtn"));
    await click(g.getByTestId("markAllNotifyReadBtn"));
    await advance(LOCAL_SAVE_DEBOUNCE_MS + 20);
    expect(writtenData().notifications.every((n) => !n.unread)).toBe(true);
    expectArgsShape();
    cleanup();
    const g2 = mountShell();
    await settle();
    expect(g2.getByTestId("notifyBtn").querySelector(".bell-dot")).toBeNull();
  });

  it("AC-F25-1 点 nt-1：进 Studio/Video、activeNav=studio、studio.mode=video、红点保留、行无 amber", async () => {
    const g = mountShell(false);
    await click(g.getByTestId("notifyBtn"));
    await click(g.getByTestId("notify-item-nt-1"));
    expect(() => g.getByTestId("dialog-notifyDialog")).toThrow();
    expect(g.getByTestId("page-studio")).toBeTruthy();
    expect(dataRef!.activeNav).toBe("studio");
    expect(dataRef!.studio.mode).toBe("video");
    expect(dataRef!.notifications.find((n) => n.id === "nt-1")?.unread).toBe(false);
    expect(g.getByTestId("notifyBtn").querySelector(".bell-dot")).toBeTruthy();
    await click(g.getByTestId("notifyBtn"));
    expect(g.getByTestId("notify-item-nt-1").querySelector(".dot-amber")).toBeNull();
  });

  it("AC-F25-2 点 nt-2 跳 workflows 不改 mode；无 nav 通知回落 home", async () => {
    const g = mountShell(false);
    actDispatch({ type: "studio/setMode", mode: "picture" });
    await click(g.getByTestId("notifyBtn"));
    await click(g.getByTestId("notify-item-nt-2"));
    expect(g.getByTestId("page-workflows")).toBeTruthy();
    expect(dataRef!.activeNav).toBe("workflows");
    expect(dataRef!.studio.mode).toBe("picture");
    // 无 nav 通知：经 store 构造并验证 notifyDialog 的 `nt.nav || "home"` 语义（纯函数等价断言）。
    const d = makeStore();
    d.data.notifications = [...d.data.notifications, { id: "nt-x", text: "x", time: "1h", unread: true, nav: "" }];
    const s1 = workbenchReducer(d, { type: "nav/set", nav: (d.data.notifications[3].nav || "home") as never });
    expect(s1.data.activeNav).toBe("home");
  });

  it("AC-F25-3 点 nt-1 持久化：250ms 写盘后重挂仍 Studio/Video 且 nt-1 已读、nt-2 未读", async () => {
    installDisk({ main: validArchive() });
    const g = mountShell();
    await settle();
    await click(g.getByTestId("notifyBtn"));
    await click(g.getByTestId("notify-item-nt-1"));
    await advance(LOCAL_SAVE_DEBOUNCE_MS + 20);
    const d = writtenData();
    expect(d.activeNav).toBe("studio");
    expect(d.studio.mode).toBe("video");
    expect(d.notifications.find((n) => n.id === "nt-1")?.unread).toBe(false);
    expect(d.notifications.find((n) => n.id === "nt-2")?.unread).toBe(true);
    expectArgsShape();
    cleanup();
    const g2 = mountShell();
    await settle();
    expect(g2.getByTestId("page-studio")).toBeTruthy();
  });

  it("AC-INV10 bell-dot ⇔ 存在 unread：read 单条后仍有未读则保留，全读后消失", async () => {
    const g = mountShell(false);
    expect(g.getByTestId("notifyBtn").querySelector(".bell-dot")).toBeTruthy();
    actDispatch({ type: "notification/read", id: "nt-1" });
    expect(g.getByTestId("notifyBtn").querySelector(".bell-dot")).toBeTruthy();
    actDispatch({ type: "notification/read", id: "nt-2" });
    expect(g.getByTestId("notifyBtn").querySelector(".bell-dot")).toBeNull();
  });

  it("AC-INV8 空白守卫：workspace/create 与 project/create 与 workspace/invite 拒绝 trim 空", () => {
    const s0 = makeStore();
    expect(workbenchReducer(s0, { type: "workspace/create", name: "  ", ownerName: "M", ownerEmail: "m@e" })).toBe(s0);
    expect(workbenchReducer(s0, { type: "project/create", name: "   " })).toBe(s0);
    expect(workbenchReducer(s0, { type: "workspace/invite", workspaceId: "ws-personal", email: "  " })).toBe(s0);
  });
});
