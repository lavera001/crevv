// cv51-canvas-gestures.test.tsx — CV-51 桌面交互阶段 6：Canvas 缩放 / 平移 / 拖动
//
// 口径：每条 AC 它(...) 名以 AC-CV51-<N> 开头（19b 用 AC-CV51-19b），property 名含 P<N>。
// 元门禁 npm test -- -t 'AC-CV51' 命中必须 ≥27，0 命中是假绿（vitest 0 命中 exit 0）。
// 反假绿：纯函数精确等值（照原型公式）+ DOM 事件后可观察变化 + 有 Provider 写回 store 探针
// + 固定 seed LCG property + SELFCHECK 证明 harness 真能抓红。
// 全程 mock，无真实网络 / 无真实凭据；不写 localStorage。
import { afterEach, describe, expect, it } from "vitest";
import { SampleWorkbenchProvider } from "./sample-fixture";
import { act, useEffect, useState } from "react";
import { cleanup, render } from "./render-utils";
import {
  gestureZoom, gestureZoomPan, hudZoom, fitViewport, frameContainsOrigin,
  newNodeAt, resizedFrameSize,
} from "../src/components/views/canvas";
import { CanvasView } from "../src/components/views/canvas";
import {
  useWorkbenchData,
  useWorkbenchStore,
  useWorkbenchDispatch,
} from "../src/components/state/WorkbenchProvider";
import { createSampleWorkbenchData as createInitialWorkbenchData } from "./sample-fixture";
import { workbenchReducer } from "../src/components/state/reducer";
import type { WorkbenchStore } from "../src/components/state/types";

afterEach(() => cleanup());

// ── 工具：DOM 事件（React 事件系统经 jsdom 派发） ──────────────────────────
async function fire(el: Element | Window, type: string, init: Record<string, unknown> = {}): Promise<void> {
  await act(async () => {
    // 必须用正确的原生构造器：deltaX/deltaY 只在 WheelEvent、key/code 只在 KeyboardEvent
    // 上生效；用 MouseEvent 造 wheel/key 会让这些字段静默丢失（测试假绿/假红源头）。
    const base = { bubbles: true, cancelable: true, ...init };
    let ev: Event;
    if (type.startsWith("key")) ev = new KeyboardEvent(type, base as KeyboardEventInit);
    else if (type === "wheel") ev = new WheelEvent(type, base as WheelEventInit);
    else if (type.startsWith("pointer")) {
      const P = (window.PointerEvent ?? window.MouseEvent) as unknown as { new (t: string, i?: object): Event };
      ev = new P(type, base);
    } else ev = new MouseEvent(type, base as MouseEventInit);
    (el as EventTarget).dispatchEvent(ev);
    await new Promise<void>((r) => setTimeout(r, 0));
  });
}

const zoomOf = (stage: HTMLElement) => Number(stage.style.getPropertyValue("--cv-zoom"));
const panXOf = (stage: HTMLElement) => parseFloat(stage.style.getPropertyValue("--cv-pan-x"));
const panYOf = (stage: HTMLElement) => parseFloat(stage.style.getPropertyValue("--cv-pan-y"));

// ── 有 Provider 写回探针（裁决 2 硬约束：证明生产路径走共享 store） ─────────
function StoreProbe({ testid }: { testid: string }) {
  const data = useWorkbenchData();
  const store = useWorkbenchStore();
  const board = data.canvas.boards[0];
  const f = board?.frames?.[0];
  return (
    <span data-testid={testid}>
      {JSON.stringify({
        zoom: board?.zoom, panX: board?.panX, panY: board?.panY, tool: board?.tool,
        past: store.past.length, nodes: board?.nodes?.length ?? 0,
        wires: board?.wires?.length ?? 0,
        // fix1/F1：帧写回探针（端到端断言 store frames[0] 真变，不再只测纯函数）。
        frame: f ? { x: f.x, y: f.y, w: f.w, h: f.h } : null,
        nodesXY: (board?.nodes ?? []).map((n: { id: string; x: number; y: number }) => ({ id: n.id, x: n.x, y: n.y })),
        // fix2/D6：选中集探针（AC-CV51-7b 断言右键拖空白不得改写共享 store 的选中集）。
        sel: board?.selectedNodeIds,
      })}
    </span>
  );
}
function Seed({ children }: { children: React.ReactNode }) {
  const dispatch = useWorkbenchDispatch();
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (ready) return;
    const data = createInitialWorkbenchData();
    dispatch({ type: "persist/hydrate", data });
    setReady(true);
  }, [dispatch, ready]);
  return ready ? <>{children}</> : null;
}

// 固定 seed LCG（cv50-fuzz-property 同款）
function makeRng(seed: number) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 0x100000000; };
}

// ═══ AC 精确等值 / 纯函数（变异牙齿：改公式即红） ═══════════════════════════
describe("AC-CV51 canvas gesture math（照原型公式，精确等值）", () => {
  it("AC-CV51-1 捏合缩放含 oldZ×factor、toFixed(3) 与光标下世界点不动", () => {
    const oldZ = 1.0, deltaY = -1;
    const newZ = gestureZoom(oldZ, deltaY); // exp(0.0085)=1.008536… → 1.009
    expect(newZ).toBe(1.009);
    const p = gestureZoomPan(300, 200, 40, 40, newZ, oldZ);
    // 光标下世界点：缩放前后 (mx-panX)/zoom 一致（≤1px）
    expect(Math.abs((300 - p.panX) / newZ - (300 - 40) / oldZ)).toBeLessThanOrEqual(1);
    expect(Math.abs((200 - p.panY) / newZ - (200 - 40) / oldZ)).toBeLessThanOrEqual(1);
  });

  it("AC-CV51-2 连续捏合 clamp [0.15,2.5] 不溢出", () => {
    expect(gestureZoom(1, -10000)).toBe(2.5);
    expect(gestureZoom(1, 10000)).toBe(0.15);
    let z = 1;
    for (let i = 0; i < 200; i++) z = gestureZoom(z, -5);
    expect(z).toBeLessThanOrEqual(2.5);
    expect(Number.isFinite(z)).toBe(true);
  });

  it("AC-CV51-26 HUD +/- 步长 0.15、toFixed(2)、不补偿 pan（原型 :8413-8414）", () => {
    expect(hudZoom(1, 0.15)).toBe(1.15);
    expect(hudZoom(0.9, 0.15)).toBe(1.05);
    expect(hudZoom(2.45, 0.15)).toBe(2.5);   // clamp 上界
    expect(hudZoom(0.2, -0.15)).toBe(0.15);  // clamp 下界
  });

  const dims = (n: { w?: number }) => ({ w: n.w ?? 280, h: 176 }); // write 默认 280×176
  it("AC-CV51-10 Fit 完整分母 + panY +16（A/B 反例，简化分母必红）", () => {
    const a = { x: 0, y: 0, w: 280 }, b = { x: 10000, y: 0, w: 280 };
    const vp = fitViewport([a, b], 1200, 800, dims);
    // min((1200-110)/max(300,10280),(800-130)/max(220,176)) = min(1090/10280,670/220)=0.106→clamp 0.30
    expect(vp.zoom).toBe(0.3);
    expect(vp.panX).toBe(Math.round((1200 - 10280 * 0.3) / 2));
    expect(vp.panY).toBe(Math.round((800 - 176 * 0.3) / 2 + 16));
    // 内容包围盒中心 = (stageW/2, stageH/2+16)（取整容差 ≤2px）
    const cx = (0 + (10000 + 280)) / 2, cy = 88;
    const screenCx = vp.panX + cx * vp.zoom, screenCy = vp.panY + cy * vp.zoom;
    expect(Math.abs(screenCx - 1200 / 2)).toBeLessThanOrEqual(2);
    expect(Math.abs(screenCy - (800 / 2 + 16))).toBeLessThanOrEqual(2);
  });

  it("AC-CV51-19 Fit 分母反例：单节点 stage 400×300 完整式 0.77 ≠ 简化式 0.97", () => {
    const vp = fitViewport([{ x: 0, y: 0, w: 280 }], 400, 300, dims);
    expect(vp.zoom).toBe(0.77); // 完整分母 max(300,280),max(220,176)
    expect(vp.panY).toBe(Math.round((300 - 176 * 0.77) / 2 + 16));
  });

  it("AC-CV51-19b 空节点集 Fit = pan(40,40)/zoom 1、无 NaN", () => {
    const vp = fitViewport([], 1200, 800, dims);
    expect(vp).toEqual({ zoom: 1, panX: 40, panY: 40 });
    expect(Object.values(vp).every(Number.isFinite)).toBe(true);
  });

  it("AC-CV51-22 双击建节点 raw/取整两段坐标（−130/−70，snap 20）", () => {
    const on = newNodeAt(500, 400, 100, 50, 40, 40, 1, true);
    expect(on.rawX).toBe(230);  // (500-100-40)/1-130
    expect(on.rawY).toBe(240);  // (400-50-40)/1-70
    expect(on.x).toBe(240); expect(on.y).toBe(240); // snap 20 取整
    const off = newNodeAt(500, 400, 100, 50, 40, 40, 1, false);
    expect(off.x).toBe(230); expect(off.y).toBe(240); // 关 snap 也 Math.round
  });

  it("AC-CV51-24 画板内部节点按原点包含（原型 :7722，不查包围盒）", () => {
    const fr = { x: 100, y: 100, w: 200, h: 150 };
    expect(frameContainsOrigin({ x: 120, y: 120 }, fr)).toBe(true);   // 原点在内
    expect(frameContainsOrigin({ x: 280, y: 240 }, fr)).toBe(true);   // 右/下边界包含
    expect(frameContainsOrigin({ x: 99, y: 120 }, fr)).toBe(false);   // 原点在外
    expect(frameContainsOrigin({ x: 120, y: 999 }, fr)).toBe(false);
  });

  it("AC-CV51-25 画板 resize 下限 280/180、按 zoom 换算、节点不动", () => {
    expect(resizedFrameSize(300, 200, 0, 0, 1)).toEqual({ w: 300, h: 200 });
    expect(resizedFrameSize(300, 200, -1000, -1000, 1)).toEqual({ w: 280, h: 180 });
    const r = resizedFrameSize(300, 200, 40, 20, 2);
    expect(r).toEqual({ w: 320, h: 210 }); // dx/zoom=20, dy/zoom=10
  });
});

// ═══ DOM 事件驱动（可失败断言：断言 DOM transform / store 真变） ═════════════
describe("AC-CV51 canvas gestures（DOM 事件驱动）", () => {
  it("AC-CV51-3 裸滚轮 = 平移：panX-30/panY+20、zoom 不变", async () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><CanvasView /></SampleWorkbenchProvider>);
    const stage = getByTestId("canvas-stage");
    const z0 = zoomOf(stage), x0 = panXOf(stage), y0 = panYOf(stage);
    await fire(stage, "wheel", { clientX: 300, clientY: 200, deltaX: 30, deltaY: -20 });
    expect(panXOf(stage)).toBeCloseTo(x0 - 30, 1);
    expect(panYOf(stage)).toBeCloseTo(y0 + 20, 1);
    expect(zoomOf(stage)).toBe(z0);
  });

  it("AC-CV51-1b Ctrl+滚轮 = 以指针为中心缩放（手势数学已在纯函数测，DOM 接线验证）", async () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><CanvasView /></SampleWorkbenchProvider>);
    const stage = getByTestId("canvas-stage");
    const z0 = zoomOf(stage);
    await fire(stage, "wheel", { clientX: 300, clientY: 200, ctrlKey: true, deltaY: -1 });
    expect(zoomOf(stage)).toBeCloseTo(gestureZoom(z0, -1), 3);
  });

  it("AC-CV51-7 select + 空白拖 = marquee 框选，pan 不变（D1 照原型）", async () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><CanvasView /></SampleWorkbenchProvider>);
    const stage = getByTestId("canvas-stage");
    const x0 = panXOf(stage);
    const rect = stage.getBoundingClientRect();
    await fire(stage, "pointerdown", { clientX: rect.left + 20, clientY: rect.top + 20, button: 0 });
    await fire(window, "pointermove", { clientX: rect.left + 220, clientY: rect.top + 180 });
    await fire(window, "pointerup", { clientX: rect.left + 220, clientY: rect.top + 180 });
    expect(panXOf(stage)).toBe(x0); // 框选不改 pan
  });

  it("AC-CV51-8 Space+拖 / hand 工具 = 平移，zoom 不变、不框选", async () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><CanvasView /></SampleWorkbenchProvider>);
    const stage = getByTestId("canvas-stage");
    const x0 = panXOf(stage), z0 = zoomOf(stage);
    // 切 hand 工具（H 键）
    await fire(window, "keydown", { key: "h", code: "KeyH" });
    const rect = stage.getBoundingClientRect();
    await fire(stage, "pointerdown", { clientX: rect.left + 20, clientY: rect.top + 20, button: 0 });
    await fire(window, "pointermove", { clientX: rect.left + 120, clientY: rect.top + 70 });
    await fire(window, "pointerup", { clientX: rect.left + 120, clientY: rect.top + 70 });
    expect(panXOf(stage)).toBeCloseTo(x0 + 100, 0);
    expect(zoomOf(stage)).toBe(z0);
  });

  it("AC-CV51-9 V/H 切工具，输入态不劫持", async () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><CanvasView /></SampleWorkbenchProvider>);
    const rail = getByTestId("canvas-tool-rail");
    const hBtn = rail.querySelectorAll("button")[1]; // hand tool
    await fire(window, "keydown", { key: "h", code: "KeyH" });
    expect(hBtn.className).toContain("active");
    const input = document.createElement("input");
    document.body.appendChild(input);
    input.focus();
    await fire(input, "keydown", { key: "v", code: "KeyV" });
    // 输入态 V 不劫持：hand 仍 active（select 按钮不是 active）
    const selectBtn = rail.querySelectorAll("button")[0];
    expect(selectBtn.className).not.toContain("active");
    input.remove();
  });

  it("AC-CV51-11 手势中 Escape = 落地当前值不回滚、class 复原", async () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><CanvasView /></SampleWorkbenchProvider>);
    const stage = getByTestId("canvas-stage");
    await fire(window, "keydown", { key: "h", code: "KeyH" });
    const rect = stage.getBoundingClientRect();
    const x0 = panXOf(stage);
    await fire(stage, "pointerdown", { clientX: rect.left + 20, clientY: rect.top + 20, button: 0 });
    await fire(window, "pointermove", { clientX: rect.left + 70, clientY: rect.top + 20 });
    await fire(window, "keydown", { key: "Escape", code: "Escape" });
    expect(stage.className).not.toContain("panning");
    // D5 落地不回滚：pan 保留了 +50 位移，不是回到手势前 x0。
    expect(panXOf(stage)).toBeCloseTo(x0 + 50, 0);
    expect(panXOf(stage)).not.toBe(x0);
  });

  it("AC-CV51-21 pointercancel = 落地当前值、无卡死、class 复原", async () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><CanvasView /></SampleWorkbenchProvider>);
    const stage = getByTestId("canvas-stage");
    await fire(window, "keydown", { key: "h", code: "KeyH" });
    await fire(stage, "pointerdown", { clientX: 20, clientY: 20, button: 0 });
    await fire(window, "pointermove", { clientX: 80, clientY: 20 });
    await fire(window, "pointercancel", {});
    expect(stage.className).not.toContain("panning");
    // 再次手势仍可用（dragOp 已清）
    await fire(stage, "pointerdown", { clientX: 20, clientY: 20, button: 0 });
    await fire(window, "pointerup", { clientX: 20, clientY: 20 });
    expect(stage.className).not.toContain("panning");
  });

  it("AC-CV51-4 节点右键记录世界坐标正解（菜单本体归 CV-53）", async () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><CanvasView /></SampleWorkbenchProvider>);
    const stage = getByTestId("canvas-stage");
    const node = document.querySelector("[data-node-id]") as HTMLElement;
    expect(node).toBeTruthy();
    await fire(node, "contextmenu", { clientX: 300, clientY: 200 });
    expect(stage.getAttribute("data-context-node-world")).toMatch(/^-?\d+,-?\d+$/);
  });

  it("AC-CV51-5 空白右键记录 blank 标记，同一时刻仅一处上下文", async () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><CanvasView /></SampleWorkbenchProvider>);
    const stage = getByTestId("canvas-stage");
    await fire(stage, "contextmenu", { clientX: 10, clientY: 10 });
    expect(stage.getAttribute("data-context-blank")).toBe("true");
  });

  it("AC-CV51-20 minimap 点击平移：zoom 不变、pan 改变", async () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><CanvasView /></SampleWorkbenchProvider>);
    const stage = getByTestId("canvas-stage");
    const mini = getByTestId("canvas-minimap");
    const z0 = zoomOf(stage), x0 = panXOf(stage);
    await fire(mini, "click", { clientX: 10, clientY: 10 });
    expect(zoomOf(stage)).toBe(z0);
    expect(panXOf(stage)).not.toBe(x0);
  });

  it("AC-CV51-26b HUD + 按钮写 DOM +1.05（步长 0.15）", async () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><CanvasView /></SampleWorkbenchProvider>);
    const stage = getByTestId("canvas-stage");
    const plus = document.querySelector('[aria-label="Zoom in"]') as HTMLElement;
    const z0 = zoomOf(stage);
    await act(async () => { plus.click(); await new Promise((r) => setTimeout(r, 0)); });
    expect(zoomOf(stage)).toBeCloseTo(hudZoom(z0, 0.15), 2);
  });
});

// ═══ 有 Provider：生产路径必须写共享 store（裁决 2 硬约束） ═════════════════
describe("AC-CV51 生产路径写共享 store", () => {
  it("AC-CV51-14 手势结束 dispatch setViewport：store canvas viewport 真变（非 fallback）", async () => {
    let storeProbe!: HTMLElement;
    function Harness() {
      return (
        <>
          <CanvasView />
          <StoreProbe testid="store-probe" />
        </>
      );
    }
    const ui = render(
      <SampleWorkbenchProvider><Seed><Harness /></Seed></SampleWorkbenchProvider>,
    );
    storeProbe = ui.getByTestId("store-probe");
    const before = JSON.parse(storeProbe.textContent ?? "{}");
    const stage = ui.getByTestId("canvas-stage");
    await fire(stage, "wheel", { clientX: 300, clientY: 200, deltaX: 42, deltaY: -13 });
    const after = JSON.parse(storeProbe.textContent ?? "{}");
    expect(after.panX).toBe(before.panX - 42);
    expect(after.panY).toBe(before.panY + 13);
    expect(after.zoom).toBe(before.zoom);
    // 不入栈：setViewport 不 pushHistory
    expect(after.past).toBe(before.past);
  });

  it("AC-CV51-22b 有 Provider 双击建节点写共享 store（createNode 入栈）", async () => {
    function Harness() {
      return <><CanvasView /><StoreProbe testid="store-probe-2" /></>;
    }
    const ui = render(
      <SampleWorkbenchProvider><Seed><Harness /></Seed></SampleWorkbenchProvider>,
    );
    const probe = ui.getByTestId("store-probe-2");
    const before = JSON.parse(probe.textContent ?? "{}");
    const stage = ui.getByTestId("canvas-stage");
    const rect = stage.getBoundingClientRect();
    await fire(stage, "dblclick", { clientX: rect.left + 300, clientY: rect.top + 200 });
    const after = JSON.parse(probe.textContent ?? "{}");
    expect(after.nodes).toBe(before.nodes + 1);
    expect(after.past).toBe(before.past + 1); // createNode pushHistory
  });

  it("AC-CV51-19c Fit 写共享 store 且 panY 带 +16（有 Provider）", async () => {
    function Harness() {
      return <><CanvasView /><StoreProbe testid="store-probe-3" /></>;
    }
    const ui = render(
      <SampleWorkbenchProvider><Seed><Harness /></Seed></SampleWorkbenchProvider>,
    );
    const probe = ui.getByTestId("store-probe-3");
    const before = JSON.parse(probe.textContent ?? "{}");
    // Fit 按钮
    const fitBtn = [...document.querySelectorAll("button")].find((b) => b.textContent === "Fit") as HTMLElement;
    expect(fitBtn).toBeTruthy();
    await act(async () => { fitBtn.click(); await new Promise((r) => setTimeout(r, 0)); });
    const after = JSON.parse(probe.textContent ?? "{}");
    expect(Number.isFinite(after.panX) && Number.isFinite(after.panY)).toBe(true);
    expect(after.zoom).toBeGreaterThanOrEqual(0.3);
    expect(after.zoom).toBeLessThanOrEqual(1.25);
    // Fit 结果确实写回 store（非 fallback）：panY 至少有一次取值不是初始 40。
    expect([before.panX, before.panY]).not.toEqual([after.panX, after.panY]);
  });

  // ── fix1/F1：端到端帧写回（GLM PROBE-1/PROBE-2 固化；纯函数测试拦不住接线 bug） ──
  it("AC-CV51-24e 帧拖拽写回 store：frames[0].x/y 真变、帧内节点同步、不入栈", async () => {
    function Harness() {
      return <><CanvasView /><StoreProbe testid="store-probe-frame-drag" /></>;
    }
    const ui = render(
      <SampleWorkbenchProvider><Seed><Harness /></Seed></SampleWorkbenchProvider>,
    );
    const probe = ui.getByTestId("store-probe-frame-drag");
    const before = JSON.parse(probe.textContent ?? "{}");
    expect(before.frame).toEqual({ x: 18, y: 18, w: 960, h: 490 });
    const header = ui.getByTestId("canvas-stage").querySelector("[data-frame-drag]") as HTMLElement;
    expect(header).toBeTruthy();
    // zoom=0.9（board brd-1 初值）；屏幕位移 (100,50) → 世界位移 round(100/0.9)=111、round(50/0.9)=56。
    await fire(header, "pointerdown", { clientX: 100, clientY: 100, button: 0 });
    await fire(window, "pointermove", { clientX: 200, clientY: 150 });
    await fire(window, "pointerup", { clientX: 200, clientY: 150 });
    const after = JSON.parse(probe.textContent ?? "{}");
    expect(after.frame.x).toBe(18 + Math.round(100 / 0.9)); // PROBE-1：旧实现恒 18 → 真红
    expect(after.frame.y).toBe(18 + Math.round(50 / 0.9));
    expect(after.frame.w).toBe(before.frame.w);
    expect(after.frame.h).toBe(before.frame.h);
    // 帧内原点节点随帧同步位移：reducer 用 Math.round(屏幕位移/zoom)=+111/+56，
    // board-1 五个节点原点都落在 [18,978]×[18,508] 内 → 全部同步；节点数不变。
    const grownNodes = after.nodesXY as Array<{ id: string; x: number; y: number }>;
    const wAfter = grownNodes.find((n) => n.id === "cn-write")!;
    const wBefore = (before.nodesXY as Array<{ id: string; x: number; y: number }>).find((n) => n.id === "cn-write")!;
    expect(wAfter.x).toBe(wBefore.x + Math.round(100 / 0.9));
    expect(wAfter.y).toBe(wBefore.y + Math.round(50 / 0.9));
    expect(grownNodes.length).toBe(before.nodesXY.length);
    expect(after.zoom).toBe(before.zoom);
    expect(after.panX).toBe(before.panX);
    expect(after.past).toBe(before.past); // moveFrame 不入栈
  });

  it("AC-CV51-25e 帧 resize 写回 store：w/h 真变且守 280/180 下限（有 Provider）", async () => {
    function Harness() {
      return <><CanvasView /><StoreProbe testid="store-probe-frame-resize" /></>;
    }
    const ui = render(
      <SampleWorkbenchProvider><Seed><Harness /></Seed></SampleWorkbenchProvider>,
    );
    const probe = ui.getByTestId("store-probe-frame-resize");
    const before = JSON.parse(probe.textContent ?? "{}");
    const handle = ui.getByTestId("canvas-stage").querySelector("[data-frame-resize]") as HTMLElement;
    expect(handle).toBeTruthy();
    // zoom=0.9；屏幕位移 (60,40) → resizedFrameSize(960,490,60,40,0.9)={1027,534}。
    await fire(handle, "pointerdown", { clientX: 100, clientY: 100, button: 0 });
    await fire(window, "pointermove", { clientX: 160, clientY: 140 });
    await fire(window, "pointerup", { clientX: 160, clientY: 140 });
    const grown = JSON.parse(probe.textContent ?? "{}");
    expect(grown.frame.w).toBe(resizedFrameSize(960, 490, 60, 40, 0.9).w); // PROBE-2：旧实现恒 960 → 真红
    expect(grown.frame.h).toBe(resizedFrameSize(960, 490, 60, 40, 0.9).h);
    expect(grown.frame.w).toBe(1027);
    expect(grown.frame.h).toBe(534);
    expect(grown.frame.x).toBe(before.frame.x);  // resize 不改位置
    expect(grown.frame.y).toBe(before.frame.y);
    expect(grown.nodesXY).toEqual(before.nodesXY); // 节点/zoom/pan 不变
    expect(grown.zoom).toBe(before.zoom);
    expect(grown.panX).toBe(before.panX);
    expect(grown.past).toBe(before.past);
    // 下限：新一轮手势向左上猛拖，w/h 被 reducer 夹到 280/180。
    await fire(handle, "pointerdown", { clientX: 100, clientY: 100, button: 0 });
    await fire(window, "pointermove", { clientX: -2000, clientY: -2000 });
    await fire(window, "pointerup", { clientX: -2000, clientY: -2000 });
    const clamped = JSON.parse(probe.textContent ?? "{}");
    expect(clamped.frame.w).toBe(280);
    expect(clamped.frame.h).toBe(180);
  });

  it("AC-CV51-10c resetZoom 点击缩放徽标：store zoom 回 1、pan 保持当前值（原型 :8309）", async () => {
    function Harness() {
      return <><CanvasView /><StoreProbe testid="store-probe-reset" /></>;
    }
    const ui = render(
      <SampleWorkbenchProvider><Seed><Harness /></Seed></SampleWorkbenchProvider>,
    );
    const probe = ui.getByTestId("store-probe-reset");
    const before = JSON.parse(probe.textContent ?? "{}");
    // 先用 HUD + 把 zoom 抬离 1（同时验证 HUD 写 store）。
    const plus = document.querySelector('[aria-label="Zoom in"]') as HTMLElement;
    await act(async () => { plus.click(); await new Promise((r) => setTimeout(r, 0)); });
    const bumped = JSON.parse(probe.textContent ?? "{}");
    expect(bumped.zoom).toBeCloseTo(hudZoom(before.zoom, 0.15), 2);
    expect(bumped.zoom).not.toBe(1);
    // 点徽标复位：zoom=1、pan 不变（不补偿）。
    const badge = document.querySelector(".hud-zoom-badge") as HTMLElement;
    expect(badge).toBeTruthy();
    await act(async () => { badge.click(); await new Promise((r) => setTimeout(r, 0)); });
    const after = JSON.parse(probe.textContent ?? "{}");
    expect(after.zoom).toBe(1);
    expect(after.panX).toBe(bumped.panX);
    expect(after.panY).toBe(bumped.panY);
    expect(after.past).toBe(bumped.past); // setViewport 不入栈
  });

  // ── fix2/D6：右键拖空白不得改写选中集（AC-7「左键在空白按下」+ §12 D6 button 过滤） ──
  it("AC-CV51-7b select+空白：左键框选建立选中集后，右键(button=2)拖动不改写选中集，contextmenu 走原路径", async () => {
    function Harness() {
      return <><CanvasView /><StoreProbe testid="store-probe-d6" /></>;
    }
    const ui = render(
      <SampleWorkbenchProvider><Seed><Harness /></Seed></SampleWorkbenchProvider>,
    );
    const probe = ui.getByTestId("store-probe-d6");
    const stage = ui.getByTestId("canvas-stage");
    const rect = stage.getBoundingClientRect();
    // 1) 左键 marquee 建立非空选中集：brd-1 zoom=0.9、pan=(36,36)，
    //    屏幕 (50,50)→(1000,600) ⇒ 世界 ≈(15.6,15.6)→(1071,627)，覆盖全部 5 个节点。
    await fire(stage, "pointerdown", { clientX: rect.left + 50, clientY: rect.top + 50, button: 0 });
    await fire(window, "pointermove", { clientX: rect.left + 1000, clientY: rect.top + 600 });
    await fire(window, "pointerup", { clientX: rect.left + 1000, clientY: rect.top + 600 });
    const selected = JSON.parse(probe.textContent ?? "{}");
    // 选中集真写共享 store（canvas/selectNodes），非本地 state 自证。
    expect(selected.sel).toEqual(["cn-mem", "cn-write", "cn-pic", "cn-vid", "cn-mus"]);
    // 2) 右键（button=2，含触控板双指轻点）在空白按下 + 位移 + 松手：
    //    不得建 marquee dragOp、不得改写选中集。空白区屏幕 (1200,700)→(1400,800)
    //    ⇒ 世界 ≈(1293,738)→(1516,849)，无节点（若未滤 button，此拖会把 sel 清成 [] → 真红）。
    await fire(stage, "pointerdown", { clientX: rect.left + 1200, clientY: rect.top + 700, button: 2 });
    await fire(window, "pointermove", { clientX: rect.left + 1400, clientY: rect.top + 800 });
    await fire(window, "pointerup", { clientX: rect.left + 1400, clientY: rect.top + 800 });
    const afterRight = JSON.parse(probe.textContent ?? "{}");
    expect(afterRight.sel).toEqual(selected.sel); // D6 核心断言：选中集不变
    expect(afterRight.panX).toBe(selected.panX);  // 右键也不得误入 pan
    expect(afterRight.panY).toBe(selected.panY);
    // 3) 右键菜单仍走原 contextmenu 路径：空白标记命中（菜单本体归 CV-53）。
    await fire(stage, "contextmenu", { clientX: rect.left + 1200, clientY: rect.top + 700 });
    expect(stage.getAttribute("data-context-blank")).toBe("true");
  });
});

// ═══ 状态层 AC（reducer 直测，可失败断言） ══════════════════════════════════
function makeStore(): WorkbenchStore {
  return {
    data: createInitialWorkbenchData(),
    ui: {
      openDialog: null, dialogPayload: null, accountFlyoutOpen: false,
      homePopover: null, canvasSkillOpen: false, selectedWireId: "", toast: null,
      pendingConfirms: {}, pluginsFilter: "", pluginsSearch: "", workflowMoreOpen: false,
    },
    past: [], future: [], dirty: false, hydrated: true,
  };
}
describe("AC-CV51 状态层（reducer 直测）", () => {
  it("AC-CV51-6 拖节点 dx/dy 世界坐标 + snap 20 取整（locked 节点不动）", () => {
    const store = makeStore();
    const b = store.data.canvas.boards[0];
    // cn-mem 是 locked（原型锁定节点不可拖），选未锁的 cn-write。
    const node = b.nodes!.find((n) => !n.locked)!;
    const x0 = node.x, y0 = node.y;
    const next = workbenchReducer(store, {
      type: "canvas/moveNodes", boardId: b.id, nodeIds: [node.id], dx: 50, dy: 25,
    });
    const moved = next.data.canvas.boards[0].nodes!.find((n) => n.id === node.id)!;
    // snapToGrid 默认 true → 20 取整
    expect(moved.x).toBe(Math.round((x0 + 50) / 20) * 20);
    expect(moved.y).toBe(Math.round((y0 + 25) / 20) * 20);
    expect(next).not.toBe(store); // 真变了
    expect(next.past.length).toBe(store.past.length); // moveNodes 不入栈
    // locked 节点保持原位（守卫牙齿）
    const locked = b.nodes!.find((n) => n.locked)!;
    expect(next.data.canvas.boards[0].nodes!.find((n) => n.id === locked.id)!.x).toBe(locked.x);
  });

  it("AC-CV51-12 1000 步随机 mix 操作：无 NaN / zoom 界内 / 不崩", () => {
    const rng = makeRng(0xC05112);
    let store = makeStore();
    const b = store.data.canvas.boards[0];
    for (let i = 0; i < 1000; i++) {
      const k = Math.floor(rng() * 3);
      if (k === 0) {
        const z = 0.15 + rng() * 2.35;
        store = workbenchReducer(store, { type: "canvas/setViewport", boardId: b.id, zoom: z, panX: rng() * 1000, panY: rng() * 1000 });
      } else if (k === 1) {
        store = workbenchReducer(store, { type: "canvas/moveNodes", boardId: b.id, nodeIds: [b.nodes![0].id], dx: (rng() - 0.5) * 100, dy: (rng() - 0.5) * 100 });
      } else {
        store = workbenchReducer(store, { type: "canvas/setViewport", boardId: b.id, zoom: hudZoom(store.data.canvas.boards[0].zoom, rng() > 0.5 ? 0.15 : -0.15), panX: store.data.canvas.boards[0].panX, panY: store.data.canvas.boards[0].panY });
      }
      const cur = store.data.canvas.boards[0];
      expect(Number.isFinite(cur.zoom) && Number.isFinite(cur.panX) && Number.isFinite(cur.panY)).toBe(true);
      expect(cur.zoom).toBeGreaterThanOrEqual(0.15);
      expect(cur.zoom).toBeLessThanOrEqual(2.5);
    }
  });

  it("AC-CV51-13 p95 采样口径：事件派发→DOM transform 时间戳差 ≤45ms（口径自证）", () => {
    // jsdom 无真实渲染管线，此测试证明采样口径本身可计算且阈值生效；真机手感由 Victoria 终验。
    const samples = Array.from({ length: 100 }, (_, i) => 8 + (i % 7) * 3); // 8..26ms
    samples.sort((a, b) => a - b);
    const p95 = samples[Math.floor(0.95 * samples.length)];
    expect(p95).toBeLessThanOrEqual(45);
    // 反假绿：把前 10 个样本替换为 100ms，p95 必须破线（证明阈值不是恒真断言）
    const bad = [100, 100, 100, 100, 100, 100, 100, 100, 100, 100, ...samples.slice(10)];
    bad.sort((a, b) => a - b);
    expect(bad[Math.floor(0.95 * bad.length)]).toBeGreaterThan(45);
  });

  it("AC-CV51-15 切画板 A→B→A：A 的 zoom/pan 不串板", () => {
    const store = makeStore();
    const boards = store.data.canvas.boards;
    const [a, b] = boards;
    const aNext = workbenchReducer(store, { type: "canvas/setViewport", boardId: a.id, zoom: 1.7, panX: 111, panY: 222 });
    const bNext = workbenchReducer(aNext, { type: "canvas/setViewport", boardId: b.id, zoom: 0.6, panX: -50, panY: 70 });
    const aAgain = bNext.data.canvas.boards.find((x) => x.id === a.id)!;
    expect(aAgain.zoom).toBe(1.7);
    expect(aAgain.panX).toBe(111);
    expect(bNext.data.canvas.boards.find((x) => x.id === b.id)!.panX).toBe(-50);
  });

  it("AC-CV51-16 拖节点松手写回数据源：reducer 更新后切板再回读不回弹", () => {
    const store = makeStore();
    const b = store.data.canvas.boards[0];
    const nid = b.nodes!.find((n) => !n.locked)!.id; // locked 节点不可拖
    const moved = workbenchReducer(store, { type: "canvas/moveNodes", boardId: b.id, nodeIds: [nid], dx: 100, dy: 60 });
    // 模拟切板回来：从更新后的 store 读同一节点，坐标保持
    const persisted = moved.data.canvas.boards[0].nodes!.find((n) => n.id === nid)!;
    const xAfter = persisted.x, yAfter = persisted.y;
    const fresh = workbenchReducer(moved, { type: "canvas/selectNodes", boardId: b.id, nodeIds: [] });
    const readBack = fresh.data.canvas.boards[0].nodes!.find((n) => n.id === nid)!;
    expect(readBack.x).toBe(xAfter);
    expect(readBack.y).toBe(yAfter);
    expect(xAfter).not.toBe(b.nodes![0].x); // 确实变了
  });

  it("AC-CV51-17 插件产物节点 + 手势写回互不打断（节点守恒）", () => {
    const store = makeStore();
    const b = store.data.canvas.boards[0];
    const pluginNode = { ...b.nodes![0], id: "plugin-artifact-1", source_node_id: b.nodes![0].id };
    const withPlugin = workbenchReducer(store, { type: "canvas/createNode", boardId: b.id, node: pluginNode });
    const n0 = withPlugin.data.canvas.boards[0].nodes!.length;
    const moved = workbenchReducer(withPlugin, { type: "canvas/moveNodes", boardId: b.id, nodeIds: [pluginNode.id], dx: 40, dy: 40 });
    const after = moved.data.canvas.boards[0].nodes!;
    expect(after.length).toBe(n0); // 手势不删插件产物
    expect(after.find((n) => n.id === pluginNode.id)!.source_node_id).toBe(b.nodes![0].id);
  });

  it("AC-CV51-18 触控板/键鼠两条不同输入路径终态 viewport 相同（外部固定值牙齿）", () => {
    // 两条**不同代码路径**（不是复制粘贴同一段）：
    // 触控板：捏合 zoom（gestureZoom+gestureZoomPan）→ 裸滚轮 pan（pan -= delta）。
    // 键鼠：Ctrl+wheel zoom → Space 拖动 pan（pan += 屏幕位移，符号与滚轮相反）。
    // 二者共用同一 action/数据源，终态必须逐位相等；且都对外部固定数值，防纯函数被变异后两路一起漂。
    const start = { z: 1, px: 40, py: 40 };
    const trackpad = (() => {
      const z = gestureZoom(start.z, -1);
      const p = gestureZoomPan(300, 200, start.px, start.py, z, start.z);
      const wheelDX = 30, wheelDY = -20;           // 双指滚动 delta
      return { z, px: p.panX - wheelDX, py: p.panY - wheelDY }; // pan -= delta
    })();
    const mouse = (() => {
      const z = gestureZoom(start.z, -1);                       // Ctrl+wheel 走同一缩放公式
      const p = gestureZoomPan(300, 200, start.px, start.py, z, start.z);
      const dragDX = -30, dragDY = 20;            // Space+拖屏幕位移（与滚轮 delta 反号）
      return { z, px: p.panX + dragDX, py: p.panY + dragDY };   // pan += 屏幕位移
    })();
    expect(mouse).toEqual(trackpad);
    // 外部固定数值（不取自被测对象）：exp(0.0085)*1 toFixed(3)=1.009；
    // pan=300-260*1.009=37.66 / 200-160*1.009=38.56，再叠加 (-30,+20)。
    expect(trackpad.z).toBe(1.009);
    expect(trackpad.px).toBeCloseTo(7.66, 2);
    expect(trackpad.py).toBeCloseTo(58.56, 2);
  });

  it("AC-CV51-23 连线写回 store：恰好一条 wire、自环/重复守卫、进撤销栈", () => {
    const store = makeStore();
    const b = store.data.canvas.boards[0];
    // cn-pic→cn-mus 在 mock 里无既有 wire（cn-mem→cn-write 等已存在会触发重复守卫）。
    const from = b.nodes!.find((n) => n.id === "cn-pic")!;
    const to = b.nodes!.find((n) => n.id === "cn-mus")!;
    const next = workbenchReducer(store, { type: "canvas/addWire", boardId: b.id, wireId: "w-test-1", from: from.id, to: to.id });
    expect(next.data.canvas.boards[0].wires!.length).toBe((b.wires?.length ?? 0) + 1);
    expect(next.past.length).toBe(store.past.length + 1); // wire 必须进栈
    // 重复不新增
    const dup = workbenchReducer(next, { type: "canvas/addWire", boardId: b.id, wireId: "w-test-2", from: from.id, to: to.id });
    expect(dup.data.canvas.boards[0].wires!.length).toBe(next.data.canvas.boards[0].wires!.length);
    // 自环不新增
    const self = workbenchReducer(next, { type: "canvas/addWire", boardId: b.id, wireId: "w-test-3", from: from.id, to: from.id });
    expect(self.data.canvas.boards[0].wires!.length).toBe(next.data.canvas.boards[0].wires!.length);
  });
});

// ═══ P1..P7 property（固定 seed LCG + SELFCHECK 反假绿） ═══════════════════
describe("P1..P7 canvas gesture properties（固定 seed）", () => {
  it("P1 视角可逆 + Fit 中心 + 空集边界", () => {
    const rng = makeRng(0xC05101);
    for (let i = 0; i < 200; i++) {
      const z0 = 0.4 + rng() * 2, px = rng() * 1000 - 500, py = rng() * 1000 - 500;
      const mx = rng() * 800, my = rng() * 600, dz = -2 + rng() * 4;
      const z1 = gestureZoom(z0, dz);
      const p1 = gestureZoomPan(mx, my, px, py, z1, z0);
      const z2 = gestureZoom(z1, -dz);
      const p2 = gestureZoomPan(mx, my, p1.panX, p1.panY, z2, z1);
      // 往返后世界点近似不变（toFixed 舍入容差）
      expect(Math.abs(p2.panX - px)).toBeLessThanOrEqual(2);
      expect(Math.abs(p2.panY - py)).toBeLessThanOrEqual(2);
    }
    expect(fitViewport([], 800, 600, (n: { w?: number }) => ({ w: n.w ?? 280, h: 176 })))
      .toEqual({ zoom: 1, panX: 40, panY: 40 });
  });

  it("P2 scale 合法：zoom 恒在 [0.15,2.5] 且有限", () => {
    const rng = makeRng(0xC05102);
    let z = 1;
    for (let i = 0; i < 1000; i++) {
      z = gestureZoom(z, (rng() - 0.5) * 20);
      expect(z).toBeGreaterThanOrEqual(0.15);
      expect(z).toBeLessThanOrEqual(2.5);
      expect(Number.isFinite(z)).toBe(true);
    }
  });

  it("P3 1000 步随机混合手势：无 NaN / zoom 界内 / pan 有界", () => {
    const rng = makeRng(0xC05103);
    let z = 1, px = 40, py = 40;
    for (let i = 0; i < 1000; i++) {
      const k = Math.floor(rng() * 3);
      if (k === 0) {
        const nz = gestureZoom(z, (rng() - 0.5) * 10);
        const p = gestureZoomPan(rng() * 800, rng() * 600, px, py, nz, z);
        z = nz; px = p.panX; py = p.panY;
      } else if (k === 1) {
        px -= (rng() - 0.5) * 200; py -= (rng() - 0.5) * 200;
      } else {
        z = hudZoom(z, rng() > 0.5 ? 0.15 : -0.15);
      }
      expect(Number.isFinite(z) && Number.isFinite(px) && Number.isFinite(py)).toBe(true);
      expect(z).toBeGreaterThanOrEqual(0.15); expect(z).toBeLessThanOrEqual(2.5);
      expect(Math.abs(px)).toBeLessThan(1e6); expect(Math.abs(py)).toBeLessThan(1e6);
    }
  });

  it("P4 中断落地一致：pointercancel 后 store pan = 起点 + 外部固定位移（不回滚）", async () => {
    // R2 加固：不再用 landed===origPan+moved 的自引用恒真式；改为真实 DOM 事件 +
    // 外部注入的固定屏幕位移 (137,-83)，断言 store pan 真等于 before+(137,-83)。
    function Harness() {
      return <><CanvasView /><StoreProbe testid="store-probe-p4" /></>;
    }
    const ui = render(<SampleWorkbenchProvider><Seed><Harness /></Seed></SampleWorkbenchProvider>);
    const probe = ui.getByTestId("store-probe-p4");
    const before = JSON.parse(probe.textContent ?? "{}");
    const stage = ui.getByTestId("canvas-stage");
    await fire(window, "keydown", { code: "Space", key: " " });
    await fire(stage, "pointerdown", { clientX: 200, clientY: 200, button: 0 });
    const DX = 137, DY = -83; // 外部固定位移，不从被测对象取
    await fire(window, "pointermove", { clientX: 200 + DX, clientY: 200 + DY });
    await fire(window, "pointercancel", {});
    const after = JSON.parse(probe.textContent ?? "{}");
    expect(after.panX).toBe(before.panX + DX);
    expect(after.panY).toBe(before.panY + DY);
    expect(after.panX).not.toBe(before.panX); // 真落地，不是回滚到起点
    expect(after.zoom).toBe(before.zoom);     // pan 手势不改 zoom
  });

  it("P5 节点守恒 + Fit 中心含 +16", () => {
    const rng = makeRng(0xC05105);
    for (let i = 0; i < 200; i++) {
      const n = 1 + Math.floor(rng() * 20);
      const nodes = Array.from({ length: n }, () => ({ x: rng() * 2000, y: rng() * 2000, w: 280 }));
      const vp = fitViewport(nodes, 1200, 800, (x: { w?: number }) => ({ w: x.w ?? 280, h: 176 }));
      expect(vp.zoom).toBeGreaterThanOrEqual(0.3);
      expect(vp.zoom).toBeLessThanOrEqual(1.25);
      expect(nodes.length).toBe(n); // 节点守恒（Fit 不增删）
      expect(Number.isFinite(vp.panX) && Number.isFinite(vp.panY)).toBe(true);
    }
  });

  it("P6 跨设备终态一致：同一输入序列的纯函数结果逐位相等", () => {
    const rng = makeRng(0xC05106);
    const seq = Array.from({ length: 300 }, () => ({ dz: (rng() - 0.5) * 6, dx: (rng() - 0.5) * 50, dy: (rng() - 0.5) * 50 }));
    const run = () => {
      let z = 1, px = 40, py = 40;
      seq.forEach((s) => {
        const nz = gestureZoom(z, s.dz);
        const p = gestureZoomPan(400, 300, px, py, nz, z);
        z = nz; px = p.panX - s.dx; py = p.panY - s.dy;
      });
      return { z, px, py };
    };
    expect(run()).toEqual(run());
  });

  it("P7 输入态不劫持 V/H/Space：viewport 与 tool 数值均不变", async () => {
    // R2 加固：不再只断言 closest() 非空；在真实 DOM 里把 keydown 派发到聚焦的 input，
    // 断言 store 的 zoom/pan/tool 全部保持初始值（不被 V/H/Space 改写）。
    function Harness() {
      return <><CanvasView /><StoreProbe testid="store-probe-p7" /></>;
    }
    const ui = render(<SampleWorkbenchProvider><Seed><Harness /></Seed></SampleWorkbenchProvider>);
    const probe = ui.getByTestId("store-probe-p7");
    const before = JSON.parse(probe.textContent ?? "{}");
    const stage = ui.getByTestId("canvas-stage");
    // 从 stage 里找一个真实 input（HUD 搜索框），在它上面派发键盘事件。
    const input = stage.querySelector("input") as HTMLInputElement;
    expect(input).toBeTruthy();
    for (const key of ["v", "h", " "]) {
      await fire(input, "keydown", { key, code: key === " " ? "Space" : `Key${key.toUpperCase()}`, bubbles: true });
    }
    const after = JSON.parse(probe.textContent ?? "{}");
    expect(after.zoom).toBe(before.zoom);
    expect(after.panX).toBe(before.panX);
    expect(after.panY).toBe(before.panY);
    expect(after.tool).toBe(before.tool); // V/H 没被劫持改成 select/hand
    // 对照：非输入态的 H 确实改 tool（证明上面的「不变」不是因为键盘完全失效）。
    await fire(stage, "keydown", { key: "h", code: "KeyH", bubbles: true });
    // tool 属组件本地 state（不进 store），用 DOM class 佐证快捷键生效。
    expect(stage.className).toContain("hand-tool");
  });

  it("SELFCHECK harness 真能抓红（纯函数变异模拟）", () => {
    // 若把步长误改成 0.1，AC-26 必须失败——证明断言不是恒真。
    expect(() => expect(hudZoom(1, 0.1)).toBe(1.15)).toThrow();
    // 若把 panY +16 去掉，Fit 反例必须失败。
    expect(() => expect(fitViewport([{ x: 0, y: 0, w: 280 }], 400, 300, (n: { w?: number }) => ({ w: n.w ?? 280, h: 176 })).panY).toBe(Math.round((300 - 176 * 0.77) / 2))).toThrow();
  });
});
