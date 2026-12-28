// cv75-fuzz-property.test.tsx — CV-75 资产/日历/画布/全局 P2 确定性随机点击（fuzz）+ property 不变量
//
// 依据：规格 §9（_specs/cv75-asset-calendar-canvas-p2-spec-20261221.md，sha ad41eab2…）、
// 实现简报 §4、INV-75-01..12。范式沿用 cv50/cv73-fuzz-property.test.tsx，并按要求把
// CanvasView 纳入挂载视图表（cv50 的 VIEWS 表不含 canvas）。
//
// 反假绿设计（缺一不可）：
//   1. 固定 PRNG = mulberry32，三颗种子 0xC75_00001 / 0xC75_00002 / 0xC75_00003，各 ≥60 步
//      （总 ≥180），动作序列可复现并写 actionLog。
//   2. 每步四零：blank=0（fuzz-root 非空 + probe 存活）、overlap_dialog<=1（dialog[open]）、
//      js_error=0（window error/unhandledrejection）、stuck 如实计数（不伪造为 0）。
//   3. Property 不变量：serialize→hydrate 往返（非 null + ≥27 顶层字段）、past<=25 且快照
//      无 undefined、各 id 集合无重复键、activeNav/viewMode/libraryViewMode 合法、
//      zoom∈[0.15,2.5] 且 x/y 有限无 NaN、无真实 key 形态（sk-/AIza≥8 位）、dialog 互斥。
//   4. SELFCHECK：直接调用同一个 checkInvariants 验证它真能抓白屏/重叠/probe 消失/JS 异常/
//      past 溢出/重复 id，否则「全绿」无意义。
//
// 口径：全程 mock，零真实网络 / 零真实凭据；真机 p95 归 CV-54，本卡不测不伪造。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SampleWorkbenchProvider } from "./sample-fixture";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  useWorkbenchData,
  useWorkbenchDispatch,
  useWorkbenchStore,
} from "../src/components/state/WorkbenchProvider";
import { STORAGE_KEY } from "../src/components/AuthGate";
import { DialogHost } from "../src/components/dialogs/DialogHost";
import { LibraryView } from "../src/components/views/library";
import { CalendarView } from "../src/components/views/calendar";
import { CanvasView } from "../src/components/views/canvas";
import { ProjectView } from "../src/components/views/project";
import { hydrateWorkbench, serializeWorkbench } from "../src/components/state/persist";
import { buildEnvelope, stringifyEnvelope } from "../src/components/state/localSave";
import { registerNavigator } from "../src/components/navigate";
import type { WorkbenchData, WorkbenchStore } from "../src/components/state/types";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// ── 确定性 PRNG（mulberry32，规格 §9 指定） ──────────────────────────────────
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T,>(rng: () => number, xs: readonly T[]): T => xs[Math.floor(rng() * xs.length)];

const SEEDS = [0xc75_00001, 0xc75_00002, 0xc75_00003] as const;

// 怪输入池：空、空白、HTML 注入、SQL 片段、Emoji、500 字符、@ 结尾、换行、-1、1.5e999 等。
const WEIRD_INPUTS = [
  "",
  "   ",
  "XHS",
  "no-match-zzz",
  "<script>alert(1)</script>",
  "'--",
  "' OR 1=1 --",
  "😀😀😀",
  "a".repeat(500),
  "日本語テスト",
  "\n\t",
  "0",
  "-1",
  "1.5e999",
  "999999999999999999999",
  "tail @",
  "line1\nline2",
] as const;

const FILE_NAMES = ["fuzz.png", "fuzz.md", "fuzz.mp3", "fuzz.mp4", "fuzz.bin"] as const;
const FILE_TYPES = ["image/png", "text/markdown", "audio/mpeg", "video/mp4", "application/octet-stream"] as const;

// 挂载视图表（规格 §9：**CanvasView 必须在此表**）。
const VIEWS = {
  library: LibraryView,
  calendar: CalendarView,
  canvas: CanvasView,
  project: ProjectView,
} as const;
type ViewName = keyof typeof VIEWS;
const VIEW_NAMES = Object.keys(VIEWS) as ViewName[];

// 合法枚举集合（property 用）。
const PAGE_IDS = [
  "home", "project", "studio", "canvas", "library", "calendar", "campaigns",
  "persona", "workflows", "community", "plugins", "settings",
] as const;
const CAL_VIEWS = ["month", "week", "agenda"] as const;
const LIB_VIEWS = ["grid", "list"] as const;

// 真实 key 形态探针：全程序列化文本不得出现。
const REAL_KEY_SHAPES = [/sk-[A-Za-z0-9_-]{8,}/, /AIza[A-Za-z0-9_-]{8,}/];

// ── 最小 store 投影：只放 property 需要的字段（每步都校验，代价可控） ─────────
interface Probe {
  activeNav: string;
  viewMode: string;
  libraryViewMode: string;
  past: number;
  future: number;
  dirty: boolean;
  pastDefined: boolean;
  libraryIds: string[];
  selectedIds: string[];
  eventIds: string[];
  nodeIds: string[];
  nodeSelected: string[];
  skillIds: string[];
  zoom: number[];
  pan: number[][];
  nodeXY: number[][];
  dialogOpen: string | null;
}

function buildProbe(data: WorkbenchData, store: WorkbenchStore): Probe {
  const boards = (data.canvas?.boards ?? []) as Array<{
    zoom?: number;
    panX?: number;
    panY?: number;
    selectedNodeIds?: string[];
    nodes?: Array<{ id: string; x?: number; y?: number }>;
  }>;
  const allNodes = boards.flatMap((b) => b.nodes ?? []);
  return {
    activeNav: String(data.activeNav),
    viewMode: String(data.calendar?.viewMode ?? ""),
    libraryViewMode: String(data.libraryViewMode ?? ""),
    past: store.past.length,
    future: store.future.length,
    dirty: Boolean(store.dirty),
    pastDefined: store.past.every((p) => Boolean(p && (p as { snapshot?: unknown }).snapshot)),
    libraryIds: (data.library ?? []).map((a) => a.id),
    selectedIds: data.librarySelectedIds ?? [],
    eventIds: (data.calendar?.events ?? []).map((e) => e.id),
    nodeIds: allNodes.map((n) => n.id),
    nodeSelected: boards.flatMap((b) => b.selectedNodeIds ?? []),
    skillIds: (data.canvas?.skills ?? []).map((s) => s.id),
    zoom: boards.map((b) => Number(b.zoom ?? 1)),
    pan: boards.map((b) => [Number(b.panX ?? 0), Number(b.panY ?? 0)]),
    nodeXY: allNodes.map((n) => [Number(n.x ?? 0), Number(n.y ?? 0)]),
    dialogOpen: store.ui.openDialog ?? null,
  };
}

function FuzzProbe() {
  const data = useWorkbenchData();
  const store = useWorkbenchStore();
  return (
    <>
      <span data-testid="fuzz-probe">{JSON.stringify(buildProbe(data, store))}</span>
      <span data-testid="fuzz-snapshot">{JSON.stringify(data)}</span>
    </>
  );
}

/// 弹窗开器（放在 fuzz-root 之外，避免白屏判据被常驻按钮削弱）。
function DialogLaunchers() {
  const dispatch = useWorkbenchDispatch();
  return (
    <div data-testid="fuzz-launchers">
      <button
        type="button"
        data-testid="fuzzOpenAssetDetail"
        onClick={() => dispatch({ type: "ui/openDialog", id: "assetDetailDialog", payload: { assetId: "lib-1" } })}
      >
        detail
      </button>
      <button
        type="button"
        data-testid="fuzzOpenPlugin"
        onClick={() => dispatch({ type: "ui/openDialog", id: "pluginConfigDialog", payload: { pluginId: "plg-xhs" } })}
      >
        plugin
      </button>
      <button
        type="button"
        data-testid="fuzzOpenCalendar"
        onClick={() => dispatch({ type: "ui/openDialog", id: "calendarDialog", payload: { editingId: "ev-1" } })}
      >
        cal
      </button>
      <button
        type="button"
        data-testid="fuzzOpenCalendarNew"
        onClick={() => dispatch({ type: "ui/openDialog", id: "calendarDialog", payload: { date: "2026-12-22" } })}
      >
        calnew
      </button>
    </div>
  );
}

const roots: Root[] = [];
const containers: HTMLElement[] = [];
let jsErrors: string[] = [];
const onError = (e: ErrorEvent) => jsErrors.push(`error: ${e.message}`);
const onReject = (e: PromiseRejectionEvent) => jsErrors.push(`rejection: ${String(e.reason)}`);

function teardownMounted(): void {
  for (const r of roots) {
    try {
      r.unmount();
    } catch {
      /* already unmounted */
    }
  }
  for (const c of containers) c.remove();
  roots.length = 0;
  containers.length = 0;
}

function mountFuzz(view: ViewName): HTMLElement {
  // 同一时刻只允许一个挂载树：否则 document 级的 dialog[open] / fuzz-probe 会跨树串台。
  teardownMounted();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  containers.push(container);
  const View = VIEWS[view];
  act(() => {
    root.render(
      <SampleWorkbenchProvider>
        <div data-testid="fuzz-probe-wrap"><FuzzProbe /></div>
        <DialogHost>
          <div data-testid="fuzz-root"><View /></div>
          <DialogLaunchers />
        </DialogHost>
      </SampleWorkbenchProvider>,
    );
  });
  return container;
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

// 每步重收集存活可交互元素（避开 detached 节点与 disabled）。
function collectTargets(root: HTMLElement): HTMLElement[] {
  return Array.from(
    root.querySelectorAll<HTMLElement>("button[data-testid], input[data-testid], select[data-testid], textarea[data-testid]"),
  ).filter((el) => !el.hasAttribute("disabled") && el.getAttribute("aria-hidden") !== "true");
}

async function clickEl(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.click();
    await tick();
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

async function pickFiles(el: HTMLElement, files: Array<{ name: string; type: string }>): Promise<void> {
  await act(async () => {
    Object.defineProperty(el, "files", {
      value: { ...files, length: files.length, item: (i: number) => files[i] ?? null },
      configurable: true,
    });
    el.dispatchEvent(new Event("change", { bubbles: true }));
    await tick();
  });
}

async function fire(el: Element | Window, type: string, init: Record<string, unknown> = {}): Promise<void> {
  await act(async () => {
    const base = { bubbles: true, cancelable: true, ...init };
    let ev: Event;
    if (type.startsWith("key")) ev = new KeyboardEvent(type, base as KeyboardEventInit);
    else if (type === "wheel") ev = new WheelEvent(type, base as WheelEventInit);
    else if (type.startsWith("pointer")) {
      const P = (window.PointerEvent ?? window.MouseEvent) as unknown as { new (t: string, i?: object): Event };
      ev = new P(type, base);
    } else ev = new MouseEvent(type, base as MouseEventInit);
    (el as EventTarget).dispatchEvent(ev);
    await tick();
  });
}

// ── 不变量判据（每步 + 往返关键步；SELFCHECK 复用同一函数） ──────────────────
function readProbe(): Probe {
  const el = document.querySelector<HTMLElement>('[data-testid="fuzz-probe"]');
  if (!el) throw new Error("fuzz-probe 消失（React 整树崩）");
  try {
    return JSON.parse(el.textContent ?? "null") as Probe;
  } catch (e) {
    throw new Error(`probe 状态不可解析 → ${String(e)}`);
  }
}

const uniq = (xs: string[]) => new Set(xs).size === xs.length;

function checkInvariants(step: number, lastAction: string, opts: { roundtrip?: boolean } = {}): Probe {
  const ctx = `step=${step} lastAction=${lastAction}`;
  // 1) blank=0：probe 存活 + fuzz-root 非空
  const probeEl = document.querySelector<HTMLElement>('[data-testid="fuzz-probe"]');
  expect(probeEl, `${ctx}: blank≠0（probe 消失 → React 整树崩）`).toBeTruthy();
  const root = document.querySelector<HTMLElement>('[data-testid="fuzz-root"]');
  expect(root, `${ctx}: blank≠0（fuzz-root 消失）`).toBeTruthy();
  expect(root!.childElementCount, `${ctx}: blank≠0（白屏，主区无子节点）`).toBeGreaterThan(0);
  // 2) overlap_dialog<=1
  const dialogs = document.querySelectorAll("dialog[open]").length;
  expect(dialogs, `${ctx}: overlap_dialog>1（${dialogs} 个 dialog[open]）`).toBeLessThanOrEqual(1);
  // 3) js_error=0
  expect(jsErrors, `${ctx}: js_error≠0 → ${jsErrors.join(" | ")}`).toEqual([]);

  const p = readProbe();
  // 4) property 不变量
  expect(p.past, `${ctx}: INV-75-02 违反 past=${p.past} > 25`).toBeLessThanOrEqual(25);
  expect(p.pastDefined, `${ctx}: past 含 undefined snapshot`).toBe(true);
  expect(uniq(p.libraryIds), `${ctx}: INV-75-04 library[].id 重复`).toBe(true);
  expect(uniq(p.selectedIds), `${ctx}: INV-75-04 librarySelectedIds 重复`).toBe(true);
  expect(uniq(p.eventIds), `${ctx}: INV-75-04 calendar.events[].id 重复`).toBe(true);
  expect(uniq(p.nodeIds), `${ctx}: INV-75-04 canvas nodes id 重复`).toBe(true);
  expect(uniq(p.nodeSelected), `${ctx}: INV-75-04 selectedNodeIds 重复`).toBe(true);
  expect(uniq(p.skillIds), `${ctx}: INV-75-04 canvas.skills[].id 重复`).toBe(true);
  expect((PAGE_IDS as readonly string[]).includes(p.activeNav), `${ctx}: activeNav 非法 "${p.activeNav}"`).toBe(true);
  expect((CAL_VIEWS as readonly string[]).includes(p.viewMode), `${ctx}: calendar.viewMode 非法 "${p.viewMode}"`).toBe(true);
  expect((LIB_VIEWS as readonly string[]).includes(p.libraryViewMode), `${ctx}: libraryViewMode 非法 "${p.libraryViewMode}"`).toBe(true);
  for (const z of p.zoom) {
    expect(Number.isFinite(z), `${ctx}: zoom 非有限值 ${z}`).toBe(true);
    expect(z, `${ctx}: zoom 下越界 ${z}`).toBeGreaterThanOrEqual(0.15);
    expect(z, `${ctx}: zoom 上越界 ${z}`).toBeLessThanOrEqual(2.5);
  }
  for (const [x, y] of p.nodeXY) {
    expect(Number.isFinite(x) && Number.isFinite(y), `${ctx}: 节点坐标 NaN (${x},${y})`).toBe(true);
  }
  for (const pair of p.pan) {
    expect(pair.every((v) => Number.isFinite(v)), `${ctx}: pan NaN`).toBe(true);
  }
  const flat = JSON.stringify(p);
  for (const shape of REAL_KEY_SHAPES) {
    expect(shape.test(flat), `${ctx}: INV-75-11 违反（probe 出现 key 形态 ${shape}）`).toBe(false);
  }

  // 关键步：serialize → hydrate 往返 + 落盘文本无 key 形态
  if (opts.roundtrip) {
    const snap = document.querySelector<HTMLElement>('[data-testid="fuzz-snapshot"]');
    expect(snap, `${ctx}: 缺 fuzz-snapshot`).toBeTruthy();
    const data = JSON.parse(snap!.textContent ?? "null") as WorkbenchData;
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
    expect(hydrated, `${ctx}: serialize→hydrate 返回 null（往返断链）`).toBeTruthy();
    const keys = Object.keys(hydrated!.data as unknown as Record<string, unknown>);
    expect(keys.length, `${ctx}: 往返顶层字段 < 27（实测 ${keys.length}）`).toBeGreaterThanOrEqual(27);
    for (const k of ["library", "calendar", "canvas", "studio", "settings", "plugins"]) {
      expect(keys, `${ctx}: 往返丢字段 ${k}`).toContain(k);
    }
    const payload = stringifyEnvelope(
      buildEnvelope(
        { data, ui: {} as never, past: [], future: [], dirty: false, hydrated: true },
        "2026-12-21T00:00:00.000Z",
      ),
    );
    for (const shape of REAL_KEY_SHAPES) {
      expect(shape.test(payload), `${ctx}: INV-75-11 违反（落盘文本出现 key 形态 ${shape}）`).toBe(false);
    }
  }
  return p;
}

beforeEach(() => {
  jsErrors = [];
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onReject);
  registerNavigator(() => {});
  localStorage.clear();
  localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify({ auth: { signedIn: true, user: { name: "Maya Lin", email: "maya@example.invalid", initial: "M" } } }),
  );
});

afterEach(() => {
  window.removeEventListener("error", onError);
  window.removeEventListener("unhandledrejection", onReject);
  for (const r of roots) {
    try { r.unmount(); } catch { /* already unmounted */ }
  }
  for (const c of containers) c.remove();
  roots.length = 0;
  containers.length = 0;
  registerNavigator(() => {});
});

// ── 动作分发：按标签选真实 DOM 语义（button/select/input/textarea） ──────────
async function actOn(el: HTMLElement, rng: () => number): Promise<string> {
  const tag = el.tagName.toLowerCase();
  const tid = el.dataset.testid ?? "(no-id)";
  if (tag === "button") {
    await clickEl(el);
    return `click:${tid}`;
  }
  if (tag === "select") {
    const opts = Array.from((el as HTMLSelectElement).options)
      .filter((o) => !o.disabled)
      .map((o) => o.value);
    if (!opts.length) return `choose-skip:${tid}`;
    const v = pick(rng, opts);
    await choose(el, v);
    return `choose:${tid}=${v.slice(0, 24)}`;
  }
  if (tag === "input") {
    const input = el as HTMLInputElement;
    if (input.type === "file") {
      const files = [{ name: pick(rng, FILE_NAMES), type: pick(rng, FILE_TYPES) }];
      await pickFiles(el, files);
      return `files:${tid}=${files[0].name}`;
    }
    const v = pick(rng, WEIRD_INPUTS);
    await typeInto(el, v);
    return `type:${tid}=${v.slice(0, 24)}`;
  }
  if (tag === "textarea") {
    const v = pick(rng, WEIRD_INPUTS);
    await typeInto(el, v);
    return `type:${tid}=${v.slice(0, 24)}`;
  }
  // 其它可点元素（如节点卡 canvas-node-*）：按点击处理，绝不把非 input 元素塞给 value setter。
  await clickEl(el);
  return `click:${tid}`;
}
async function pointerStep(container: HTMLElement, rng: () => number): Promise<string> {
  const stage = container.querySelector<HTMLElement>('[data-testid="canvas-stage"]');
  if (!stage) return "pointer:none";
  const kind = Math.floor(rng() * 4);
  const x0 = Math.floor(rng() * 300);
  const y0 = Math.floor(rng() * 300);
  const x1 = x0 + Math.floor(rng() * 900);
  const y1 = y0 + Math.floor(rng() * 500);
  if (kind === 0) {
    await fire(stage, "pointerdown", { clientX: x0, clientY: y0, button: 0 });
    await fire(window, "pointermove", { clientX: x1, clientY: y1 });
    await fire(window, "pointerup", { clientX: x1, clientY: y1 });
    return `pointer:marquee(${x0},${y0})`;
  }
  if (kind === 1) {
    await fire(stage, "pointerdown", { clientX: x0, clientY: y0, button: 2 });
    await fire(window, "pointermove", { clientX: x1, clientY: y1 });
    await fire(window, "pointerup", { clientX: x1, clientY: y1 });
    return "pointer:right";
  }
  if (kind === 2) {
    await clickEl(stage);
    return "click:canvas-stage";
  }
  await fire(stage, "pointerdown", { clientX: x0, clientY: y0, button: 0 });
  await fire(window, "pointerup", { clientX: x0 + 1, clientY: y0 + 1 });
  return "pointer:blank-click";
}

// ── 单 seed 跑：4 个视图 × 16 步 = 64 步（≥60；3 seeds 共 192 ≥180） ─────────
const STEPS_PER_VIEW = 16;

interface SeedResult {
  seed: number;
  steps: number;
  actionLog: string[];
  kinds: Set<string>;
  blank: number;
  overlap: number;
  jsErrorHits: number;
  stuck: number;
}

async function runSeed(seed: number): Promise<SeedResult> {
  const rng = mulberry32(seed);
  const actionLog: string[] = [];
  const kinds = new Set<string>();
  let steps = 0;
  let blank = 0;
  let overlap = 0;
  let jsErrorHits = 0;
  let stuck = 0;

  for (const view of VIEW_NAMES) {
    const container = mountFuzz(view);
    checkInvariants(0, `${view}:mount`);
    for (let i = 1; i <= STEPS_PER_VIEW; i++) {
      steps += 1;
      const before = JSON.stringify(readProbe());
      let action = "";
      if (view === "canvas" && rng() < 0.4) {
        action = await pointerStep(container, rng);
      } else {
        const targets = collectTargets(container);
        if (!targets.length) {
          action = "NO_TARGETS";
          stuck += 1;
        } else {
          const el = pick(rng, targets);
          try {
            action = await actOn(el, rng);
          } catch (e) {
            // 只容忍「元素已 detached / 被条件渲染换掉」的测试基建噪声；
            // 元素仍在 DOM 却抛错 = handler 真崩，必须失败（不许吞成 skip 造假绿）。
            const stillAttached = el.isConnected && container.contains(el);
            if (stillAttached) {
              throw new Error(`${view} step=${i} ${el.dataset.testid}: handler 抛错（元素仍在 DOM）→ ${String(e)}`);
            }
            stuck += 1;
            action = `skip-detached:${el.dataset.testid}`;
          }
        }
      }
      actionLog.push(`${view}#${i}:${action}`);
      kinds.add(action.split(":")[0]);
      if (!document.querySelector('[data-testid="fuzz-root"]')?.childElementCount) blank += 1;
      if (document.querySelectorAll("dialog[open]").length > 1) overlap += 1;
      if (jsErrors.length) jsErrorHits = jsErrors.length;
      const after = checkInvariants(steps, actionLog[actionLog.length - 1], { roundtrip: steps % 8 === 0 });
      if (JSON.stringify(after) === before) stuck += 1;
    }
  }
  return { seed, steps, actionLog, kinds, blank, overlap, jsErrorHits, stuck };
}

// ═══════════════════════════════════════════════════════════════════════════
// 确定性 fuzz：mulberry32 三颗固定种子（0xC75_00001/2/3）各 64 步（总 192）
// ═══════════════════════════════════════════════════════════════════════════
describe("CV-75 属性测试：固定三 seeds 确定性乱点（四零 + property）", () => {
  it("挂载视图表含 CanvasView（规格 §9 硬要求）", () => {
    expect(VIEWS.canvas).toBe(CanvasView);
    expect(VIEW_NAMES.length).toBe(4);
    expect(VIEW_NAMES).toContain("canvas");
  });

  SEEDS.forEach((seed) => {
    it(`seed=0x${seed.toString(16)}：${VIEW_NAMES.length * STEPS_PER_VIEW} 步乱点，四零与 property 全程成立`, async () => {
      const r = await runSeed(seed);
      expect(r.steps).toBeGreaterThanOrEqual(60);
      expect(r.actionLog.length).toBe(r.steps);
      expect(r.blank).toBe(0);
      expect(r.overlap).toBeLessThanOrEqual(1);
      expect(r.jsErrorHits).toBe(0);
      expect(Number.isInteger(r.stuck) && r.stuck >= 0).toBe(true);
      expect(r.kinds.size).toBeGreaterThanOrEqual(3);
    });
  });
});

describe("CV-75 往返 property", () => {
  it("每个种子末态 data：serialize→JSON→hydrate 非 null 且 5 大域字段齐备", async () => {
    for (const seed of SEEDS) {
      const rng = mulberry32(seed);
      const container = mountFuzz("canvas");
      // 覆盖控件池里最脏的输入：任选目标连续点 4 步（确定性 seed）
      for (let i = 0; i < 4; i++) {
        const targets = collectTargets(container);
        if (!targets.length) break;
        await actOn(pick(rng, targets), rng);
      }
      const snap = document.querySelector<HTMLElement>('[data-testid="fuzz-snapshot"]');
      const data = JSON.parse(snap!.textContent ?? "null") as WorkbenchData;
      const envelope = serializeWorkbench({
        data,
        ui: {} as never,
        past: [],
        future: [],
        dirty: false,
        hydrated: true,
      });
      const hydrated = hydrateWorkbench(JSON.parse(JSON.stringify(envelope)));
      expect(hydrated, "hydrateWorkbench 返回 null").toBeTruthy();
      const out = hydrated!.data as unknown as Record<string, unknown>;
      for (const k of ["library", "calendar", "canvas", "studio", "settings", "plugins"]) {
        expect(out[k], `往返丢字段 ${k}`).toBeDefined();
      }
      expect(Object.keys(out).length).toBeGreaterThanOrEqual(27);
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 控件池覆盖（规格 §9 动作池：17 条控件的 20 个类别，确定性各至少一次）
// ═══════════════════════════════════════════════════════════════════════════
const REQUIRED_CATEGORIES = [
  "lib.view",
  "lib.sort",
  "lib.select",
  "lib.audition",
  "lib.bulk",
  "lib.landing",
  "lib.upload",
  "lib.import",
  "cal.view",
  "cal.scope",
  "cal.page",
  "cal.event",
  "cal.autoslot",
  "canvas.pointer",
  "canvas.skill",
  "canvas.float",
  "dialog.asset",
  "dialog.plugin",
  "dialog.calendar",
  "prj.assets",
] as const;

class FuzzFileReader {
  result: string | null = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readAsDataURL(_file: unknown): void {
    this.result = "data:image/png;base64,QUJD";
    this.onload?.();
  }
  readAsText(_file: unknown): void {
    this.result = "fuzz text";
    this.onload?.();
  }
}
class FuzzImage {
  naturalWidth = 640;
  naturalHeight = 480;
  width = 640;
  height = 480;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  set src(_v: string) {
    this.onload?.();
  }
  get src(): string {
    return "";
  }
}

describe("CV-75 控件池覆盖（17 条控件的 20 类动作池）", () => {
  it("20 类控件各至少一次真实交互（DOM 事件 → store 写回），CanvasView 在挂载表内", async () => {
    vi.stubGlobal("FileReader", FuzzFileReader);
    vi.stubGlobal("Image", FuzzImage);
    const covered = new Set<string>();
    const hit = async (c: HTMLElement, tid: string, cat: string): Promise<boolean> => {
      const el = c.querySelector<HTMLElement>(`[data-testid="${tid}"]`);
      if (!el) return false;
      await actOn(el, mulberry32(7));
      covered.add(cat);
      return true;
    };

    // ── Library（L05/L07/L09/L12/L15）
    let c = mountFuzz("library");
    await hit(c, "libViewList", "lib.view");
    await hit(c, "libSortSelect", "lib.sort");
    await hit(c, "libViewGrid", "lib.view");
    await hit(c, "libSelectVisible", "lib.select");
    await hit(c, "libSelect-lib-1", "lib.select");
    await hit(c, "libAudition-lib-7", "lib.audition");
    await hit(c, "libSelectVisible", "lib.select");
    await hit(c, "libBulkDeleteBtn", "lib.bulk");
    await hit(c, "libBulkClearBtn", "lib.bulk");
    await hit(c, "libSelectVisible", "lib.select");
    await hit(c, "libBulkCanvasBtn", "lib.bulk");
    await hit(c, "libSelectVisible", "lib.select");
    await hit(c, "libBulkStudioBtn", "lib.bulk");
    await hit(c, "libCanvas-lib-1", "lib.landing");
    await hit(c, "libStudio-lib-1", "lib.landing");
    await hit(c, "libUploadBtn", "lib.upload");
    await hit(c, "libLocalFileInput", "lib.import");
    await hit(c, "libViewGrid", "lib.view");

    // ── Calendar（C02/C06/C09）
    c = mountFuzz("calendar");
    await hit(c, "cal-view-week", "cal.view");
    await hit(c, "calNextMonth", "cal.page");
    await hit(c, "calPrevMonth", "cal.page");
    await hit(c, "calToday", "cal.page");
    await hit(c, "cal-view-agenda", "cal.view");
    await hit(c, "cal-agenda-scope-month", "cal.scope");
    await hit(c, "cal-agenda-scope-all", "cal.scope");
    await hit(c, "cal-view-month", "cal.view");
    await hit(c, "cal-event-1-publish", "cal.event");
    await hit(c, "cal-event-2-move", "cal.event");
    await hit(c, "cal-event-2-studio", "cal.event");
    await hit(c, "calAutoSlot", "cal.autoslot");

    // ── Canvas（V05/V20/V27）
    c = mountFuzz("canvas");
    await hit(c, "canvasFloatLock", "canvas.float");
    await hit(c, "canvasFloatStudio", "canvas.float");
    await hit(c, "canvasFloatChain", "canvas.float");
    await hit(c, "canvasNodeFork", "canvas.float");
    await hit(c, "canvasFloatDelete", "canvas.float");
    await hit(c, "canvas-tool-9", "canvas.skill");
    const skillInput = c.querySelector<HTMLElement>('[data-testid="canvasSkillSearchInput"]');
    if (skillInput) await typeInto(skillInput, "claim");
    await hit(c, "canvasSkillToggle-sk-1", "canvas.skill");
    await hit(c, "canvas-node-cn-write", "canvas.float");
    const stage = c.querySelector<HTMLElement>('[data-testid="canvas-stage"]')!;
    await fire(stage, "pointerdown", { clientX: 40, clientY: 40, button: 0 });
    await fire(window, "pointermove", { clientX: 900, clientY: 500 });
    await fire(window, "pointerup", { clientX: 900, clientY: 500 });
    await fire(stage, "pointerdown", { clientX: 1200, clientY: 700, button: 2 });
    await fire(window, "pointermove", { clientX: 1300, clientY: 760 });
    await fire(window, "pointerup", { clientX: 1300, clientY: 760 });
    await clickEl(stage);
    covered.add("canvas.pointer");

    // ── Project（D13）
    c = mountFuzz("project");
    await hit(c, "prjProjectAssetsBtn", "prj.assets");

    // ── Dialog 控件（D19/D25/D12）：经 fuzz launchers 打开
    c = mountFuzz("library");
    await hit(c, "fuzzOpenAssetDetail", "dialog.asset");
    await hit(c, "asset-replace-image", "dialog.asset");
    await hit(c, "asset-detail-duplicate", "dialog.asset");
    await hit(c, "fuzzOpenAssetDetail", "dialog.asset");
    await hit(c, "asset-detail-delete", "dialog.asset");
    await hit(c, "asset-detail-delete", "dialog.asset");

    await hit(c, "fuzzOpenPlugin", "dialog.plugin");
    await hit(c, "plugin-ping", "dialog.plugin");
    await hit(c, "plugin-save", "dialog.plugin");
    await hit(c, "fuzzOpenPlugin", "dialog.plugin");
    await hit(c, "plugin-uninstall", "dialog.plugin");

    await hit(c, "fuzzOpenCalendar", "dialog.calendar");
    await hit(c, "calendar-schedule", "dialog.calendar");
    await hit(c, "fuzzOpenCalendar", "dialog.calendar");
    await hit(c, "calendar-delete", "dialog.calendar");
    await hit(c, "fuzzOpenCalendarNew", "dialog.calendar");
    await hit(c, "calendar-schedule", "dialog.calendar");

    for (const cat of REQUIRED_CATEGORIES) {
      expect(covered.has(cat), `控件池类别未覆盖：${cat}（已覆盖 ${[...covered].sort().join(",")}）`).toBe(true);
    }
  });
});

// ── harness 自证：直接调同一个 checkInvariants，证明它真能抓到坏状态 ─────────
describe("CV-75 fuzz harness 自证（SELFCHECK）", () => {
  const BASE_PROBE = {
    activeNav: "home",
    viewMode: "month",
    libraryViewMode: "grid",
    past: 0,
    future: 0,
    dirty: false,
    pastDefined: true,
    libraryIds: [] as string[],
    selectedIds: [] as string[],
    eventIds: [] as string[],
    nodeIds: [] as string[],
    nodeSelected: [] as string[],
    skillIds: [] as string[],
    zoom: [1],
    pan: [[0, 0]],
    nodeXY: [[0, 0]],
    dialogOpen: null as string | null,
  };
  const probeJson = (overrides: Record<string, unknown> = {}) => JSON.stringify({ ...BASE_PROBE, ...overrides });
  const expectThrows = (label: string, fn: () => void) => {
    let threw = false;
    try {
      fn();
    } catch {
      threw = true;
    }
    expect(threw, `${label}：checkInvariants 没抓到，判据失效`).toBe(true);
  };
  const mk = (html: string): HTMLElement => {
    const c = document.createElement("div");
    document.body.appendChild(c);
    containers.push(c);
    c.innerHTML = html;
    return c;
  };
  const goodRoot = (probe: string) =>
    `<span data-testid="fuzz-probe">${probe}</span>` +
    `<span data-testid="fuzz-snapshot">{}</span>` +
    `<div data-testid="fuzz-root"><b>x</b></div>`;

  it("SELFCHECK-1 白屏（fuzz-root 无子节点）会被抓到", () => {
    const c = mk(`<span data-testid="fuzz-probe">${probeJson()}</span><div data-testid="fuzz-root"></div>`);
    expectThrows("白屏", () => checkInvariants(-1, "SELFCHECK-white"));
    c.remove();
  });

  it("SELFCHECK-2 重叠弹窗（2 个 dialog[open]）会被抓到", () => {
    const c = mk(`${goodRoot(probeJson())}<dialog open></dialog><dialog open></dialog>`);
    expectThrows("重叠弹窗", () => checkInvariants(-2, "SELFCHECK-dialog"));
    c.remove();
  });

  it("SELFCHECK-3 probe 消失（React 整树崩）会被抓到", () => {
    const c = mk(`<div data-testid="fuzz-root"><b>x</b></div>`);
    expectThrows("probe 消失", () => checkInvariants(-3, "SELFCHECK-probe"));
    c.remove();
  });

  it("SELFCHECK-4 JS 异常会被抓到", () => {
    const c = mk(goodRoot(probeJson()));
    jsErrors = ["error: SELFCHECK_BOOM"];
    expectThrows("JS 异常", () => checkInvariants(-4, "SELFCHECK-jserror"));
    jsErrors = [];
    c.remove();
  });

  it("SELFCHECK-5 伪造 past 溢出（26 > 25）会被抓到", () => {
    const c = mk(goodRoot(probeJson({ past: 26 })));
    expectThrows("past 溢出", () => checkInvariants(-5, "SELFCHECK-past"));
    c.remove();
  });

  it("SELFCHECK-6 重复 id（两条同 id 素材）会被抓到", () => {
    const c = mk(goodRoot(probeJson({ libraryIds: ["lib-x", "lib-x"] })));
    expectThrows("重复 id", () => checkInvariants(-6, "SELFCHECK-dup-id"));
    c.remove();
  });
});














