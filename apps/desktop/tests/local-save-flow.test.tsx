// local-save-flow.test.tsx — CV-52 生产挂载路径可证伪证据
//
// 与 local-save-core.test.ts 的区别：这里渲染的不是 hook 本身，而是生产
// 挂载组件 <WorkbenchLocalSave/> 置于真实 <WorkbenchProvider> 组件树内
// （与 AppWithAuth.tsx 的挂载方式一致），通过真实 dispatch 驱动 store，
// 观察 callBridge mock 的写盘与读盘。另有一条静态门禁证明 AppWithAuth
// 确实在 Provider 内挂了生产组件，避免「生产未接线却单测 hook 假绿」。
//
// 环境：jsdom + react-dom/test-utils（rent render-utils），全局 setInvoke
// mock 内存盘；无真 fs / 真 HOME / 真网络 / 真密钥。
import { act } from "react";
// Vite ?raw：把生产组件源码内联为字符串，做静态挂载门禁（不依赖 node fs 类型）。
import appWithAuthSource from "../src/components/AppWithAuth.tsx?raw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// React 19 要求显式声明 act 环境，否则 act() 不 flush effect（防抖 timer 不排程）。
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { currentInvoke, setInvoke } from "../src/bridge";
import type { WorkbenchAction } from "../src/components/state/actions";
import { createSampleWorkbenchData as createInitialWorkbenchData } from "./sample-fixture";
import {
  flushOnClose,
  resetLocalSaveForTests,
  WORKBENCH_READ_COMMAND,
  WORKBENCH_WRITE_COMMAND,
} from "../src/components/state/localSave";
import { LOCAL_SAVE_DEBOUNCE_MS, WorkbenchLocalSave } from "../src/components/state/localSaveHooks";
import {
  useWorkbenchData,
  useWorkbenchDispatch,
  WorkbenchProvider,
} from "../src/components/state/WorkbenchProvider";
import type { WorkbenchData } from "../src/components/state/types";
import { installMinimizeOnClose, type CloseLikeWindow } from "../src/windowClose";
import { cleanup, render } from "./render-utils";

const originalInvoke = currentInvoke();

interface Disk {
  main: string | null;
  backup: string | null;
  writes: { payload: string; repair: boolean }[];
  failWrite?: boolean;
  corruptKeep?: string | null;
}
interface Call {
  command: string;
  args?: Record<string, unknown>;
}

let disk: Disk;
let calls: Call[];
let dispatchRef: React.Dispatch<WorkbenchAction> | null = null;
let dataRef: WorkbenchData | null = null;

function validArchiveText(data: WorkbenchData = createInitialWorkbenchData()): string {
  return JSON.stringify({
    schemaVersion: 1,
    savedAt: "2026-12-19T00:00:00.000Z",
    data,
  });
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
      if (disk.failWrite) throw new Error("mock disk write failure");
      if (params.repair) {
        if (disk.main !== null) disk.corruptKeep = disk.main;
        disk.backup = params.payload;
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

/** 生产同构组件树：<WorkbenchProvider> 内挂 <WorkbenchLocalSave/>，旁挂 Probe 取 dispatch。 */
function Probe() {
  dispatchRef = useWorkbenchDispatch();
  dataRef = useWorkbenchData();
  return null;
}

function mountProductionTree(): void {
  render(
    <WorkbenchProvider>
      <WorkbenchLocalSave />
      <Probe />
    </WorkbenchProvider>,
  );
}

function actDispatch(action: WorkbenchAction): void {
  if (!dispatchRef) throw new Error("Probe not mounted");
  act(() => {
    dispatchRef!(action);
  });
}

/** fake timers 下推进防抖窗口：advanceTimersByTimeAsync 同时排空 promise 微任务与 effect。 */
async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

/** 启动水合是 promise 链：推进 0ms 让 loadWorkbench().then 与 persist/hydrate 落定。 */
async function settle(): Promise<void> {
  // 两个独立 act：第一个让 loadWorkbench().then 的 hydrate dispatch 落定，
  // 第二个让自动保存 effect 跑完并清掉 skipHydrationWrite 标志。
  // 合并成一个 act 会让首个用户 action 误吞该标志（250ms timer 不排程）。
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  dispatchRef = null;
  dataRef = null;
  resetLocalSaveForTests();
  installDisk();
  try { localStorage.setItem("crevv_empty_workspace_migrated_v2", "1"); } catch {}
});

afterEach(() => {
  cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
  setInvoke(originalInvoke);
  resetLocalSaveForTests();
});

describe("CV-52 production mount (AppWithAuth → WorkbenchProvider → WorkbenchLocalSave)", () => {
  it("AC-CV52-10 生产挂载静态门禁：AppWithAuth 在 WorkbenchProvider 子树内挂 WorkbenchLocalSave", () => {
    const source = appWithAuthSource as string;
    expect(source).toMatch(/import\s*\{\s*WorkbenchLocalSave\s*\}\s*from\s*["'][^"']*localSaveHooks["']/);
    const providerOpen = source.search(/<WorkbenchProvider\b/);
    const providerClose = source.indexOf("</WorkbenchProvider>", providerOpen);
    const mountIdx = source.indexOf("<WorkbenchLocalSave");
    expect(providerOpen).toBeGreaterThan(-1);
    expect(providerClose).toBeGreaterThan(providerOpen);
    expect(mountIdx).toBeGreaterThan(providerOpen);
    expect(mountIdx).toBeLessThan(providerClose);
  });

  it("AC-CV52-10 生产挂载树：3 次 action 间隔 100ms 只写 1 次，内容取最后一次 store 快照", async () => {
    const seeded = { ...createInitialWorkbenchData(), homeComposerDraft: "hydrated-marker" };
    installDisk({ main: validArchiveText(seeded) });
    mountProductionTree();
    await settle();
    // 启动水合确实把盘上数据 dispatch 进 store（可证伪：看到 marker）。
    expect(dataRef!.homeComposerDraft).toBe("hydrated-marker");
    expect(dataRef!.settings.general.autoSave).toBe(true);
    // 启动水合走正常归档路径：不触发额外写盘（skipHydrationWrite）。
    expect(disk.writes).toHaveLength(0);

    actDispatch({ type: "home/setComposerDraft", text: "A" });
    await advance(100);
    actDispatch({ type: "home/setComposerDraft", text: "B" });
    await advance(100);
    actDispatch({ type: "home/setComposerDraft", text: "C" });
    // 第 3 次 action 后仅 100ms（<250ms），尚未写盘。
    expect(disk.writes).toHaveLength(0);
    await advance(300); // trailing debounce 每次 action 重置计时器：第 3 次后需完整 250ms
    // 三次 action 合并为 1 次写盘（trailing 防抖重置计时器）。
    expect(disk.writes).toHaveLength(1);
    const written = JSON.parse(disk.writes[0].payload);
    expect(written.data.homeComposerDraft).toBe("C");
  });

  it("AC-CV52-11 生产挂载树：action 后 store 立即新值，盘上 100ms 内仍为旧值", async () => {
    installDisk({ main: validArchiveText() });
    mountProductionTree();
    await settle();
    const before = JSON.parse(disk.main!).data.homeComposerDraft;

    actDispatch({ type: "home/setComposerDraft", text: "instant-commit" });
    expect(dataRef!.homeComposerDraft).toBe("instant-commit"); // store 提交延迟 = 0
    expect(LOCAL_SAVE_DEBOUNCE_MS).toBe(250);
    await advance(100);
    expect(JSON.parse(disk.main!).data.homeComposerDraft).toBe(before); // 未到防抖窗口
  });

  it("AC-CV52-12 生产挂载树：autoSave 关闭不自动写，Save Draft/关闭 flush 仍可写", async () => {
    const off = structuredClone(createInitialWorkbenchData());
    off.settings.general.autoSave = false;
    installDisk({ main: validArchiveText(off) });
    mountProductionTree();
    await settle();
    expect(dataRef!.settings.general.autoSave).toBe(false); // 启动水合拿到关闭态

    actDispatch({ type: "home/setComposerDraft", text: "manual-only" });
    await advance(400);
    expect(disk.writes).toHaveLength(0); // 关闭态不自动写

    await act(async () => {
      await flushOnClose();
    });
    expect(disk.writes).toHaveLength(1); // 立即通道不受 autoSave 控制
    expect(JSON.parse(disk.writes[0].payload).data.homeComposerDraft).toBe("manual-only");
  });

  it("AC-CV52-14 生产挂载树：canvas 手势提交后 100ms 内盘上旧值、store 新值", async () => {
    installDisk({ main: validArchiveText() });
    mountProductionTree();
    await settle();
    localStorage.setItem("crevv_empty_workspace_migrated_v2", "1");
    const boardId = createInitialWorkbenchData().canvas.boards[0].id;
    const beforeZoom = JSON.parse(disk.main!).data.canvas.boards[0].zoom;

    actDispatch({ type: "canvas/setViewport", boardId, zoom: 1.4, panX: 100, panY: 36 });
    expect(dataRef!.canvas.boards[0].zoom).toBe(1.4);
    await advance(100);
    expect(JSON.parse(disk.main!).data.canvas.boards[0].zoom).toBe(beforeZoom);
    await advance(160); // 累计 260ms > 250ms
    expect(JSON.parse(disk.main!).data.canvas.boards[0].zoom).toBe(1.4);
    expect(JSON.parse(disk.main!).data.canvas.boards[0].panX).toBe(100);
  });

  it("AC-CV52-15 生产挂载树：杀进程前关闭 flush 保住最后 canvas 改动，重开读回一致", async () => {
    installDisk({ main: validArchiveText() });
    mountProductionTree();
    await settle();
    localStorage.setItem("crevv_empty_workspace_migrated_v2", "1");
    const boardId = createInitialWorkbenchData().canvas.boards[0].id;

    actDispatch({ type: "canvas/setViewport", boardId, zoom: 1.4, panX: 100, panY: 36 });
    await advance(50); // 未到 250ms，模拟杀进程
    expect(disk.writes).toHaveLength(0);

    await act(async () => {
      await flushOnClose();
    });
    expect(disk.writes).toHaveLength(1); // 关闭 flush 补上最后一条改动
    const board = JSON.parse(disk.main!).data.canvas.boards[0];
    expect(board.zoom).toBe(1.4);
    expect(board.panX).toBe(100);

    cleanup(); // 模拟进程重启：卸载后重新挂载生产树
    mountProductionTree();
    await settle();
    expect(dataRef!.canvas.boards[0].zoom).toBe(1.4);
    expect(dataRef!.canvas.boards[0].panX).toBe(100);
  });

  it("AC-CV52-19 生产挂载树：read/write 命令 args 顶层键恰为 { params }（CV-65）", async () => {
    installDisk({ main: validArchiveText() });
    mountProductionTree();
    await settle();
    actDispatch({ type: "home/setComposerDraft", text: "shape-check" });
    await advance(260);

    const readCall = calls.find((c) => c.command === WORKBENCH_READ_COMMAND);
    const writeCall = calls.find((c) => c.command === WORKBENCH_WRITE_COMMAND);
    expect(readCall).toBeDefined();
    expect(writeCall).toBeDefined();
    expect(Object.keys(readCall!.args!)).toEqual(["params"]);
    expect(Object.keys(writeCall!.args!)).toEqual(["params"]);
    const params = writeCall!.args!.params as Record<string, unknown>;
    expect(Object.keys(params).sort()).toEqual(["payload", "repair"]);
    expect(typeof params.payload).toBe("string");
    expect(params.repair).toBe(false);
  });

  it("AC-CV52-15 生产关闭链路：windowClose handler fire 时经 flushOnClose 真写盘（M6 牙齿）", async () => {
    installDisk({ main: validArchiveText() });
    mountProductionTree();
    await settle();

    localStorage.setItem("crevv_empty_workspace_migrated_v2", "1");
    const boardId = createInitialWorkbenchData().canvas.boards[0].id;
    actDispatch({ type: "canvas/setViewport", boardId, zoom: 1.3, panX: 55, panY: 66 });
    expect(disk.writes).toHaveLength(0); // 防抖窗口内未写

    // 装真实 close handler（fake window），fire 关闭：handler 应先 flush 再 shutdown。
    let closeHandler: ((event: { preventDefault: () => void }) => void) | null = null;
    const fakeWin: CloseLikeWindow = {
      onCloseRequested(handler) {
        closeHandler = handler;
      },
      minimize() {},
    };
    expect(installMinimizeOnClose(() => fakeWin)).not.toBeNull();
    expect(closeHandler).not.toBeNull();

    await act(async () => {
      closeHandler!({ preventDefault: () => {} });
      await vi.advanceTimersByTimeAsync(0);
    });
    // M6 牙齿：windowClose.ts 里的 flushOnClose 若被去掉，最后改动不会被写盘。
    expect(disk.writes.length).toBeGreaterThanOrEqual(1);
    const board = JSON.parse(disk.main!).data.canvas.boards[0];
    expect(board.zoom).toBe(1.3);
    expect(board.panX).toBe(55);
    expect(calls.some((c) => c.command === "bridge_shutdown")).toBe(false); // CV-144 X minimizes, core stays alive
  });
});
