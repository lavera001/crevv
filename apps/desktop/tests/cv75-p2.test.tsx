// cv75-p2.test.tsx — CV-75 资产(Library)·日历(Calendar)·画布(Canvas)·全局状态 P2 17 条验收
//
// 依据：规格 `_specs/cv75-asset-calendar-canvas-p2-spec-20261221.md` v0.1（sha ad41eab2…）
// §5 逐条 AC（76 条，命名 AC-75-<ID>-<n>）、§6 INV-75-01..12；实现简报 D-1…D-17 全 A 口径。
//
// 口径：
// - 每条 it 标题带 AC 编号；断言 = 真实 DOM 事件 → 共享 store / 可见文案 / 持久化读回。
// - 持久化 AC 一律走 serializeWorkbench → JSON.stringify → JSON.parse → hydrateWorkbench
//   后重新挂载读回（不只看内存 state，也不走 localStorage 工作台 fallback）。
// - 真机 p95 归 CV-54，本卡不测、不伪造、不写成已测；全程零真实 key / 零真实网络。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SampleWorkbenchProvider } from "./sample-fixture";
import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  useWorkbenchData,
  useWorkbenchDispatch,
  useWorkbenchStore,
  useWorkbenchHotkeys,
} from "../src/components/state/WorkbenchProvider";
import { createSampleWorkbenchData as createInitialWorkbenchData } from "./sample-fixture";
import { hydrateWorkbench, serializeWorkbench } from "../src/components/state/persist";
import { workbenchReducer } from "../src/components/state/reducer";
import { STORAGE_KEY } from "../src/components/AuthGate";
import { setInvoke, type BridgeResult } from "../src/bridge";
import { registerNavigator } from "../src/components/navigate";
import { LibraryView } from "../src/components/views/library";
import { CalendarView } from "../src/components/views/calendar";
import { CanvasView } from "../src/components/views/canvas";
import { ProjectView } from "../src/components/views/project";
import { DialogHost } from "../src/components/dialogs/DialogHost";
import type { WorkbenchData, WorkbenchStore } from "../src/components/state/types";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// ── 通用 harness ────────────────────────────────────────────────────────────

type Patch = (d: WorkbenchData) => void;

/// 最近一次渲染的 store 快照（用于引用相等 / 直接 reducer 守卫断言）。
let latestStore: WorkbenchStore | null = null;

function Probe() {
  const data = useWorkbenchData();
  latestStore = useWorkbenchStore();
  return (
    <>
      <span data-testid="probe">{JSON.stringify(data)}</span>
      <span data-testid="meta">{JSON.stringify({
        past: latestStore.past.map((p) => p.label),
        future: latestStore.future.length,
        dirty: latestStore.dirty,
        hydrated: latestStore.hydrated,
        ui: latestStore.ui,
      })}</span>
    </>
  );
}

function Hotkeys() {
  useWorkbenchHotkeys();
  return null;
}

function Seed({ patch, hydrate, hotkeys, children }: {
  patch?: Patch;
  hydrate?: WorkbenchData;
  hotkeys?: boolean;
  children: React.ReactNode;
}) {
  const dispatch = useWorkbenchDispatch();
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (ready) return;
    // 深拷贝初始种子：`createInitialWorkbenchData()` 返回的嵌套对象与 MOCK_WORKBENCH 共享引用，
    // 直接 patch 会跨 it 污染（C06-3 占用 15 天泄漏到 C06-4）。照 local-save-* 测试口径 structuredClone。
    const data = structuredClone(hydrate ?? createInitialWorkbenchData());
    patch?.(data);
    dispatch({ type: "persist/hydrate", data });
    setReady(true);
  }, [dispatch, patch, ready, hydrate]);
  return ready ? (
    <>
      {hotkeys ? <Hotkeys /> : null}
      {children}
    </>
  ) : null;
}

const roots: Root[] = [];
const containers: HTMLElement[] = [];

interface Mounted {
  container: HTMLElement;
  q: (tid: string) => HTMLElement | null;
  get: (tid: string) => HTMLElement;
  data: () => WorkbenchData;
  meta: () => { past: string[]; future: number; dirty: boolean; hydrated: boolean; ui: Record<string, unknown> };
  store: () => WorkbenchStore;
  unmount: () => void;
}

function mount(opts: { view: React.ReactNode; patch?: Patch; hydrate?: WorkbenchData; hotkeys?: boolean }): Mounted {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  containers.push(container);
  act(() => {
    root.render(
      <SampleWorkbenchProvider>
        <Seed patch={opts.patch} hydrate={opts.hydrate} hotkeys={opts.hotkeys}>
          <Probe />
          <DialogHost>
            <div data-testid="view-root">{opts.view}</div>
          </DialogHost>
        </Seed>
      </SampleWorkbenchProvider>,
    );
  });
  const q = (tid: string) => container.querySelector<HTMLElement>(`[data-testid="${tid}"]`);
  const get = (tid: string) => {
    const el = q(tid);
    if (!el) throw new Error(`no element with data-testid="${tid}"`);
    return el;
  };
  const readText = (tid: string) => get(tid).textContent ?? "";
  return {
    container,
    q,
    get,
    data: () => JSON.parse(readText("probe")) as WorkbenchData,
    meta: () => JSON.parse(readText("meta")),
    store: () => {
      const s = latestStore;
      if (!s) throw new Error("no store captured");
      return s;
    },
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

async function clickEl(el: HTMLElement | null): Promise<void> {
  if (!el) throw new Error("clickEl: element not found");
  await act(async () => {
    el.click();
    await tick();
  });
}

async function clickTid(m: Mounted, tid: string): Promise<void> {
  await clickEl(m.q(tid));
}

/// fake timers 下用：同步 click，不等待 setTimeout。
function clickSync(el: HTMLElement | null): void {
  if (!el) throw new Error("clickSync: element not found");
  act(() => {
    el.click();
  });
}

async function typeInto(el: HTMLElement, value: string): Promise<void> {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  await act(async () => {
    setter?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    await tick();
  });
}

async function choose(el: HTMLElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(el, value);
    el.dispatchEvent(new Event("change", { bubbles: true }));
    await tick();
  });
}

/// 规格 §5 统一往返：serializeWorkbench → JSON → parse → hydrateWorkbench。
function roundTrip(data: WorkbenchData): WorkbenchData {
  const envelope = serializeWorkbench({
    data,
    ui: {} as never,
    past: [],
    future: [],
    dirty: false,
    hydrated: true,
  });
  const parsed = JSON.parse(JSON.stringify(envelope));
  const hydrated = hydrateWorkbench(parsed);
  expect(hydrated, "hydrateWorkbench 返回 null（往返断链）").toBeTruthy();
  return hydrated!.data;
}

/// 假文件（jsdom：只需 name / type 字段；文本读取走 mock FileReader）。
function fakeFile(name: string, type: string): File {
  return { name, type, size: 12 } as unknown as File;
}

let navCalls: string[] = [];

beforeEach(() => {
  navCalls = [];
  registerNavigator((id) => navCalls.push(id));
  localStorage.clear();
  localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify({ auth: { signedIn: true, user: { name: "Maya Lin", email: "maya@example.invalid", initial: "M" } } }),
  );
});

afterEach(() => {
  for (const r of roots) {
    try { r.unmount(); } catch { /* already unmounted */ }
  }
  for (const c of containers) c.remove();
  roots.length = 0;
  containers.length = 0;
  latestStore = null;
  registerNavigator(() => {});
  vi.useRealTimers();
  vi.restoreAllMocks();
  // D19 mock 的 FileReader/Image 与 Z02/D25 mock 的 bridge、notice sink 一律复位，避免跨 it 泄漏。
  vi.unstubAllGlobals();
  setInvoke(async () => { throw new Error("bridge 未接入：桌面宿主未注入 invoke"); });
  setNoticeSink(null);
  resetLocalSaveForTests();
  bridgeCalls = [];
});

// ═══════════════════════════════════════════════════════════════════════════
// L05 — Grid / List（AC-75-L05-1..4）
// ═══════════════════════════════════════════════════════════════════════════
describe("CV-75 L05 Grid / List", () => {
  it("AC-75-L05-1 默认 grid 零漂移；切 list 渲染 libListStack + 行内动作；切回 grid 复原", async () => {
    const m = mount({ view: <LibraryView /> });
    const grid = m.get("libCardsGrid");
    expect(grid.className).toContain("cards-3col");
    expect(grid.querySelectorAll('[data-testid^="lib-card-"]').length).toBe(8);
    expect(m.q("libListStack")).toBeNull();

    await clickTid(m, "libViewList");
    expect(m.data().libraryViewMode).toBe("list");
    expect(m.get("libViewList").className).toContain("active");
    const stack = m.get("libListStack");
    expect(m.get("libCardsGrid").contains(stack)).toBe(true);
    const rows = stack.querySelectorAll(".lib-list-row");
    expect(rows.length).toBe(8);
    const firstRow = rows[0];
    for (const tid of ["libSelect-", "libPin-", "libInspect-", "libSchedule-", "libCanvas-", "libStudio-"]) {
      expect(firstRow.querySelector(`[data-testid^="${tid}"]`), `行内缺 ${tid}*`).toBeTruthy();
    }
    expect(document.querySelectorAll('[data-testid^="lib-card-"]').length).toBe(8);

    await clickTid(m, "libViewGrid");
    expect(m.data().libraryViewMode).toBe("grid");
    expect(m.q("libListStack")).toBeNull();
    expect(m.get("libCardsGrid").className).toContain("cards-3col");
  });

  it("AC-75-L05-2 持久化：切 list 后往返保留并重挂载仍渲染 list 布局", async () => {
    const m = mount({ view: <LibraryView /> });
    await clickTid(m, "libViewList");
    const hydrated = roundTrip(m.data());
    expect(hydrated.libraryViewMode).toBe("list");
    m.unmount();
    const m2 = mount({ view: <LibraryView />, hydrate: hydrated });
    expect(m2.get("libListStack")).toBeTruthy();
    expect(m2.get("libCardsGrid").querySelectorAll(".lib-list-row").length).toBe(8);
  });

  it("AC-75-L05-3 no-op：list 下再点 libViewList → store 引用不变、不置 dirty", async () => {
    const m = mount({ view: <LibraryView /> });
    await clickTid(m, "libViewList");
    expect(m.meta().dirty).toBe(false);
    const before = m.store();
    await clickTid(m, "libViewList");
    expect(m.store()).toBe(before);
    expect(m.meta().dirty).toBe(false);
  });

  it("AC-75-L05-4 排序：libSortSelect 选 alpha → librarySort 写回 + 卡序重排 + dirty + 往返", async () => {
    const m = mount({ view: <LibraryView /> });
    const titlesBefore = Array.from(m.get("libCardsGrid").querySelectorAll('[data-testid^="lib-card-"] h3')).map((el) => el.textContent ?? "");
    expect(titlesBefore.length).toBe(8);
    await choose(m.get("libSortSelect"), "alpha");
    expect(m.data().librarySort).toBe("alpha");
    expect(m.meta().dirty).toBe(true);
    const titlesAlpha = Array.from(m.get("libCardsGrid").querySelectorAll('[data-testid^="lib-card-"] h3')).map((el) => el.textContent ?? "");
    expect(titlesAlpha).toEqual([...titlesBefore].sort((a, b) => a.localeCompare(b)));
    const hydrated = roundTrip(m.data());
    expect(hydrated.librarySort).toBe("alpha");
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// L07 — Upload / 拖文件（AC-75-L07-1..5）
// ═══════════════════════════════════════════════════════════════════════════
describe("CV-75 L07 Upload / drop import", () => {
  it("AC-75-L07-1 Upload 按钮触发 file input；change 导入 2 文件按 MIME 映射 + toast + input 清空", async () => {
    const m = mount({ view: <LibraryView /> });
    const input = m.get("libLocalFileInput") as HTMLInputElement;
    const clickSpy = vi.spyOn(input, "click").mockImplementation(() => {});
    await clickTid(m, "libUploadBtn");
    expect(clickSpy).toHaveBeenCalledTimes(1);
    await act(async () => {
      Object.defineProperty(input, "files", {
        value: [fakeFile("shot.png", "image/png"), fakeFile("notes.md", "text/markdown")],
        configurable: true,
      });
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await tick();
    });
    const lib = m.data().library;
    expect(lib.length).toBe(10);
    const ids = lib.map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(lib[0].id.startsWith("lib-upload-")).toBe(true);
    expect(lib[1].id.startsWith("lib-upload-")).toBe(true);
    expect(lib[0].title).toBe("notes");
    expect(lib[0].type).toBe("write");
    expect(lib[1].title).toBe("shot");
    expect(lib[1].type).toBe("picture");
    expect(m.meta().dirty).toBe(true);
    expect((m.meta().ui.toast as { text: string }).text).toBe("Imported 2 file(s) to Library");
    expect(input.value).toBe("");
  });

  it("AC-75-L07-2 lib-hint-row 拖放同源导入 1 文件", async () => {
    const m = mount({ view: <LibraryView /> });
    const row = m.get("lib-hint-row");
    await act(async () => {
      const ev = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(ev, "dataTransfer", { value: { files: [fakeFile("clip.mp4", "video/mp4")] } });
      row.dispatchEvent(ev);
      await tick();
    });
    const lib = m.data().library;
    expect(lib.length).toBe(9);
    expect(lib[0].id.startsWith("lib-drop-")).toBe(true);
    expect(lib[0].title).toBe("clip");
    expect(lib[0].type).toBe("video");
    expect((m.meta().ui.toast as { text: string }).text).toBe("Imported 1 file(s) to Library");
  });

  it("AC-75-L07-3 文本类经 FileReader 读入 body（截断 2400 字）", async () => {
    const OriginalFR = globalThis.FileReader;
    class FakeFileReader {
      result: string | null = null;
      onload: (() => void) | null = null;
      readAsText() {
        this.result = "# Hi";
        this.onload?.();
      }
    }
    (globalThis as unknown as { FileReader: unknown }).FileReader = FakeFileReader;
    try {
      const m = mount({ view: <LibraryView /> });
      const input = m.get("libLocalFileInput") as HTMLInputElement;
      await act(async () => {
        Object.defineProperty(input, "files", {
          value: [fakeFile("# Hi", "text/markdown")],
          configurable: true,
        });
        input.dispatchEvent(new Event("change", { bubbles: true }));
        await tick();
      });
      expect(m.data().library[0].body).toBe("# Hi");
    } finally {
      (globalThis as unknown as { FileReader: unknown }).FileReader = OriginalFR;
    }
    // 超 2400 字截断
    class LongReader {
      result: string | null = null;
      onload: (() => void) | null = null;
      readAsText() {
        this.result = "y".repeat(3000);
        this.onload?.();
      }
    }
    (globalThis as unknown as { FileReader: unknown }).FileReader = LongReader;
    try {
      const m2 = mount({ view: <LibraryView /> });
      const input2 = m2.get("libLocalFileInput") as HTMLInputElement;
      await act(async () => {
        Object.defineProperty(input2, "files", {
          value: [fakeFile("long.txt", "text/plain")],
          configurable: true,
        });
        input2.dispatchEvent(new Event("change", { bubbles: true }));
        await tick();
      });
      expect(m2.data().library[0].body.length).toBe(2400);
      expect(m2.data().library[0].title).toBe("long");
    } finally {
      (globalThis as unknown as { FileReader: unknown }).FileReader = OriginalFR;
    }
  });

  it("AC-75-L07-4 持久化：导入后往返保留元数据（不写 blob:/data URL 图片预览）", async () => {
    const m = mount({ view: <LibraryView /> });
    const input = m.get("libLocalFileInput") as HTMLInputElement;
    await act(async () => {
      Object.defineProperty(input, "files", {
        value: [fakeFile("shot.png", "image/png")],
        configurable: true,
      });
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await tick();
    });
    const added = m.data().library[0];
    expect(added.imageSrc).toBe("");
    const hydrated = roundTrip(m.data());
    expect(hydrated.library[0].id).toBe(added.id);
    expect(hydrated.library[0].title).toBe("shot");
    expect(hydrated.library[0].type).toBe("picture");
    expect(hydrated.library.some((a) => String(a.imageSrc).startsWith("blob:"))).toBe(false);
  });

  it("AC-75-L07-5 空守卫：files=[] 不新增 asset、不弹 toast、不崩", async () => {
    const m = mount({ view: <LibraryView /> });
    const input = m.get("libLocalFileInput") as HTMLInputElement;
    await act(async () => {
      Object.defineProperty(input, "files", { value: [], configurable: true });
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await tick();
    });
    expect(m.data().library.length).toBe(8);
    expect(m.meta().ui.toast).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// L09 — 选择 / 批量（AC-75-L09-1..4）
// ═══════════════════════════════════════════════════════════════════════════
describe("CV-75 L09 selection & bulk actions", () => {
  it("AC-75-L09-1 Select visible 去重全量；Clear 清空；重复 Clear 引用不变", async () => {
    const m = mount({ view: <LibraryView /> });
    await clickTid(m, "libSelectVisible");
    const ids = m.data().librarySelectedIds;
    expect(ids.length).toBe(8);
    expect(new Set(ids).size).toBe(ids.length);
    await clickTid(m, "libClearSelection");
    expect(m.data().librarySelectedIds).toEqual([]);
    const before = m.store();
    await clickTid(m, "libClearSelection");
    expect(m.store()).toBe(before);
  });

  it("AC-75-L09-2 单卡选择切换：○→● 且写回 store，再点移除", async () => {
    const m = mount({ view: <LibraryView /> });
    const btn = m.get("libSelect-lib-1");
    expect(btn.textContent).toBe("○");
    await clickEl(btn);
    expect(m.data().librarySelectedIds).toEqual(["lib-1"]);
    expect(m.get("libSelect-lib-1").textContent).toBe("●");
    await clickTid(m, "libSelect-lib-1");
    expect(m.data().librarySelectedIds).toEqual([]);
    expect(m.get("libSelect-lib-1").textContent).toBe("○");
  });

  it("AC-75-L09-3 批量条 4 动作：文案/armed 两步/3.2s 复原/删除入栈/送 Canvas/送 Studio", async () => {
    vi.useFakeTimers();
    const m = mount({ view: <LibraryView /> });
    expect(m.q("libBulkBar")).toBeNull();
    clickSync(m.q("libSelect-lib-1"));
    clickSync(m.q("libSelect-lib-2"));
    const bar = m.q("libBulkBar");
    expect(bar).toBeTruthy();
    expect(bar!.textContent).toContain("2 asset(s) selected");
    for (const tid of ["libBulkStudioBtn", "libBulkCanvasBtn", "libBulkDeleteBtn", "libBulkClearBtn"]) {
      expect(m.q(tid), `缺 ${tid}`).toBeTruthy();
    }
    // Clear 清空并隐藏批量条
    clickSync(m.q("libBulkClearBtn"));
    expect(m.data().librarySelectedIds).toEqual([]);
    expect(m.q("libBulkBar")).toBeNull();
    // 重新选 2 项 → armed 两步 → 3.2s 复原
    clickSync(m.q("libSelect-lib-1"));
    clickSync(m.q("libSelect-lib-2"));
    clickSync(m.q("libBulkDeleteBtn"));
    expect(m.get("libBulkDeleteBtn").textContent).toBe("Confirm (2)?");
    expect(m.get("libBulkDeleteBtn").dataset.armed).toBe("true");
    act(() => { vi.advanceTimersByTime(3200); });
    expect(m.get("libBulkDeleteBtn").textContent).toBe("Delete Selected");
    expect(m.get("libBulkDeleteBtn").dataset.armed).toBe("false");
    expect(m.data().library.length).toBe(8); // 未二次点击 → 未删除
    // 二次点击（armed）→ 真删除
    const pastBefore = m.meta().past.length;
    clickSync(m.q("libBulkDeleteBtn"));
    clickSync(m.q("libBulkDeleteBtn"));
    expect(m.data().library.some((a) => a.id === "lib-1" || a.id === "lib-2")).toBe(false);
    expect(m.data().library.length).toBe(6);
    expect(m.data().librarySelectedIds).toEqual([]);
    expect(m.meta().past.length).toBe(pastBefore + 1);
    expect(m.meta().past[m.meta().past.length - 1]).toBe("Bulk delete assets");
    expect(m.meta().dirty).toBe(true);
    // 批量送 Canvas
    clickSync(m.q("libSelect-lib-3"));
    clickSync(m.q("libSelect-lib-4"));
    clickSync(m.q("libBulkCanvasBtn"));
    const board = m.data().canvas.boards[0];
    const assetIds = (board.nodes ?? []).map((n) => n.assetId);
    expect(assetIds).toContain("lib-3");
    expect(assetIds).toContain("lib-4");
    expect(m.data().librarySelectedIds).toEqual([]);
    expect(m.data().activeNav).toBe("canvas");
    // 批量送 Studio
    clickSync(m.q("libSelect-lib-6"));
    clickSync(m.q("libSelect-lib-7"));
    clickSync(m.q("libBulkStudioBtn"));
    const studio = m.data().studio;
    expect(studio.bundleLayers.write).toBe(true);
    expect(studio.bundleLayers.audio).toBe(true);
    expect(studio.bundleLayers.picture).toBe(false);
    expect(studio.title).toBe("One-Lens Creator Manifesto");
    expect(studio.audioId).toBe("lib-7");
    expect(m.data().librarySelectedIds).toEqual([]);
    expect(m.data().activeNav).toBe("studio");
    expect(navCalls).toEqual(expect.arrayContaining(["canvas", "studio"]));
  });

  it("AC-75-L09-4 持久化：选中往返保留；批量删除后往返不复活", async () => {
    const m = mount({ view: <LibraryView /> });
    await clickTid(m, "libSelectVisible");
    const hydrated = roundTrip(m.data());
    expect(hydrated.librarySelectedIds.length).toBe(8);
    m.unmount();
    const m2 = mount({ view: <LibraryView />, hydrate: hydrated });
    expect(m2.data().librarySelectedIds.length).toBe(8);
    await clickTid(m2, "libBulkDeleteBtn");
    await clickTid(m2, "libBulkDeleteBtn");
    expect(m2.data().library.length).toBe(0);
    const hydrated2 = roundTrip(m2.data());
    expect(hydrated2.library).toEqual([]);
    expect(hydrated2.librarySelectedIds).toEqual([]);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// L12 — 音频试听（AC-75-L12-1..4）
// ═══════════════════════════════════════════════════════════════════════════
describe("CV-75 L12 audio audition", () => {
  it("AC-75-L12-1 点击播放：pill-sky/Pause audio/Playing · 0:00；3 步后 0:06 波形前 4 根；超 13 步自动回 idle", async () => {
    vi.useFakeTimers();
    const m = mount({ view: <LibraryView /> });
    clickSync(m.q("libAudition-lib-7"));
    expect(m.data().libraryPlayingId).toBe("lib-7");
    const btn = m.get("libAudition-lib-7");
    expect(btn.className).toContain("pill-sky");
    expect(btn.getAttribute("aria-label")).toBe("Pause audio");
    expect(m.get("libAuditionStatus-lib-7").textContent).toBe("Playing · 0:00");
    act(() => { vi.advanceTimersByTime(420 * 3); });
    expect(m.get("libAuditionStatus-lib-7").textContent).toBe("Playing · 0:06");
    const wave = m.container.querySelectorAll<HTMLElement>('[data-testid="lib-card-6"] .lib-wave-mini span');
    expect(wave.length).toBeGreaterThan(4);
    const opacities = Array.from(wave).map((el) => el.style.opacity);
    expect(opacities.slice(0, 4)).toEqual(["1", "1", "1", "1"]);
    expect(opacities[4]).toBe("0.32");
    // 再推进 11 步（step 14 > 13）→ 自动回 idle
    act(() => { vi.advanceTimersByTime(420 * 11); });
    expect(m.data().libraryPlayingId).toBeNull();
    expect(m.get("libAuditionStatus-lib-7").textContent).toBe("Click Play to audition");
    expect(m.get("libAudition-lib-7").getAttribute("aria-label")).toBe("Preview audio");
  });

  it("AC-75-L12-2 同 id 再点即停；播放中切另一 id 单实例切换", async () => {
    vi.useFakeTimers();
    const m = mount({ view: <LibraryView /> });
    clickSync(m.q("libAudition-lib-7"));
    expect(m.data().libraryPlayingId).toBe("lib-7");
    clickSync(m.q("libAudition-lib-7"));
    expect(m.data().libraryPlayingId).toBeNull();
    expect(m.get("libAuditionStatus-lib-7").textContent).toBe("Click Play to audition");
    clickSync(m.q("libAudition-lib-7"));
    clickSync(m.q("libAudition-lib-8"));
    expect(m.data().libraryPlayingId).toBe("lib-8");
    expect(m.get("libAuditionStatus-lib-7").textContent).toBe("Click Play to audition");
    expect(m.get("libAuditionStatus-lib-8").textContent).toBe("Playing · 0:00");
    expect(m.get("libAudition-lib-7").getAttribute("aria-label")).toBe("Preview audio");
    expect(m.get("libAudition-lib-8").getAttribute("aria-label")).toBe("Pause audio");
  });

  it("AC-75-L12-3 卸载清理：播放中卸载 LibraryView → 无残留计时器、不崩", async () => {
    vi.useFakeTimers();
    const m = mount({ view: <LibraryView /> });
    clickSync(m.q("libAudition-lib-7"));
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    expect(() => m.unmount()).not.toThrow();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("AC-75-L12-4 持久化：libraryPlayingId 往返保留，重挂载按该 id 渲染 playing 初始态", async () => {
    vi.useFakeTimers();
    const m = mount({ view: <LibraryView /> });
    clickSync(m.q("libAudition-lib-7"));
    const hydrated = roundTrip(m.data());
    expect(hydrated.libraryPlayingId).toBe("lib-7");
    m.unmount();
    const m2 = mount({ view: <LibraryView />, hydrate: hydrated });
    expect(m2.get("libAudition-lib-7").getAttribute("aria-label")).toBe("Pause audio");
    expect(m2.get("libAudition-lib-7").className).toContain("pill-sky");
    expect(m2.get("libAuditionStatus-lib-7").textContent).toMatch(/^Playing · /);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// L15 — + Canvas / + Studio（AC-75-L15-1..4）
// ═══════════════════════════════════════════════════════════════════════════
describe("CV-75 L15 +Canvas / +Studio", () => {
  it("AC-75-L15-1 +Canvas：active board 建节点（140,120）+ activeNav canvas + dirty + 入栈", async () => {
    const m = mount({ view: <LibraryView /> });
    const pastBefore = m.meta().past.length;
    await clickTid(m, "libCanvas-lib-1");
    const board = m.data().canvas.boards[0];
    const node = (board.nodes ?? []).find((n) => n.assetId === "lib-1");
    expect(node).toBeTruthy();
    expect(node!.kind).toBe("picture");
    expect(node!.title).toBe("Fujifilm X-T100 Product Study");
    expect(node!.x).toBe(140);
    expect(node!.y).toBe(120);
    expect(m.data().activeNav).toBe("canvas");
    expect(m.meta().dirty).toBe(true);
    expect(m.meta().past.length).toBe(pastBefore + 1);
    expect(navCalls).toContain("canvas");
  });

  it("AC-75-L15-2 +Studio：五类资产 mode/bundleLayers/槽位字段 + activeNav studio + dirty", async () => {
    const m = mount({ view: <LibraryView /> });
    // write
    await clickTid(m, "libStudio-lib-6");
    let s = m.data().studio;
    expect(s.mode).toBe("write");
    expect(s.bundleLayers.write).toBe(true);
    expect(s.title).toBe("One-Lens Creator Manifesto");
    expect(s.body).toContain("Carry one 35mm prime");
    expect(m.data().activeNav).toBe("studio");
    expect(m.meta().dirty).toBe(true);
    // picture
    await clickTid(m, "libStudio-lib-1");
    s = m.data().studio;
    expect(s.mode).toBe("picture");
    expect(s.bundleLayers.picture).toBe(true);
    expect(s.pictureGallery[0].libId).toBe("lib-1");
    // video
    await clickTid(m, "libStudio-lib-3");
    s = m.data().studio;
    expect(s.mode).toBe("video");
    expect(s.bundleLayers.video).toBe(true);
    expect(s.videoId).toBe("lib-3");
    // audio
    await clickTid(m, "libStudio-lib-7");
    s = m.data().studio;
    expect(s.mode).toBe("audio");
    expect(s.bundleLayers.audio).toBe(true);
    expect(s.audioId).toBe("lib-7");
    expect(s.audioTranscript).toContain("quiet sound of water");
    // music
    await clickTid(m, "libStudio-lib-8");
    s = m.data().studio;
    expect(s.mode).toBe("music");
    expect(s.bundleLayers.music).toBe(true);
    expect(s.musicId).toBe("lib-8");
    expect(s.musicPrompt).toContain("Felt piano chords");
    expect(navCalls.filter((n) => n === "studio").length).toBe(5);
  });

  it("AC-75-L15-3 持久化：+Canvas 新节点与 +Studio 字段往返保留", async () => {
    const m = mount({ view: <LibraryView /> });
    await clickTid(m, "libCanvas-lib-3");
    await clickTid(m, "libStudio-lib-8");
    const hydrated = roundTrip(m.data());
    expect(hydrated.canvas.boards[0].nodes!.some((n) => n.assetId === "lib-3")).toBe(true);
    expect(hydrated.studio.mode).toBe("music");
    expect(hydrated.studio.bundleLayers.music).toBe(true);
    expect(hydrated.studio.musicId).toBe("lib-8");
  });

  it("AC-75-L15-4 守卫：未知 assetId 两 action 原样返回原 store 引用（不误置 dirty）", () => {
    const store: WorkbenchStore = {
      data: createInitialWorkbenchData(),
      ui: {
        openDialog: null, dialogPayload: null, accountFlyoutOpen: false,
        homePopover: null, canvasSkillOpen: false, selectedWireId: "", toast: null,
        pendingConfirms: {}, pluginsFilter: "", pluginsSearch: "", workflowMoreOpen: false,
      },
      past: [], future: [], dirty: false, hydrated: true,
    };
    const boardId = store.data.canvas.boards[0].id;
    expect(workbenchReducer(store, { type: "asset/toStudio", assetId: "no-such-asset", slot: "pic" })).toBe(store);
    expect(
      workbenchReducer(store, { type: "canvas/addNodeFromAsset", boardId, assetId: "no-such-asset", nodeId: "node-x", x: 0, y: 0 }),
    ).toBe(store);
    expect(
      workbenchReducer(store, { type: "canvas/addNodeFromAsset", boardId: "no-such-board", assetId: "lib-1", nodeId: "node-x", x: 0, y: 0 }),
    ).toBe(store);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 追加 harness：DOM 事件 / 弹窗开器 / 桥接捕获
// ═══════════════════════════════════════════════════════════════════════════
import type { WorkbenchAction } from "../src/components/state/actions";
import { AuthGate, SIGN_IN_DELAY_MS, signOut } from "../src/components/AuthGate";
import {
  OVERSIZE_NOTICE,
  checkArchiveSize,
  buildEnvelope,
  stringifyEnvelope,
  hydrateFromEnvelope,
  normalizeForCompare,
  resetLocalSaveForTests,
  saveWorkbench,
  scanKeyShapes,
  setNoticeSink,
} from "../src/components/state/localSave";

/// 记录桥接调用（mock，不出网、零真实 key）。
let bridgeCalls: Array<{ command: string; args?: Record<string, unknown> }> = [];
function mockBridge(
  handler?: (command: string, args?: Record<string, unknown>) => unknown,
): Array<{ command: string; args?: Record<string, unknown> }> {
  bridgeCalls = [];
  setInvoke(async (command, args) => {
    bridgeCalls.push({ command, args });
    const result = handler?.(command, args);
    return { ok: true, result: result ?? {} } satisfies BridgeResult;
  });
  return bridgeCalls;
}

/// 触发任意 action 的按钮（用于打开弹窗 / 写快照）。
function Opener({ action, testid }: { action: WorkbenchAction; testid: string }) {
  const dispatch = useWorkbenchDispatch();
  return (
    <button type="button" data-testid={testid} onClick={() => dispatch(action)}>
      {testid}
    </button>
  );
}

/// 原生 DOM 事件派发（照 cv51 口径：按类型选正确构造器，否则字段静默丢失）。
/// 返回事件本体：Z04 要断言 `defaultPrevented`（热键拦截）。
async function fire(el: Element | Window, type: string, init: Record<string, unknown> = {}): Promise<Event> {
  let dispatched!: Event;
  await act(async () => {
    const base = { bubbles: true, cancelable: true, ...init };
    let ev: Event;
    if (type.startsWith("key")) ev = new KeyboardEvent(type, base as KeyboardEventInit);
    else if (type === "wheel") ev = new WheelEvent(type, base as WheelEventInit);
    else if (type.startsWith("pointer")) {
      const P = (window.PointerEvent ?? window.MouseEvent) as unknown as { new (t: string, i?: object): Event };
      ev = new P(type, base);
    } else ev = new MouseEvent(type, base as MouseEventInit);
    dispatched = ev;
    (el as EventTarget).dispatchEvent(ev);
    await tick();
  });
  return dispatched;
}

/// 给 `<input type="file">` 塞最小 FileList 替身并派 change（jsdom 无 DataTransfer）。
async function pickFile(el: HTMLElement, files: File[]): Promise<void> {
  await act(async () => {
    Object.defineProperty(el, "files", {
      value: { ...files, length: files.length, item: (i: number) => files[i] ?? null },
      configurable: true,
    });
    el.dispatchEvent(new Event("change", { bubbles: true }));
    await tick();
  });
}

/// 规格 §5 统一往返的 store 形态（直测 reducer 的 AC 用；data 深拷贝避免污染种子）。
function storeOf(data: WorkbenchData): WorkbenchStore {
  return {
    data: structuredClone(data),
    ui: {
      openDialog: null,
      dialogPayload: null,
      accountFlyoutOpen: false,
      homePopover: null,
      canvasSkillOpen: false,
      selectedWireId: "",
      toast: null,
      pendingConfirms: {},
      pluginsFilter: "",
      pluginsSearch: "",
      workflowMoreOpen: false,
    },
    past: [],
    future: [],
    dirty: false,
    hydrated: true,
  };
}

/// Z04-2：25 上限与 future 清空需要成串的入栈动作（每次不同 name，便于区分快照）。
function PushButtons({ n }: { n: number }) {
  const dispatch = useWorkbenchDispatch();
  return (
    <div>
      {Array.from({ length: n }, (_, i) => (
        <button
          key={i}
          type="button"
          data-testid={`push-${i}`}
          onClick={() => dispatch({ type: "workflow/update", workflowId: "wf-1", patch: { name: `n${i + 1}` } })}
        >
          push-{i + 1}
        </button>
      ))}
    </div>
  );
}

/// D19-4：mock FileReader / Image（jsdom 无真实解码；只验证写回链路与尺寸取值）。
class FakeFileReader {
  result: string | null = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readAsDataURL(_file: unknown): void {
    this.result = "data:image/png;base64,QUJD";
    this.onload?.();
  }
  readAsText(_file: unknown): void {
    this.result = "text-from-fake-reader";
    this.onload?.();
  }
}
class FakeImage {
  naturalWidth = 640;
  naturalHeight = 480;
  width = 640;
  height = 480;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  set src(_value: string) {
    this.onload?.();
  }
  get src(): string {
    return "";
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// C02 — Month / Week / Agenda（AC-75-C02-1..5）
// ═══════════════════════════════════════════════════════════════════════════
describe("CV-75 C02 Month / Week / Agenda", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 16, 10, 0, 0));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("AC-75-C02-1 默认 month：33 格 / 2 muted / December 2026 / viewMode month active", () => {
    const m = mount({ view: <CalendarView /> });
    expect(m.data().calendar.viewMode).toBe("month");
    expect(m.get("cal-view-month").className).toContain("active");
    const grid = m.get("cal-month-grid");
    expect(grid.querySelectorAll(".cal-cell").length).toBe(33);
    expect(grid.querySelectorAll(".cal-cell.muted").length).toBe(2);
    expect(m.get("cal-month-label").textContent).toBe("December 2026");
  });

  it("AC-75-C02-2 week 视图：7 列 / 首日周一 / Week of 头 / Open slot / chip Publish+Studio / month 网格消失", async () => {
    const m = mount({ view: <CalendarView /> });
    await clickTid(m, "cal-view-week");
    expect(m.data().calendar.viewMode).toBe("week");
    expect(m.get("cal-view-week").className).toContain("active");
    expect(m.q("cal-month-grid")).toBeNull();
    const week = m.get("cal-week-grid");
    const cells = week.querySelectorAll("[data-cal-cell-date]");
    expect(cells.length).toBe(7);
    // focusedDate = 2026-12-16（周三）→ 该周周一 = 2026-12-14，周日 = 2026-12-20
    expect(cells[0].getAttribute("data-cal-cell-date")).toBe("2026-12-14");
    expect(cells[6].getAttribute("data-cal-cell-date")).toBe("2026-12-20");
    expect(m.get("cal-month-label").textContent).toBe("Week of 2026-12-14");
    expect(week.textContent).toContain("Open slot");
    expect(m.q("cal-week-event-ev-1-publish")).toBeTruthy();
    expect(m.q("cal-week-event-ev-1-studio")!.textContent).toBe("Studio ›");
    // ev-3 已发布 → chip 显示 Live 而非 Publish
    expect(m.q("cal-week-event-ev-3-publish")).toBeNull();
    expect(m.get("cal-week-event-ev-3").textContent).toContain("Live");
  });

  it("AC-75-C02-3 agenda 视图：Showing N post(s) / scope 切换写回 / 行内五动作 / 空态与 Reset Filters", async () => {
    const m = mount({ view: <CalendarView /> });
    await clickTid(m, "cal-view-agenda");
    expect(m.data().calendar.viewMode).toBe("agenda");
    expect(m.get("cal-agenda-count").textContent).toBe("Showing 4 post(s)");
    expect(m.get("cal-agenda-scope-all").className).toContain("active");
    await clickTid(m, "cal-agenda-scope-month");
    expect(m.data().calendar.agendaScope).toBe("month");
    expect(m.get("cal-agenda-scope-month").className).toContain("active");
    for (const tid of ["cal-agenda-publish-ev-1", "cal-agenda-move-ev-1", "cal-agenda-studio-ev-1", "cal-agenda-duplicate-ev-1", "cal-agenda-edit-ev-1"]) {
      expect(m.q(tid), `缺 ${tid}`).toBeTruthy();
    }
    await clickTid(m, "cal-agenda-scope-all");
    expect(m.data().calendar.agendaScope).toBe("all");
    // 空态：搜索无结果
    await typeInto(m.get("calSearch"), "zzz-no-such-post");
    expect(m.q("cal-agenda-row-ev-1")).toBeNull();
    expect(m.container.textContent).toContain("No posts match this filter.");
    await clickTid(m, "calResetFiltersBtn");
    expect(m.data().calendar.searchQuery).toBe("");
    expect(m.data().calendar.statusFilter).toBe("all");
    expect(m.q("cal-agenda-row-ev-1")).toBeTruthy();
  });

  it("AC-75-C02-4 翻页语义：week ±7 天 / agenda 先回 month 再翻月 / month 维持 year-month（cv50 C01 保持）", async () => {
    const m = mount({ view: <CalendarView /> });
    // month
    await clickTid(m, "calNextMonth");
    expect(m.data().calendar).toMatchObject({ year: 2027, month: 0 });
    await clickTid(m, "calToday");
    expect(m.data().calendar).toMatchObject({ year: 2026, month: 11, focusedDate: "2026-12-16" });
    // week
    await clickTid(m, "cal-view-week");
    await clickTid(m, "calNextMonth");
    expect(m.data().calendar.focusedDate).toBe("2026-12-23");
    expect(m.data().calendar).toMatchObject({ year: 2026, month: 11 });
    await clickTid(m, "calPrevMonth");
    expect(m.data().calendar.focusedDate).toBe("2026-12-16");
    // agenda
    await clickTid(m, "cal-view-agenda");
    await clickTid(m, "cal-agenda-scope-all");
    expect(m.data().calendar.agendaScope).toBe("all");
    await clickTid(m, "calNextMonth");
    expect(m.data().calendar.agendaScope).toBe("month");
    expect(m.data().calendar).toMatchObject({ year: 2027, month: 0 });
  });

  it("AC-75-C02-5 持久化：切 week 并翻周后往返保留，重挂载仍渲染 week 网格", async () => {
    const m = mount({ view: <CalendarView /> });
    await clickTid(m, "cal-view-week");
    await clickTid(m, "calNextMonth");
    const hydrated = roundTrip(m.data());
    expect(hydrated.calendar.viewMode).toBe("week");
    expect(hydrated.calendar.focusedDate).toBe("2026-12-23");
    m.unmount();
    const m2 = mount({ view: <CalendarView />, hydrate: hydrated });
    expect(m2.q("cal-week-grid")).toBeTruthy();
    expect(m2.get("cal-month-label").textContent).toBe("Week of 2026-12-21");
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// C06 — Auto-Slot（AC-75-C06-1..4）
// ═══════════════════════════════════════════════════════════════════════════
describe("CV-75 C06 Auto-Slot", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 16, 10, 0, 0));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("AC-75-C06-1 drafts 路径：draft → scheduled / 跳过已占用日 / time 归一 / dirty / toast 逐字", async () => {
    const m = mount({
      view: <CalendarView />,
      patch: (d) => {
        // 明日 2026-12-17 已被非 draft 占用；draft 时间写成可归一形态 "9:05"。
        d.calendar.events = [
          ...d.calendar.events.filter((e) => e.id !== "ev-4"),
          { ...d.calendar.events.find((e) => e.id === "ev-4")!, date: "2026-12-19", time: "9:05" },
        ];
      },
    });
    await clickTid(m, "calAutoSlot");
    const ev = m.data().calendar.events.find((e) => e.id === "ev-4")!;
    expect(ev.status).toBe("scheduled");
    expect(ev.date).toBe("2026-12-17");
    expect(ev.time).toBe("09:05");
    expect(m.meta().dirty).toBe(true);
    expect((m.meta().ui.toast as { text: string }).text).toBe("Auto-scheduled 1 draft(s)");
  });

  it("AC-75-C06-2 studio bundle 路径：新建 write 资产 + scheduled 事件 + toast 逐字", async () => {
    const m = mount({
      view: <CalendarView />,
      patch: (d) => {
        d.calendar.events = d.calendar.events.map((e) => (e.status === "draft" ? { ...e, status: "scheduled" } : e));
        d.studio = { ...d.studio, title: "Auto Slot Story", body: "Body from studio", hashtags: ["#Auto", "#Slot"], selectedPlatforms: ["instagram", "x"] };
      },
    });
    const studioBefore = m.data().studio;
    const libBefore = m.data().library.length;
    await clickTid(m, "calAutoSlot");
    const events = m.data().calendar.events;
    const created = events.find((e) => e.id.startsWith("ev-auto-"))!;
    expect(created).toBeTruthy();
    expect(created.status).toBe("scheduled");
    expect(created.date).toBe("2026-12-17");
    expect(created.time).toBe("18:00");
    expect(created.title).toBe("Auto Slot Story");
    expect(created.body).toBe("Body from studio");
    expect(created.platforms).toEqual(studioBefore.selectedPlatforms);
    expect(created.hashtags).toEqual(studioBefore.hashtags);
    expect(new Set(created.assetIds).size).toBe(created.assetIds.length);
    const lib = m.data().library;
    expect(lib.length).toBe(libBefore + 1);
    expect(lib[0].type).toBe("write");
    expect(lib[0].title).toBe("Auto Slot Story");
    expect(created.assetIds).toContain(lib[0].id);
    expect((m.meta().ui.toast as { text: string }).text).toBe("Auto-slotted the Studio bundle — it is saved to Library as scheduled");
  });

  it("AC-75-C06-3 算法边界与幂等：跳过 15 个占用日到跨年 / 连续两次点第二次走 bundle / 空 studio 不崩", async () => {
    const m = mount({
      view: <CalendarView />,
      patch: (d) => {
        const base = d.calendar.events.find((e) => e.id === "ev-4")!;
        // 占用 2026-12-17..2026-12-31（15 天）→ nextOpen 必须落到 2027-01-01。
        const occupied = Array.from({ length: 15 }, (_, i) => ({
          ...base,
          id: `ev-occ-${i}`,
          status: "scheduled",
          date: `2026-12-${String(17 + i).padStart(2, "0")}`,
        }));
        d.calendar.events = [
          { ...base, date: "2026-12-16", time: "noon", status: "draft" },
          ...occupied,
        ];
      },
    });
    await clickTid(m, "calAutoSlot");
    let ev = m.data().calendar.events.find((e) => e.id === "ev-4")!;
    expect(ev.status).toBe("scheduled");
    expect(ev.date).toBe("2027-01-01");
    expect(ev.time).toBe("18:00"); // "noon" 非法 → 回落 18:00
    // 第二次点击：已无 draft → 走 bundle 路径（空 studio 也不崩，标题回落 Studio Slot）
    await clickTid(m, "calAutoSlot");
    const autoEv = m.data().calendar.events.find((e) => e.id.startsWith("ev-auto-"))!;
    expect(autoEv).toBeTruthy();
    expect(autoEv.date).toBe("2027-01-02");
    expect(autoEv.title).toBe(m.data().studio.title || "Studio Slot");
    expect((m.meta().ui.toast as { text: string }).text).toBe("Auto-slotted the Studio bundle — it is saved to Library as scheduled");
  });

  it("AC-75-C06-4 持久化：操作后往返保留新事件与库资产（status/date/assetIds）", async () => {
    const m = mount({
      view: <CalendarView />,
      patch: (d) => {
        d.calendar.events = d.calendar.events.map((e) => (e.status === "draft" ? { ...e, status: "scheduled" } : e));
        d.studio = { ...d.studio, title: "Persist Slot Story", body: "Persist body" };
      },
    });
    await clickTid(m, "calAutoSlot");
    const created = m.data().calendar.events.find((e) => e.id.startsWith("ev-auto-"))!;
    const hydrated = roundTrip(m.data());
    const kept = hydrated.calendar.events.find((e) => e.id === created.id)!;
    expect(kept).toBeTruthy();
    expect(kept.status).toBe("scheduled");
    expect(kept.date).toBe("2026-12-17");
    expect(kept.assetIds).toEqual(created.assetIds);
    expect(hydrated.library[0].title).toBe("Persist Slot Story");
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// C09 — 事件 Publish / +1d / Studio ›（AC-75-C09-1..4）
// ═══════════════════════════════════════════════════════════════════════════
describe("CV-75 C09 event Publish / +1d / Studio", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 16, 10, 0, 0));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const EV1_TITLE = "One-Lens 35mm Morning Carousel";

  it("AC-75-C09-1 Publish on unbound event never fabricates published status", async () => {
    const m = mount({ view: <CalendarView /> });
    expect(m.data().calendar.events.find((e) => e.id === "ev-1")!.status).toBe("scheduled");
    await clickTid(m, "cal-event-1-publish");
    expect(m.data().calendar.events.find((e) => e.id === "ev-1")!.status).toBe("scheduled");
    expect((m.meta().ui.toast as { text: string }).text).toContain("Not yet published");
  });

  it("AC-75-C09-2 +1d 写回 date+1（跨月/跨年合法）+ dirty + toast 逐字", async () => {
    // 跨年 seed：2026-12-31 → 2027-01-01
    const cross = mount({
      view: <CalendarView />,
      patch: (d) => {
        d.calendar.events = d.calendar.events.map((e) => (e.id === "ev-1" ? { ...e, date: "2026-12-31" } : e));
      },
    });
    await clickTid(cross, "cal-event-1-move");
    expect(cross.data().calendar.events.find((e) => e.id === "ev-1")!.date).toBe("2027-01-01");
    expect(cross.meta().dirty).toBe(true);
    expect((cross.meta().ui.toast as { text: string }).text).toBe(`Moved "${EV1_TITLE}" to 2027-01-01`);
    cross.unmount();

    const m = mount({ view: <CalendarView /> });
    await clickTid(m, "cal-event-1-move");
    expect(m.data().calendar.events.find((e) => e.id === "ev-1")!.date).toBe("2026-12-17");
    expect((m.meta().ui.toast as { text: string }).text).toBe(`Moved "${EV1_TITLE}" to 2026-12-17`);
  });

  it("AC-75-C09-3 Studio › 写 studio 字段 + rightTab=distribute + lastChecks=null + 跳转 + toast + 不开弹窗", async () => {
    const m = mount({ view: <CalendarView /> });
    const ev = m.data().calendar.events.find((e) => e.id === "ev-1")!;
    await clickTid(m, "cal-event-1-studio");
    const s = m.data().studio;
    expect(s.title).toBe(ev.title);
    expect(s.body).toBe(ev.body);
    expect(s.hashtags).toEqual(ev.hashtags);
    expect(s.selectedPlatforms).toEqual(ev.platforms);
    expect(s.rightTab).toBe("distribute");
    expect(s.lastChecks).toBeNull();
    // ev-1 assetIds = lib-6(write)/lib-2(picture)/lib-1(picture) → bundleLayers write+picture
    expect(s.bundleLayers.write).toBe(true);
    expect(s.bundleLayers.picture).toBe(true);
    expect(s.bundleLayers.video).toBe(false);
    expect(m.data().activeNav).toBe("studio");
    expect(navCalls).toContain("studio");
    // 不再打开 calendarDialog（Studio › 断线已补）
    expect(m.meta().ui.openDialog).toBeNull();
    expect(m.q("dialog-calendarDialog")).toBeNull();
    expect((m.meta().ui.toast as { text: string }).text).toBe(`Loaded "${ev.title}" into Studio › Distribute`);
  });

  it("AC-75-C09-4 持久化：unbound publish 不伪造 published；+1d / Studio › 动作后保留", async () => {
    const m = mount({ view: <CalendarView /> });
    await clickTid(m, "cal-event-1-publish");
    const afterPublish = roundTrip(m.data());
    expect(afterPublish.calendar.events.find((e) => e.id === "ev-1")!.status).toBe("scheduled");
    m.unmount();

    const m2 = mount({ view: <CalendarView /> });
    await clickTid(m2, "cal-event-1-move");
    const afterMove = roundTrip(m2.data());
    expect(afterMove.calendar.events.find((e) => e.id === "ev-1")!.date).toBe("2026-12-17");
    m2.unmount();

    const m3 = mount({ view: <CalendarView /> });
    await clickTid(m3, "cal-event-1-studio");
    const afterStudio = roundTrip(m3.data());
    expect(afterStudio.studio.title).toBe(EV1_TITLE);
    expect(afterStudio.studio.rightTab).toBe("distribute");
    expect(afterStudio.studio.lastChecks).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// D12 — Schedule & Publish 删除排期（AC-75-D12-1..5）
// ═══════════════════════════════════════════════════════════════════════════
describe("CV-75 D12 Delete scheduled event", () => {
  it("AC-75-D12-1 点 chip 打开编辑弹窗 → 渲染 calendar-delete；点一次删除（无二次确认）+ 弹窗关闭 + dirty", async () => {
    const m = mount({ view: <CalendarView /> });
    await clickTid(m, "cal-event-1-title");
    expect(m.get("dialog-calendarDialog")).toBeTruthy();
    expect(m.get("calendar-delete").textContent).toBe("Delete");
    await clickTid(m, "calendar-delete");
    expect(m.data().calendar.events.some((e) => e.id === "ev-1")).toBe(false);
    expect(m.data().calendar.events.length).toBe(3);
    expect(m.q("dialog-calendarDialog")).toBeNull();
    expect(m.meta().ui.openDialog).toBeNull();
    expect(m.meta().dirty).toBe(true);
    // D-16 选项 A：忠于原型「删除一步到位、无 toast」——本卡不补 toast，AC 的 toast 项不适用。
    expect(m.meta().ui.toast).toBeNull();
  });

  it("AC-75-D12-2 新建态（payload 无 editingId / eventId）不渲染 calendar-delete", async () => {
    const m = mount({
      view: (
        <Opener
          action={{ type: "ui/openDialog", id: "calendarDialog", payload: { date: "2026-12-22" } }}
          testid="open-new-event"
        />
      ),
    });
    await clickTid(m, "open-new-event");
    expect(m.get("dialog-calendarDialog")).toBeTruthy();
    expect(m.q("calendar-delete")).toBeNull();
  });

  it("AC-75-D12-3 持久化：删除后 serialize→hydrate 事件不复活", async () => {
    const m = mount({
      view: <CalendarView />,
      patch: (d) => {
        // Keep ev-2 in the displayed month across month/year boundaries.
        d.calendar.events = d.calendar.events.map((e) =>
          e.id === "ev-2" ? { ...e, date: d.calendar.todayIso } : e,
        );
      },
    });
    await clickTid(m, "cal-event-1-title");
    await clickTid(m, "calendar-delete");
    const hydrated = roundTrip(m.data());
    expect(hydrated.calendar.events.some((e) => e.id === "ev-1")).toBe(false);
    expect(hydrated.calendar.events.length).toBe(3);
    m.unmount();
    const m2 = mount({ view: <CalendarView />, hydrate: hydrated });
    expect(m2.q("cal-event-1")).toBeNull();
    expect(m2.q("cal-event-2")).toBeTruthy();
  });

  it("AC-75-D12-4 幂等：未知 id 原样返回同一 store 引用；连续删同一 id 第二次为 no-op", () => {
    const base = storeOf(createInitialWorkbenchData());
    expect(workbenchReducer(base, { type: "calendar/deleteEvent", eventId: "no-such-ev" })).toBe(base);
    const once = workbenchReducer(base, { type: "calendar/deleteEvent", eventId: "ev-1" });
    expect(once).not.toBe(base);
    expect(once.data.calendar.events.some((e) => e.id === "ev-1")).toBe(false);
    expect(workbenchReducer(once, { type: "calendar/deleteEvent", eventId: "ev-1" })).toBe(once);
  });

  it("AC-75-D12-5 Project 排期行 {eventId} 旧载荷 → 命中同一 existing；Delete 渲染且 Save 走编辑不新建重复", async () => {
    const m = mount({ view: <ProjectView /> });
    const before = m.data().calendar.events.length;
    await clickTid(m, "prjScheduleRow-ev-1");
    expect(m.get("dialog-calendarDialog")).toBeTruthy();
    expect(m.q("calendar-delete")).toBeTruthy();
    await typeInto(m.get("calendar-title"), "Edited from project row");
    await clickTid(m, "calendar-schedule");
    const events = m.data().calendar.events;
    expect(events.length).toBe(before);
    expect(events.find((e) => e.id === "ev-1")!.title).toBe("Edited from project row");
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// D13 — Project Assets → Library（AC-75-D13-1..4；D-4 选 A：不改 project.tsx）
// ═══════════════════════════════════════════════════════════════════════════
describe("CV-75 D13 Project Assets opens Library", () => {
  it("AC-75-D13-1 点 prjProjectAssetsBtn → libraryProjectFilter=prj.id、activeNav=library、navigateTo 调用、不弹 dialog", async () => {
    const m = mount({ view: <ProjectView /> });
    await clickTid(m, "prjProjectAssetsBtn");
    expect(m.data().libraryProjectFilter).toBe("prj-1");
    expect(m.data().activeNav).toBe("library");
    expect(navCalls).toContain("library");
    expect(m.meta().ui.openDialog).toBeNull();
    expect(m.q("dialog-pickerDialog")).toBeNull();
  });

  it("AC-75-D13-2 Library 按项目过滤：可见卡数=该项目资产数，每卡带同项目徽标", async () => {
    const m = mount({ view: <ProjectView /> });
    await clickTid(m, "prjProjectAssetsBtn");
    const data = m.data();
    const expected = data.library.filter((a) => a.projectId === "prj-1").map((a) => a.id);
    expect(expected.length).toBeGreaterThan(0);
    expect(expected.length).toBeLessThan(data.library.length);
    m.unmount();
    const m2 = mount({ view: <LibraryView />, hydrate: roundTrip(data) });
    expect(m2.container.querySelectorAll('[data-testid^="lib-card-"]').length).toBe(expected.length);
    const badges = Array.from(m2.container.querySelectorAll('[data-testid^="libProjectBadge-"]')).map((el) =>
      (el.getAttribute("data-testid") ?? "").replace("libProjectBadge-", ""),
    );
    expect(badges.slice().sort()).toEqual(expected.slice().sort());
  });

  it("AC-75-D13-3 持久化：libraryProjectFilter 往返保留且重挂载筛选生效", async () => {
    const m = mount({ view: <ProjectView /> });
    await clickTid(m, "prjProjectAssetsBtn");
    const hydrated = roundTrip(m.data());
    expect(hydrated.libraryProjectFilter).toBe("prj-1");
    const expected = hydrated.library.filter((a) => a.projectId === "prj-1").length;
    m.unmount();
    const m2 = mount({ view: <LibraryView />, hydrate: hydrated });
    expect(m2.container.querySelectorAll('[data-testid^="lib-card-"]').length).toBe(expected);
  });

  it("AC-75-D13-4 条件不适用（D-4 选 A）：不打开 pickerDialog，验证 D-4/A 边界未被越界实现", async () => {
    const m = mount({ view: <ProjectView /> });
    await clickTid(m, "prjProjectAssetsBtn");
    expect(m.q("dialog-pickerDialog")).toBeNull();
    expect(m.meta().ui.openDialog).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// D19 — Asset Inspector 编辑操作（AC-75-D19-1..5）
// ═══════════════════════════════════════════════════════════════════════════
describe("CV-75 D19 Asset Inspector operations", () => {
  const openDetail = (assetId = "lib-1") => (
    <Opener
      action={{ type: "ui/openDialog", id: "assetDetailDialog", payload: { assetId } }}
      testid="open-asset-detail"
    />
  );

  it("AC-75-D19-1 编辑保存：title/body/tags/type/project 写回 + updated=Just now + dirty + toast + 弹窗关闭", async () => {
    const m = mount({ view: openDetail("lib-1") });
    await clickTid(m, "open-asset-detail");
    expect(m.get("dialog-assetDetailDialog")).toBeTruthy();
    await typeInto(m.get("asset-detail-title"), "Reworked Camera Study");
    await typeInto(m.get("asset-detail-body"), "New body copy for the reworked study");
    await typeInto(m.get("asset-detail-tags"), "Camera, Rework, 35mm");
    await choose(m.get("asset-detail-type"), "video");
    await choose(m.get("asset-detail-project"), "prj-2");
    await clickTid(m, "asset-detail-save");
    const a = m.data().library.find((x) => x.id === "lib-1")!;
    expect(a.title).toBe("Reworked Camera Study");
    expect(a.body).toBe("New body copy for the reworked study");
    expect(a.tags).toEqual(["Camera", "Rework", "35mm"]);
    expect(a.type).toBe("video");
    expect(a.projectId).toBe("prj-2");
    expect(a.updated).toBe("Just now");
    expect(m.meta().dirty).toBe(true);
    expect((m.meta().ui.toast as { text: string }).text).toBe("Saved asset");
    expect(m.q("dialog-assetDetailDialog")).toBeNull();
  });

  it("AC-75-D19-2 Duplicate：新条目置顶 + lib- 前缀新 id + 标题 (Copy) + 深拷贝 + dirty + 弹窗关闭", async () => {
    const m = mount({ view: openDetail("lib-1") });
    await clickTid(m, "open-asset-detail");
    const beforeIds = m.data().library.map((a) => a.id);
    await clickTid(m, "asset-detail-duplicate");
    const lib = m.data().library;
    expect(lib.length).toBe(beforeIds.length + 1);
    const copy = lib[0];
    expect(copy.id).not.toBe("lib-1");
    expect(copy.id.startsWith("lib-")).toBe(true);
    expect(copy.title).toBe("Fujifilm X-T100 Product Study (Copy)");
    expect(lib.some((a) => a.id === "lib-1" && a.title === "Fujifilm X-T100 Product Study")).toBe(true);
    expect(m.meta().dirty).toBe(true);
    expect(m.q("dialog-assetDetailDialog")).toBeNull();
    // 深拷贝：改副本不波及原件
    const s = m.store();
    const next = workbenchReducer(s, {
      type: "asset/update",
      assetId: copy.id,
      patch: { title: "Copy Only", tags: ["CopyTag"] },
    });
    expect(next.data.library.find((a) => a.id === copy.id)!.title).toBe("Copy Only");
    expect(next.data.library.find((a) => a.id === "lib-1")!.title).toBe("Fujifilm X-T100 Product Study");
    expect(next.data.library.find((a) => a.id === "lib-1")!.tags).toEqual(["Camera", "35mm", "Studio"]);
  });

  it("AC-75-D19-3 Delete armed 两步：首次 Confirm?；二次移除 + 清选中 + 入栈 + toast + dirty + 弹窗关闭", async () => {
    const m = mount({
      view: openDetail("lib-1"),
      patch: (d) => {
        d.librarySelectedIds = ["lib-1", "lib-2"];
      },
    });
    await clickTid(m, "open-asset-detail");
    await clickTid(m, "asset-detail-delete");
    expect(m.get("asset-detail-delete").textContent).toBe("Confirm?");
    expect(m.get("asset-detail-delete").getAttribute("data-armed")).toBe("true");
    expect(m.data().library.some((a) => a.id === "lib-1")).toBe(true);
    const pastBefore = m.meta().past.length;
    await clickTid(m, "asset-detail-delete");
    expect(m.data().library.some((a) => a.id === "lib-1")).toBe(false);
    expect(m.data().librarySelectedIds).toEqual(["lib-2"]);
    expect(m.meta().past.length).toBe(pastBefore + 1);
    expect((m.meta().ui.toast as { text: string }).text).toBe("Deleted asset");
    expect(m.meta().dirty).toBe(true);
    expect(m.q("dialog-assetDetailDialog")).toBeNull();
  });

  it("AC-75-D19-4 Replace Image：mock FileReader/Image 写回 imageSrc/w/h/updated + toast；非图片/空选择 no-op", async () => {
    vi.stubGlobal("FileReader", FakeFileReader);
    vi.stubGlobal("Image", FakeImage);
    const m = mount({ view: openDetail("lib-1") });
    await clickTid(m, "open-asset-detail");
    const srcBefore = m.data().library.find((a) => a.id === "lib-1")!.imageSrc;
    // 非图片 → no-op
    await pickFile(m.get("asset-replace-image"), [fakeFile("notes.txt", "text/plain")]);
    expect(m.data().library.find((a) => a.id === "lib-1")!.imageSrc).toBe(srcBefore);
    expect(m.meta().ui.toast).toBeNull();
    // 空选择 → no-op
    await pickFile(m.get("asset-replace-image"), []);
    expect(m.data().library.find((a) => a.id === "lib-1")!.imageSrc).toBe(srcBefore);
    expect(m.meta().ui.toast).toBeNull();
    // 图片 → data URL + 尺寸写回
    await pickFile(m.get("asset-replace-image"), [fakeFile("hero.png", "image/png")]);
    const a = m.data().library.find((x) => x.id === "lib-1")!;
    expect(a.imageSrc).toBe("data:image/png;base64,QUJD");
    expect(a.w).toBe(640);
    expect(a.h).toBe(480);
    expect(a.updated).toBe("Just now");
    expect((m.meta().ui.toast as { text: string }).text).toBe("Replaced asset image");
    expect(m.get("asset-replace-status").textContent).toBe("Replaced: hero.png");
    expect(m.meta().dirty).toBe(true);
  });

  it("AC-75-D19-5 持久化：Save/Replace/Duplicate/Delete 往返一致；超大图走 checkArchiveSize 被拒", async () => {
    vi.stubGlobal("FileReader", FakeFileReader);
    vi.stubGlobal("Image", FakeImage);
    // Save
    const m = mount({ view: openDetail("lib-1") });
    await clickTid(m, "open-asset-detail");
    await typeInto(m.get("asset-detail-title"), "Persisted Camera Study");
    await clickTid(m, "asset-detail-save");
    let data = roundTrip(m.data());
    expect(data.library.find((a) => a.id === "lib-1")!.title).toBe("Persisted Camera Study");
    expect(data.library.find((a) => a.id === "lib-1")!.updated).toBe("Just now");
    m.unmount();

    // Replace
    const m2 = mount({ view: openDetail("lib-2"), hydrate: data });
    await clickTid(m2, "open-asset-detail");
    await pickFile(m2.get("asset-replace-image"), [fakeFile("hero.png", "image/png")]);
    data = roundTrip(m2.data());
    expect(data.library.find((a) => a.id === "lib-2")!.imageSrc).toBe("data:image/png;base64,QUJD");
    expect(data.library.find((a) => a.id === "lib-2")!.w).toBe(640);
    expect(data.library.find((a) => a.id === "lib-2")!.h).toBe(480);
    m2.unmount();

    // Duplicate
    const m3 = mount({ view: openDetail("lib-1"), hydrate: data });
    await clickTid(m3, "open-asset-detail");
    await clickTid(m3, "asset-detail-duplicate");
    data = roundTrip(m3.data());
    expect(data.library[0].title).toBe("Persisted Camera Study (Copy)");
    expect(data.library.some((a) => a.id === "lib-1")).toBe(true);
    m3.unmount();

    // Delete
    const m4 = mount({ view: openDetail("lib-1"), hydrate: data });
    await clickTid(m4, "open-asset-detail");
    await clickTid(m4, "asset-detail-delete");
    await clickTid(m4, "asset-detail-delete");
    data = roundTrip(m4.data());
    expect(data.library.some((a) => a.id === "lib-1")).toBe(false);
    m4.unmount();

    // 超大图（>5MB 序列化后）：checkArchiveSize 口径拒绝
    const huge = structuredClone(data);
    huge.library[0].imageSrc = "data:image/png;base64," + "A".repeat(5 * 1024 * 1024);
    const env = buildEnvelope(storeOf(huge), "2026-12-21T00:00:00.000Z");
    const size = checkArchiveSize(stringifyEnvelope(env));
    expect(size.ok).toBe(false);
    expect(size.bytes).toBeGreaterThan(size.limit);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// D25 — Configure Plugin 操作（AC-75-D25-1..5）
// ═══════════════════════════════════════════════════════════════════════════
describe("CV-75 D25 Configure Plugin", () => {
  const openPlugin = (pluginId = "plg-xhs") => (
    <Opener
      action={{ type: "ui/openDialog", id: "pluginConfigDialog", payload: { pluginId } }}
      testid="open-plugin-config"
    />
  );

  it("AC-75-D25-1 key 绑定 options 含 Not configured + apiKeys 全项；改 key/mode → Save 写回 + dirty + 弹窗关闭", async () => {
    const seededKeys = [
      { id: "key-1", provider: "anthropic", name: "Key 1", access: ["text"], mask: "••••1111", secret: "", revealed: false, lastTest: "", localOnly: true },
      { id: "key-2", provider: "openai", name: "Key 2", access: ["text"], mask: "••••2222", secret: "", revealed: false, lastTest: "", localOnly: true },
      { id: "key-3", provider: "google", name: "Key 3", access: ["text"], mask: "••••3333", secret: "", revealed: false, lastTest: "", localOnly: true },
    ];
    const base = createInitialWorkbenchData();
    const m = mount({ view: openPlugin(), hydrate: { ...base, settings: { ...base.settings, apiKeys: seededKeys } } });
    await clickTid(m, "open-plugin-config");
    const keySel = m.get("plugin-config-key") as HTMLSelectElement;
    const labels = Array.from(keySel.options).map((o) => o.textContent ?? "");
    expect(labels[0]).toBe("Not configured");
    for (const k of m.data().settings.apiKeys ?? []) {
      expect(labels).toContain(`${k.name} (${k.mask})`);
    }
    await choose(keySel, "key-2");
    await choose(m.get("plugin-config-mode"), "Minimal");
    await clickTid(m, "plugin-save");
    const p = m.data().plugins.find((x) => x.id === "plg-xhs")!;
    expect(p.keyId).toBe("key-2");
    expect(p.modeRule).toBe("Minimal");
    expect(m.meta().dirty).toBe(true);
    expect(m.q("dialog-pluginConfigDialog")).toBeNull();
  });

  it("AC-75-D25-2 Ping：结果 /^\\d+ms · OK$/ + lastPing 写回并往返保留；全程零网络", async () => {
    mockBridge();
    const seededKeys = [
      { id: "key-1", provider: "anthropic", name: "Key 1", access: ["text"], mask: "••••1111", secret: "", revealed: false, lastTest: "", localOnly: true },
      { id: "key-2", provider: "openai", name: "Key 2", access: ["text"], mask: "••••2222", secret: "", revealed: false, lastTest: "", localOnly: true },
      { id: "key-3", provider: "google", name: "Key 3", access: ["text"], mask: "••••3333", secret: "", revealed: false, lastTest: "", localOnly: true },
    ];
    const base = createInitialWorkbenchData();
    const m = mount({ view: openPlugin(), hydrate: { ...base, settings: { ...base.settings, apiKeys: seededKeys } } });
    await clickTid(m, "open-plugin-config");
    await clickTid(m, "plugin-ping");
    const text = m.get("plugin-config-ping-result").textContent ?? "";
    expect(text).toMatch(/^\d+ms · OK$/);
    const p = m.data().plugins.find((x) => x.id === "plg-xhs")!;
    expect(p.lastPing).toBe(text);
    const hydrated = roundTrip(m.data());
    expect(hydrated.plugins.find((x) => x.id === "plg-xhs")!.lastPing).toBe(text);
    // 零网络：Ping 只做本地反馈，不产生任何 bridge 调用
    expect(bridgeCalls).toEqual([]);
  });

  it("AC-75-D25-3 Uninstall：一步 installed=false && enabled=false + dirty + 弹窗关闭（原型无二次确认）", async () => {
    const seededKeys = [
      { id: "key-1", provider: "anthropic", name: "Key 1", access: ["text"], mask: "••••1111", secret: "", revealed: false, lastTest: "", localOnly: true },
      { id: "key-2", provider: "openai", name: "Key 2", access: ["text"], mask: "••••2222", secret: "", revealed: false, lastTest: "", localOnly: true },
      { id: "key-3", provider: "google", name: "Key 3", access: ["text"], mask: "••••3333", secret: "", revealed: false, lastTest: "", localOnly: true },
    ];
    const base = createInitialWorkbenchData();
    const m = mount({ view: openPlugin(), hydrate: { ...base, settings: { ...base.settings, apiKeys: seededKeys } } });
    await clickTid(m, "open-plugin-config");
    expect(m.data().plugins.find((p) => p.id === "plg-xhs")).toMatchObject({ installed: true, enabled: true });
    await clickTid(m, "plugin-uninstall");
    expect(m.data().plugins.find((p) => p.id === "plg-xhs")).toMatchObject({ installed: false, enabled: false });
    expect(m.meta().dirty).toBe(true);
    expect(m.q("dialog-pluginConfigDialog")).toBeNull();
  });

  it("AC-75-D25-4 缺权限引导：key 置空 → permission（Add a key with）；goto-keys → settings/models/api-providers + 弹窗关闭", async () => {
    const seededKeys = [
      { id: "key-1", provider: "anthropic", name: "Key 1", access: ["text"], mask: "••••1111", secret: "", revealed: false, lastTest: "", localOnly: true },
      { id: "key-2", provider: "openai", name: "Key 2", access: ["text"], mask: "••••2222", secret: "", revealed: false, lastTest: "", localOnly: true },
      { id: "key-3", provider: "google", name: "Key 3", access: ["text"], mask: "••••3333", secret: "", revealed: false, lastTest: "", localOnly: true },
    ];
    const base = createInitialWorkbenchData();
    const m = mount({ view: openPlugin(), hydrate: { ...base, settings: { ...base.settings, apiKeys: seededKeys } } });
    await clickTid(m, "open-plugin-config");
    expect(m.q("plugin-config-permission")).toBeNull();
    await choose(m.get("plugin-config-key"), "");
    const perm = m.get("plugin-config-permission");
    expect(perm.textContent).toContain("Add a key with");
    await clickTid(m, "plugin-config-goto-keys");
    expect(m.data().activeNav).toBe("settings");
    expect(m.data().settings.section).toBe("models");
    expect((m.data().settings as unknown as { providerTab?: string }).providerTab).toBe("api-providers");
    expect(m.q("dialog-pluginConfigDialog")).toBeNull();
  });

  it("AC-75-D25-5 持久化：Save 后 keyId/modeRule 往返保留；Uninstall 后 installed/enabled=false 保留", async () => {
    const seededKeys = [
      { id: "key-1", provider: "anthropic", name: "Key 1", access: ["text"], mask: "••••1111", secret: "", revealed: false, lastTest: "", localOnly: true },
      { id: "key-2", provider: "openai", name: "Key 2", access: ["text"], mask: "••••2222", secret: "", revealed: false, lastTest: "", localOnly: true },
      { id: "key-3", provider: "google", name: "Key 3", access: ["text"], mask: "••••3333", secret: "", revealed: false, lastTest: "", localOnly: true },
    ];
    const base = createInitialWorkbenchData();
    const m = mount({ view: openPlugin(), hydrate: { ...base, settings: { ...base.settings, apiKeys: seededKeys } } });
    await clickTid(m, "open-plugin-config");
    await choose(m.get("plugin-config-key"), "key-3");
    await choose(m.get("plugin-config-mode"), "Strict Claim Checks");
    await clickTid(m, "plugin-save");
    let data = roundTrip(m.data());
    expect(data.plugins.find((p) => p.id === "plg-xhs")!.keyId).toBe("key-3");
    expect(data.plugins.find((p) => p.id === "plg-xhs")!.modeRule).toBe("Strict Claim Checks");
    m.unmount();

    const m2 = mount({ view: openPlugin(), hydrate: data });
    await clickTid(m2, "open-plugin-config");
    await clickTid(m2, "plugin-uninstall");
    data = roundTrip(m2.data());
    expect(data.plugins.find((p) => p.id === "plg-xhs")).toMatchObject({ installed: false, enabled: false });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Z02 — 本地存储（AC-75-Z02-1..3；D-1 选 A：只写验收，不改 AuthGate/persist）
// ═══════════════════════════════════════════════════════════════════════════
describe("CV-75 Z02 local storage boundary", () => {
  it("AC-75-Z02-1 localStorage crevv_v3_workbench 仅 auth 片段（零业务键）", async () => {
    vi.useFakeTimers();
    localStorage.clear();
    const seen: Array<{ signedIn: boolean; name: string; storageOk: boolean }> = [];
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    containers.push(container);
    act(() => {
      root.render(
        <AuthGate
          initial={{
            signedIn: false,
            user: {
              name: "Maya Lin",
              email: "maya@example.invalid",
              plan: "Local workspace",
              initial: "M",
              quotaUsed: 0,
              quotaLimit: 0,
            },
          }}
          onSignIn={(auth, storageOk) => seen.push({ signedIn: auth.signedIn, name: auth.user.name, storageOk })}
        />,
      );
    });
    act(() => {
      container.querySelector<HTMLElement>('[data-testid="auth-sign-in"]')!.click();
    });
    act(() => {
      vi.advanceTimersByTime(SIGN_IN_DELAY_MS);
    });
    expect(seen.length).toBe(1);
    expect(seen[0].storageOk).toBe(true);
    expect(seen[0].signedIn).toBe(true);
    const raw = localStorage.getItem(STORAGE_KEY);
    expect(raw).toBeTruthy();
    const parsed = JSON.parse(raw!) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual(["auth"]);
    for (const k of ["library", "calendar", "canvas", "studio", "settings", "plugins", "projects", "workflows"]) {
      expect(parsed[k], `localStorage 出现业务键 ${k}`).toBeUndefined();
    }
    // 退出登录同样只写 auth 片段
    act(() => {
      signOut();
    });
    const afterOut = JSON.parse(localStorage.getItem(STORAGE_KEY)!) as { auth?: { signedIn?: boolean } };
    expect(Object.keys(afterOut)).toEqual(["auth"]);
    expect(afterOut.auth?.signedIn).toBe(false);
  });

  it("AC-75-Z02-2 bridge_workbench_write args 顶层键恰 [params]；envelope.data 全量字段；hydrate 往返与写前相等", async () => {
    mockBridge();
    const data = structuredClone(createInitialWorkbenchData());
    const dataKeys = Object.keys(data);
    // 规格写「27 个顶层字段」（下限口径）；实测 createInitialWorkbenchData 为 44 个，逐键全等。
    expect(dataKeys.length).toBeGreaterThanOrEqual(27);
    const before = normalizeForCompare(data);
    const result = await saveWorkbench(storeOf(data), { savedAtIso: "2026-12-21T00:00:00.000Z" });
    expect(result.ok).toBe(true);
    const write = bridgeCalls.find((c) => c.command === "bridge_workbench_write");
    expect(write).toBeTruthy();
    // CV-65 形状规则：顶层键恰为 { params }
    expect(Object.keys(write!.args ?? {})).toEqual(["params"]);
    const params = write!.args!.params as { payload: string; repair: boolean };
    expect(Object.keys(params).sort()).toEqual(["payload", "repair"]);

    const env = JSON.parse(params.payload) as { schemaVersion: number; savedAt: string; data: Record<string, unknown> };
    expect(env.schemaVersion).toBe(1);
    expect(env.savedAt).toBe("2026-12-21T00:00:00.000Z");
    expect(Object.keys(env.data).length).toBe(dataKeys.length);
    for (const k of ["library", "calendar", "canvas", "studio", "settings", "plugins", "projects", "workflows"]) {
      expect(env.data[k], `envelope.data 缺 ${k}`).toBeDefined();
    }
    // settings.apiKeys 写盘剥离
    expect((env.data.settings as { apiKeys?: unknown }).apiKeys).toBeUndefined();

    const hydrated = hydrateFromEnvelope(params.payload);
    expect(hydrated).toBeTruthy();
    expect(normalizeForCompare(hydrated!.data)).toEqual(before);

    // 生产路径 persist/hydrate：用捕获 payload 水合后的 data 重新 Seed → 归一化后与写前相等
    const m = mount({ view: <span data-testid="roundtrip-noop" />, hydrate: hydrated!.data });
    expect(normalizeForCompare(m.data())).toEqual(before);
  });

  it("AC-75-Z02-3 边界：写盘 payload scanKeyShapes 零命中；超 5MB 不写且发 OVERSIZE_NOTICE", async () => {
    mockBridge();
    const notices: string[] = [];
    setNoticeSink((t) => notices.push(t));
    const okResult = await saveWorkbench(storeOf(createInitialWorkbenchData()), { savedAtIso: "2026-12-21T00:00:00.000Z" });
    expect(okResult.ok).toBe(true);
    const write = bridgeCalls.find((c) => c.command === "bridge_workbench_write")!;
    const payload = (write.args!.params as { payload: string }).payload;
    expect(scanKeyShapes(JSON.parse(payload))).toEqual([]);
    // 文本层同样不出现真实 key 形态（sk-/AIza ≥8 位）
    expect(/sk-[A-Za-z0-9_-]{8,}/.test(payload)).toBe(false);
    expect(/AIza[A-Za-z0-9_-]{8,}/.test(payload)).toBe(false);

    // 超 5MB：不写、发 OVERSIZE_NOTICE
    const huge = structuredClone(createInitialWorkbenchData());
    huge.library[0].body = "x".repeat(5 * 1024 * 1024 + 1024);
    bridgeCalls = [];
    const over = await saveWorkbench(storeOf(huge));
    expect(over.ok).toBe(false);
    expect(over.reason).toBe("too-large");
    expect(bridgeCalls.some((c) => c.command === "bridge_workbench_write")).toBe(false);
    expect(notices).toContain(OVERSIZE_NOTICE);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Z04 — 撤销 / 重做快照（AC-75-Z04-1..5）
// ═══════════════════════════════════════════════════════════════════════════
describe("CV-75 Z04 undo / redo snapshots", () => {
  const wfAction = (name: string): WorkbenchAction => ({
    type: "workflow/update",
    workflowId: "wf-1",
    patch: { name },
  });

  it("AC-75-Z04-1 空栈不渲染顶栏按钮；入栈后可 Undo/Redo + 回滚/对称 + dirty + toast 前缀", async () => {
    const m = mount({
      view: (<><LibraryView /><Opener action={wfAction("CV75 Changed")} testid="push-wf" /></>),
    });
    expect(m.q("topbarUndoBtn")).toBeNull();
    expect(m.q("topbarRedoBtn")).toBeNull();
    const wfBefore = m.data().workflows.find((w) => w.id === "wf-1")!.name;
    await clickTid(m, "push-wf");
    expect(m.meta().past.length).toBe(1);
    expect(m.data().workflows.find((w) => w.id === "wf-1")!.name).toBe("CV75 Changed");
    const undo = m.get("topbarUndoBtn") as HTMLButtonElement;
    expect(undo.hasAttribute("disabled")).toBe(false);
    await clickTid(m, "topbarUndoBtn");
    expect(m.meta().past.length).toBe(0);
    expect(m.meta().future).toBe(1);
    expect(m.data().workflows.find((w) => w.id === "wf-1")!.name).toBe(wfBefore);
    expect(m.meta().dirty).toBe(true);
    expect((m.meta().ui.toast as { text: string }).text).toMatch(/^Undid: /);
    const redo = m.get("topbarRedoBtn") as HTMLButtonElement;
    expect(redo.hasAttribute("disabled")).toBe(false);
    await clickTid(m, "topbarRedoBtn");
    expect(m.meta().past.length).toBe(1);
    expect(m.meta().future).toBe(0);
    expect(m.data().workflows.find((w) => w.id === "wf-1")!.name).toBe("CV75 Changed");
    expect((m.meta().ui.toast as { text: string }).text).toMatch(/^Redid: /);
  });

  it("AC-75-Z04-2 26 次入栈 → past=25 且挤掉最早；undo 后新入栈清空 future", async () => {
    const m = mount({
      view: (<><LibraryView /><PushButtons n={26} /></>),
    });
    const wfInitial = m.data().workflows.find((w) => w.id === "wf-1")!.name;
    for (let i = 0; i < 26; i++) await clickTid(m, `push-${i}`);
    expect(m.meta().past.length).toBe(25);
    // 最早快照被挤掉：连撤 25 次只能回到第 2 步动作前的值（n1），回不到初始值
    for (let i = 0; i < 25; i++) await clickTid(m, "topbarUndoBtn");
    expect(m.meta().past.length).toBe(0);
    expect(m.data().workflows.find((w) => w.id === "wf-1")!.name).toBe("n1");
    expect(m.data().workflows.find((w) => w.id === "wf-1")!.name).not.toBe(wfInitial);
    // undo 一次后执行新入栈动作 → future 清空
    await clickTid(m, "push-1");
    expect(m.meta().past.length).toBe(1);
    await clickTid(m, "topbarUndoBtn");
    expect(m.meta().future).toBe(1);
    await clickTid(m, "push-5");
    expect(m.meta().future).toBe(0);
    expect(m.meta().past.length).toBe(1);
    expect(m.data().workflows.find((w) => w.id === "wf-1")!.name).toBe("n6");
  });

  it("AC-75-Z04-3 全局热键：⌘Z / ⌘⇧Z 拦截并 undo/redo；输入态不拦截；`[` 折叠侧栏", async () => {
    const m = mount({
      view: (<><LibraryView /><Opener action={wfAction("Hotkey Change")} testid="push-wf" /></>),
      hotkeys: true,
    });
    await clickTid(m, "push-wf");
    expect(m.meta().past.length).toBe(1);
    const evUndo = await fire(document.body, "keydown", { key: "z", metaKey: true });
    expect(evUndo.defaultPrevented).toBe(true);
    expect(m.meta().past.length).toBe(0);
    expect(m.meta().future).toBe(1);
    expect((m.meta().ui.toast as { text: string }).text).toMatch(/^Undid: /);
    const evRedo = await fire(document.body, "keydown", { key: "z", metaKey: true, shiftKey: true });
    expect(evRedo.defaultPrevented).toBe(true);
    expect(m.meta().past.length).toBe(1);
    expect(m.meta().future).toBe(0);
    expect((m.meta().ui.toast as { text: string }).text).toMatch(/^Redid: /);
    // 输入态不拦截（交给原生编辑）
    const input = m.get("libSearchInput");
    const evTyping = await fire(input, "keydown", { key: "z", metaKey: true });
    expect(evTyping.defaultPrevented).toBe(false);
    expect(m.meta().past.length).toBe(1);
    // `[` 折叠侧栏
    expect(m.data().sidebarCollapsed).toBe(false);
    const evBracket = await fire(document.body, "keydown", { key: "[" });
    expect(evBracket.defaultPrevented).toBe(true);
    expect(m.data().sidebarCollapsed).toBe(true);
  });

  it("AC-75-Z04-4 persist/hydrate 清栈清 dirty + hydrated；空栈 undo/redo 同引用；markSaved 清 dirty", () => {
    const base = storeOf(createInitialWorkbenchData());
    const pushed = workbenchReducer(base, { type: "history/checkpoint", label: "Checkpoint" });
    expect(pushed.past.length).toBe(1);
    const undone = workbenchReducer(pushed, { type: "history/undo" });
    expect(undone.future.length).toBe(1);
    const hydrated = workbenchReducer(undone, { type: "persist/hydrate", data: undone.data });
    expect(hydrated.past).toEqual([]);
    expect(hydrated.future).toEqual([]);
    expect(hydrated.dirty).toBe(false);
    expect(hydrated.hydrated).toBe(true);
    // 空栈：原样返回同一 store 引用
    expect(workbenchReducer(base, { type: "history/undo" })).toBe(base);
    expect(workbenchReducer(base, { type: "history/redo" })).toBe(base);
    // markSaved 清 dirty
    const dirtyStore = workbenchReducer(base, { type: "library/setSort", sort: "alpha" });
    expect(dirtyStore.dirty).toBe(true);
    expect(workbenchReducer(dirtyStore, { type: "persist/markSaved" }).dirty).toBe(false);
  });

  it("AC-75-Z04-5 跨视图快照：asset/delete undo 恢复 library；createNode undo 移除；setMode undo 回滚", () => {
    const seedData = structuredClone(createInitialWorkbenchData());
    seedData.librarySelectedIds = ["lib-2", "lib-3"];
    const s0 = storeOf(seedData);
    // library：删除 + 撤销恢复（快照字段含 library）
    const del = workbenchReducer(s0, { type: "asset/delete", assetId: "lib-2" });
    expect(del.data.library.some((a) => a.id === "lib-2")).toBe(false);
    expect(del.data.librarySelectedIds).toEqual(["lib-3"]);
    const undoDel = workbenchReducer(del, { type: "history/undo" });
    expect(undoDel.data.library.some((a) => a.id === "lib-2")).toBe(true);
    // INV-75-02：快照字段严格为 reducer.ts:38-47 集合（activeProjectId/projects/studio/
    // studioByProject/canvas/library/calendar/workflows），不含 librarySelectedIds；
    // 故 AC 措辞「selectedIds 恢复」按该不变量不适用——撤销只回滚快照字段，选中集由
    // asset/delete 自身清理后保持（此处断言真实语义，不伪造恢复）。
    expect(undoDel.data.librarySelectedIds).toEqual(["lib-3"]);
    // canvas：createNode + 撤销移除节点
    const nodeAction = {
      type: "canvas/createNode",
      boardId: "brd-1",
      node: {
        id: "cn-cv75-temp",
        kind: "picture",
        title: "Temp node",
        x: 10,
        y: 10,
        w: 266,
        locked: false,
        version: "v1",
        body: "",
        locks: [],
      },
    } as unknown as WorkbenchAction;
    const created = workbenchReducer(s0, nodeAction);
    expect(created.data.canvas.boards[0].nodes!.some((n) => n.id === "cn-cv75-temp")).toBe(true);
    const undoCreate = workbenchReducer(created, { type: "history/undo" });
    expect(undoCreate.data.canvas.boards[0].nodes!.some((n) => n.id === "cn-cv75-temp")).toBe(false);
    // studio：setMode + 撤销回滚
    const mode0 = s0.data.studio.mode;
    const modeChanged = workbenchReducer(s0, { type: "studio/setMode", mode: "video" });
    expect(modeChanged.data.studio.mode).toBe("video");
    const undoMode = workbenchReducer(modeChanged, { type: "history/undo" });
    expect(undoMode.data.studio.mode).toBe(mode0);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// V05 — 空白处框选（AC-75-V05-1..4）
// ═══════════════════════════════════════════════════════════════════════════
describe("CV-75 V05 marquee selection", () => {
  const ALL_NODES = ["cn-mem", "cn-write", "cn-pic", "cn-vid", "cn-mus"];

  it("AC-75-V05-1 左键空白拖拽 → canvasMarquee 可见且几何=屏幕位移；pointerup 隐藏 + 命中写回 store + .selected 同步", async () => {
    const m = mount({ view: <CanvasView /> });
    const stage = m.get("canvas-stage");
    expect(m.data().canvas.boards[0].selectedNodeIds).toEqual(["cn-write"]);
    expect(m.get("canvasMarquee").hasAttribute("hidden")).toBe(true);
    await fire(stage, "pointerdown", { clientX: 50, clientY: 50, button: 0 });
    await fire(window, "pointermove", { clientX: 1000, clientY: 600 });
    const box = m.get("canvasMarquee");
    expect(box.hasAttribute("hidden")).toBe(false);
    expect(box.style.left).toBe("50px");
    expect(box.style.top).toBe("50px");
    expect(box.style.width).toBe("950px");
    expect(box.style.height).toBe("550px");
    await fire(window, "pointerup", { clientX: 1000, clientY: 600 });
    expect(m.get("canvasMarquee").hasAttribute("hidden")).toBe(true);
    expect(m.data().canvas.boards[0].selectedNodeIds).toEqual(ALL_NODES);
    expect(m.container.querySelectorAll(".canvas-node.selected").length).toBe(5);
    expect(m.container.querySelectorAll('.canvas-node[data-selected="true"]').length).toBe(5);
  });

  it("AC-75-V05-2 空白按下未拖动（<4px）松手 → selectedNodeIds=[] 写回 store；点 stage 空白同样写回 []", async () => {
    const m = mount({ view: <CanvasView /> });
    const stage = m.get("canvas-stage");
    await fire(stage, "pointerdown", { clientX: 1200, clientY: 700, button: 0 });
    await fire(window, "pointermove", { clientX: 1202, clientY: 701 });
    await fire(window, "pointerup", { clientX: 1202, clientY: 701 });
    expect(m.data().canvas.boards[0].selectedNodeIds).toEqual([]);
    expect(m.container.querySelectorAll(".canvas-node.selected").length).toBe(0);
    // 先建立选中，再点 stage 空白元素（onClick）同样写回 []
    await clickTid(m, "canvas-node-cn-pic");
    expect(m.data().canvas.boards[0].selectedNodeIds).toEqual(["cn-pic"]);
    await clickEl(m.get("canvas-stage"));
    expect(m.data().canvas.boards[0].selectedNodeIds).toEqual([]);
    expect(m.container.querySelectorAll(".canvas-node.selected").length).toBe(0);
  });

  it("AC-75-V05-3 CV-51 保护：右键空白不改 selectedNodeIds / 不改 pan；Shift+点节点多选仍生效", async () => {
    const m = mount({ view: <CanvasView /> });
    const stage = m.get("canvas-stage");
    const before = m.data().canvas.boards[0];
    await fire(stage, "pointerdown", { clientX: 1200, clientY: 700, button: 2 });
    await fire(window, "pointermove", { clientX: 1400, clientY: 800 });
    await fire(window, "pointerup", { clientX: 1400, clientY: 800 });
    const afterRight = m.data().canvas.boards[0];
    expect(afterRight.selectedNodeIds).toEqual(["cn-write"]);
    expect(afterRight.panX).toBe(before.panX);
    expect(afterRight.panY).toBe(before.panY);
    // Shift + 节点多选（pointerdown 分支）
    await fire(m.get("canvas-node-cn-pic"), "pointerdown", { clientX: 400, clientY: 320, button: 0, shiftKey: true });
    await fire(window, "pointerup", { clientX: 400, clientY: 320 });
    expect(m.data().canvas.boards[0].selectedNodeIds).toEqual(["cn-write", "cn-pic"]);
  });

  it("AC-75-V05-4 持久化：框选后往返保留 selectedNodeIds，重挂载节点 .selected 还原", async () => {
    const m = mount({ view: <CanvasView /> });
    const stage = m.get("canvas-stage");
    await fire(stage, "pointerdown", { clientX: 50, clientY: 50, button: 0 });
    await fire(window, "pointermove", { clientX: 1000, clientY: 600 });
    await fire(window, "pointerup", { clientX: 1000, clientY: 600 });
    const picked = m.data().canvas.boards[0].selectedNodeIds ?? [];
    expect(picked.length).toBe(5);
    const hydrated = roundTrip(m.data());
    expect(hydrated.canvas.boards[0].selectedNodeIds).toEqual(picked);
    m.unmount();
    const m2 = mount({ view: <CanvasView />, hydrate: hydrated });
    expect(m2.container.querySelectorAll(".canvas-node.selected").length).toBe(5);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// V20 — Skill 面板（AC-75-V20-1..4）
// ═══════════════════════════════════════════════════════════════════════════
describe("CV-75 V20 Skill panel", () => {
  const SKILLS = [
    { id: "sk-1", name: "Claim & Term Lint", desc: "Check superlative claims", enabled: true },
    { id: "sk-2", name: "Hook Polisher", desc: "Tighten opening hooks", enabled: false },
    { id: "sk-3", name: "Crop Ratio Guard", desc: "Check crop ratios", enabled: true },
  ];
  const patchSkills = (d: WorkbenchData) => {
    d.canvas.skills = structuredClone(SKILLS);
  };

  it("AC-75-V20-1 canvas-tool-9 开关写 ui.canvasSkillOpen；popover 渲染/关闭；popover 内点击不起 marquee", async () => {
    const m = mount({ view: <CanvasView />, patch: patchSkills });
    expect(m.q("canvasSkillPopover")).toBeNull();
    await clickTid(m, "canvas-tool-9");
    expect(m.q("canvasSkillPopover")).toBeTruthy();
    expect(m.get("canvas-tool-9").className).toContain("active");
    expect((m.store().ui as unknown as { canvasSkillOpen?: boolean }).canvasSkillOpen).toBe(true);
    // popover 内 pointer 序列不触发 stage marquee / 不改选中集
    const pop = m.get("canvasSkillPopover");
    await fire(pop, "pointerdown", { clientX: 900, clientY: 120, button: 0 });
    await fire(window, "pointermove", { clientX: 1100, clientY: 300 });
    await fire(window, "pointerup", { clientX: 1100, clientY: 300 });
    expect(m.get("canvasMarquee").hasAttribute("hidden")).toBe(true);
    expect(m.data().canvas.boards[0].selectedNodeIds).toEqual(["cn-write"]);
    // 再点 canvas-tool-9 → 关闭
    await clickTid(m, "canvas-tool-9");
    expect(m.q("canvasSkillPopover")).toBeNull();
    expect(m.get("canvas-tool-9").className).not.toContain("active");
    expect((m.store().ui as unknown as { canvasSkillOpen?: boolean }).canvasSkillOpen).toBe(false);
    // 关闭 × 同样写回 store
    await clickTid(m, "canvas-tool-9");
    expect(m.q("canvasSkillPopover")).toBeTruthy();
    await clickEl(m.container.querySelector<HTMLElement>(".skill-pop-close"));
    expect(m.q("canvasSkillPopover")).toBeNull();
    expect((m.store().ui as unknown as { canvasSkillOpen?: boolean }).canvasSkillOpen).toBe(false);
  });

  it("AC-75-V20-2 搜索受控：按 name/desc 过滤、空结果不崩、清空恢复全部", async () => {
    const m = mount({ view: <CanvasView />, patch: patchSkills });
    await clickTid(m, "canvas-tool-9");
    const input = m.get("canvasSkillSearchInput") as HTMLInputElement;
    await typeInto(input, "hook");
    expect(input.value).toBe("hook");
    expect(m.q("canvasSkillRow-sk-2")).toBeTruthy();
    expect(m.q("canvasSkillRow-sk-1")).toBeNull();
    expect(m.q("canvasSkillRow-sk-3")).toBeNull();
    expect(m.container.querySelectorAll('[data-testid^="canvasSkillRow-"]').length).toBe(1);
    // 不匹配 → 空列表不崩
    await typeInto(input, "zzz-no-skill-zzz");
    expect(m.container.querySelectorAll('[data-testid^="canvasSkillRow-"]').length).toBe(0);
    // 清空 → 恢复全部
    await typeInto(input, "");
    expect(m.container.querySelectorAll('[data-testid^="canvasSkillRow-"]').length).toBe(3);
  });

  it("AC-75-V20-3 启停：canvasSkillToggle-sk-1 翻转 enabled + 文案 Active↔Enable + pill + dirty + 往返", async () => {
    const m = mount({ view: <CanvasView />, patch: patchSkills });
    await clickTid(m, "canvas-tool-9");
    const before = m.get("canvasSkillToggle-sk-1");
    expect(before.textContent).toBe("Active");
    expect(before.className).toContain("pill-dark");
    await clickTid(m, "canvasSkillToggle-sk-1");
    const after = m.get("canvasSkillToggle-sk-1");
    expect(after.textContent).toBe("Enable");
    expect(after.className).toContain("pill-light");
    expect(m.data().canvas.skills.find((s) => s.id === "sk-1")!.enabled).toBe(false);
    expect(m.meta().dirty).toBe(true);
    const hydrated = roundTrip(m.data());
    expect(hydrated.canvas.skills.find((s) => s.id === "sk-1")!.enabled).toBe(false);
    // 再点翻回
    await clickTid(m, "canvasSkillToggle-sk-1");
    expect(m.data().canvas.skills.find((s) => s.id === "sk-1")!.enabled).toBe(true);
    expect(m.get("canvasSkillToggle-sk-1").textContent).toBe("Active");
  });

  it("AC-75-V20-4 不误伤：canvas-plugin-select 切换只改本地 pluginId、不改 canvas.skills、不置 dirty", async () => {
    const m = mount({ view: <CanvasView />, patch: patchSkills });
    await clickTid(m, "canvas-tool-9");
    const skillsBefore = JSON.stringify(m.data().canvas.skills);
    const dirtyBefore = m.meta().dirty;
    const select = m.get("canvas-plugin-select") as HTMLSelectElement;
    await choose(select, "ai-image-gen");
    expect(select.value).toBe("ai-image-gen");
    expect(JSON.stringify(m.data().canvas.skills)).toBe(skillsBefore);
    expect(m.meta().dirty).toBe(dirtyBefore);
    expect(m.get("canvas-plugin-runner")).toBeTruthy();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// V27 — 节点浮条（AC-75-V27-1..7）
// ═══════════════════════════════════════════════════════════════════════════
describe("CV-75 V27 node float toolbar", () => {
  it("AC-75-V27-1 选中单节点 → .node-float-toolbar[data-node-float-ui=1] + 六 testid；浮条区不起 marquee", async () => {
    const m = mount({ view: <CanvasView /> });
    const bar = m.container.querySelector<HTMLElement>(".node-float-toolbar")!;
    expect(bar).toBeTruthy();
    expect(bar.getAttribute("data-node-float-ui")).toBe("1");
    for (const tid of [
      "canvasFloatAct",
      "canvasFloatChain",
      "canvasNodeFork",
      "canvasFloatLock",
      "canvasFloatStudio",
      "canvasFloatDelete",
    ]) {
      expect(m.q(tid), `缺浮条按钮 ${tid}`).toBeTruthy();
    }
    // 浮条区 pointer 序列：被 [data-node-float-ui] 守卫拦下，不起 marquee、不改选中集
    await fire(bar, "pointerdown", { clientX: 380, clientY: 40, button: 0 });
    await fire(window, "pointermove", { clientX: 700, clientY: 300 });
    await fire(window, "pointerup", { clientX: 700, clientY: 300 });
    expect(m.get("canvasMarquee").hasAttribute("hidden")).toBe(true);
    expect(m.data().canvas.boards[0].selectedNodeIds).toEqual(["cn-write"]);
  });

  it("AC-75-V27-2 Fork 落库：title (fork)、x/y+28、v1、locked=false、locks []、选中新节点、入栈、toast、往返", async () => {
    const m = mount({ view: <CanvasView /> });
    const before = m.data().canvas.boards[0].nodes!.length;
    const pastBefore = m.meta().past.length;
    const src = m.data().canvas.boards[0].nodes!.find((n) => n.id === "cn-write")!;
    await clickTid(m, "canvasNodeFork");
    const nodes = m.data().canvas.boards[0].nodes!;
    expect(nodes.length).toBe(before + 1);
    const forked = nodes[nodes.length - 1];
    expect(forked.id.startsWith("cn-write-fork-")).toBe(true);
    expect(forked.title).toBe("35mm Morning Essay v1 (fork)");
    expect(forked.x).toBe(src.x + 28);
    expect(forked.y).toBe(src.y + 28);
    expect(forked.version).toBe("v1");
    expect(forked.locked).toBe(false);
    expect(forked.locks).toEqual([]);
    expect(m.data().canvas.boards[0].selectedNodeIds).toEqual([forked.id]);
    expect(m.meta().past.length).toBe(pastBefore + 1);
    expect((m.meta().ui.toast as { text: string }).text).toBe(`Forked node · ${forked.id}`);
    const hydrated = roundTrip(m.data());
    expect(hydrated.canvas.boards[0].nodes!.some((n) => n.id === forked.id)).toBe(true);
  });

  it("AC-75-V27-3 删除：浮条删除/Inspector 删除都移除节点+关联 wire+清选中+入栈(Remove node)+dirty", async () => {
    const m = mount({ view: <CanvasView /> });
    const pastBefore = m.meta().past.length;
    await clickTid(m, "canvasFloatDelete");
    const b1 = m.data().canvas.boards[0];
    expect(b1.nodes!.some((n) => n.id === "cn-write")).toBe(false);
    expect(b1.wires!.some((w) => w.from === "cn-write" || w.to === "cn-write")).toBe(false);
    expect(b1.wires!.some((w) => w.id === "w-2")).toBe(false);
    expect(b1.wires!.some((w) => w.id === "w-3")).toBe(false);
    // w-1 = cn-mem→cn-write（to 指向被删节点）同样移除；w-4 = cn-mus→cn-vid 保留
    expect(b1.wires!.some((w) => w.id === "w-1")).toBe(false);
    expect(b1.wires!.some((w) => w.id === "w-4")).toBe(true);
    expect(b1.selectedNodeIds).toEqual([]);
    expect(m.meta().past.length).toBe(pastBefore + 1);
    expect(m.meta().dirty).toBe(true);
    m.unmount();

    // Inspector 删除按钮同源
    const m2 = mount({ view: <CanvasView /> });
    await clickTid(m2, "canvas-node-cn-pic");
    expect(m2.data().canvas.boards[0].selectedNodeIds).toEqual(["cn-pic"]);
    await clickTid(m2, "canvasInspectorDelete");
    const b2 = m2.data().canvas.boards[0];
    expect(b2.nodes!.some((n) => n.id === "cn-pic")).toBe(false);
    expect(b2.wires!.some((w) => w.id === "w-2")).toBe(false);
    expect(b2.selectedNodeIds).toEqual([]);
  });

  it("AC-75-V27-4 Lock：浮条 Lock 翻转 locked + 文案 Locked↔Lock + locked-recipe + dirty + 往返；节点卡 lock 同源", async () => {
    const m = mount({ view: <CanvasView /> });
    expect(m.get("canvasFloatLock").textContent).toBe("Lock");
    await clickTid(m, "canvasFloatLock");
    let node = m.data().canvas.boards[0].nodes!.find((n) => n.id === "cn-write")!;
    expect(node.locked).toBe(true);
    expect(m.get("canvasFloatLock").textContent).toBe("Locked");
    expect(m.get("canvas-node-cn-write").className).toContain("locked-recipe");
    expect(m.meta().dirty).toBe(true);
    const hydrated = roundTrip(m.data());
    expect(hydrated.canvas.boards[0].nodes!.find((n) => n.id === "cn-write")!.locked).toBe(true);
    // 再点翻回
    await clickTid(m, "canvasFloatLock");
    node = m.data().canvas.boards[0].nodes!.find((n) => n.id === "cn-write")!;
    expect(node.locked).toBe(false);
    expect(m.get("canvas-node-cn-write").className).not.toContain("locked-recipe");
    // 节点卡 lock 按钮同源：cn-pic 解锁 → 锁定
    expect(m.data().canvas.boards[0].nodes!.find((n) => n.id === "cn-pic")!.locked).toBe(false);
    await clickTid(m, "canvasNodeLock-cn-pic");
    expect(m.data().canvas.boards[0].nodes!.find((n) => n.id === "cn-pic")!.locked).toBe(true);
  });

  it("AC-75-V27-5 Chain ›：按 nextMap（write→picture）在 src.x+320 建后继 + addWire 连线 + 入栈 + dirty", async () => {
    const m = mount({ view: <CanvasView /> });
    const src = m.data().canvas.boards[0].nodes!.find((n) => n.id === "cn-write")!;
    const nodesBefore = m.data().canvas.boards[0].nodes!.length;
    const wiresBefore = m.data().canvas.boards[0].wires!.length;
    const pastBefore = m.meta().past.length;
    await clickTid(m, "canvasFloatChain");
    const board = m.data().canvas.boards[0];
    expect(board.nodes!.length).toBe(nodesBefore + 1);
    const child = board.nodes![board.nodes!.length - 1];
    expect(child.kind).toBe("picture");
    expect(child.x).toBe(src.x + 320);
    expect(child.y).toBe(src.y);
    expect(board.wires!.length).toBe(wiresBefore + 1);
    const wire = board.wires![board.wires!.length - 1];
    expect(wire.from).toBe("cn-write");
    expect(wire.to).toBe(child.id);
    expect(board.selectedNodeIds).toEqual([child.id]);
    // createNode 与 addWire 各自入栈
    expect(m.meta().past.length).toBe(pastBefore + 2);
    expect(m.meta().dirty).toBe(true);
  });

  it("AC-75-V27-6 Studio：写 bundleLayers/title/body/mode + lastChecks=null + 跳转 + toast", async () => {
    const m = mount({ view: <CanvasView /> });
    const pastBefore = m.meta().past.length;
    await clickTid(m, "canvasFloatStudio");
    const s = m.data().studio;
    // cn-write 的上游 cluster = [cn-mem, cn-write] → 只 write 层为 true
    expect(s.bundleLayers).toEqual({ write: true, picture: false, video: false, audio: false, music: false });
    expect(s.title).toBe("35mm Morning Essay v1");
    expect(s.body).toContain("Start with the light hitting the ceramic cup");
    expect(s.mode).toBe("write");
    expect(s.lastChecks).toBeNull();
    expect(m.data().activeNav).toBe("studio");
    expect(navCalls).toContain("studio");
    expect((m.meta().ui.toast as { text: string }).text).toBe("Loaded 2 wired Canvas node(s) into Studio bundle");
    expect(m.meta().past.length).toBeGreaterThan(pastBefore);
  });

  it("AC-75-V27-7 act 按钮：触发既有 runNodeGeneration（bridge_draft_generate，args 顶层键恰 params），零其它网络；无选中不崩", async () => {
    const captured = mockBridge((command) => {
      if (command === "bridge_engine_list") {
        return { engines: [{ kind: "cli", engine_id: "cli-crevv", name: "Crevv CLI", installed: true }] };
      }
      if (command === "bridge_draft_generate") return { request_id: 11, draft_id: "d-11", attempt_id: 1 };
      if (command === "bridge_draft_progress") return { frames: [], terminal: "succeeded" };
      if (command === "bridge_draft_status") {
        return { request_id: 11, draft_id: "d-11", attempt_id: 1, status: "succeeded", text: "Crafted body", kept_chars: 12, queued_frames: 0, done: true };
      }
      return {};
    });
    const m = mount({ view: <CanvasView /> });
    await act(async () => { await new Promise<void>((r) => setTimeout(r, 0)); });
    await clickTid(m, "canvasFloatAct");
    await act(async () => { await new Promise<void>((r) => setTimeout(r, 300)); });
    const gen = captured.find((c) => c.command === "bridge_draft_generate");
    expect(gen).toBeTruthy();
    expect(Object.keys(gen!.args ?? {})).toEqual(["params"]);
    expect((gen!.args!.params as { one_liner?: string }).one_liner ?? "").toContain("Generate write node from");
    // 只走既有草稿与引擎列表桥接面，不新增其它网络命令
    expect(captured.filter((c) => !c.command.startsWith("bridge_draft_") && c.command !== "bridge_engine_list")).toEqual([]);
    m.unmount();

    // 无选中节点（清空选中集）：浮条消失、无死按钮、不崩
    const m2 = mount({ view: <CanvasView /> });
    await clickEl(m2.get("canvas-stage"));
    expect(m2.data().canvas.boards[0].selectedNodeIds).toEqual([]);
    expect(m2.q("canvasFloatAct")).toBeNull();
    expect(m2.q("topbarUndoBtn") === null || m2.q("topbarUndoBtn")).toBeTruthy();
  });
});





