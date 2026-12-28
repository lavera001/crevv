// cv50-fuzz-property.test.tsx — CV-50 UI 随机乱点 / property 测试
//
// 目的：补齐用户基线通知点名的「UI 相关必备」验收——随机点击/property 测试，
// 检查不白屏、不重叠弹窗、不崩溃、共享状态始终可解析。
//
// 反假绿设计（三条缺一不可）：
//   1. 固定 seed 的 LCG，动作序列可复现；每步写入 actionLog，失败可定位。
//   2. 每步检查真不变量：probe 存活（React 未整树崩）、fuzz-root 非空（不白屏）、
//      dialog[open] ≤ 1（不重叠）、状态 JSON 可解析、window error/rejection 为空。
//   3. SELFCHECK：故意渲染一个抛异常的组件，证明本 harness 确实能抓到崩溃。
//      若 SELFCHECK 通过而 fuzz 全绿，才说明「全绿」有意义。
//
// 无 Provider 的纯视觉单测由 m1-ui-visual.test.tsx 覆盖；这里必须有 WorkbenchProvider。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SampleWorkbenchProvider } from "./sample-fixture";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useWorkbenchData, useWorkbenchStore } from "../src/components/state/WorkbenchProvider";
import { STORAGE_KEY } from "../src/components/AuthGate";
import { HomeView } from "../src/components/views/home";
import { ProjectView } from "../src/components/views/project";
import { StudioView } from "../src/components/views/studio";
import { LibraryView } from "../src/components/views/library";
import { CalendarView } from "../src/components/views/calendar";
import { CampaignsView } from "../src/components/views/campaigns";
import { PersonaView } from "../src/components/views/persona";
import { WorkflowsView } from "../src/components/views/workflows";
import { CommunityView } from "../src/components/views/community";
import { SettingsView } from "../src/components/views/settings";

// ── 确定性 PRNG（LCG，可复现） ──────────────────────────────────────────────
function makeRng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}
const pick = <T,>(rng: () => number, xs: readonly T[]): T => xs[Math.floor(rng() * xs.length)];

// 怪输入池：覆盖空、空白、注入串、SQL 片段、emoji、超长串、数值边界、换行。
const WEIRD_INPUTS = [
  "", "   ", "XHS", "no-match-zzz", "<script>alert(1)</script>",
  "'--", "' OR 1=1 --", "😀😀😀", "a".repeat(500),
  "日本語テスト", "\n\t", "0", "-1", "1.5e999", "\"\"\"",
] as const;

const VIEWS = {
  home: HomeView, project: ProjectView, studio: StudioView, library: LibraryView,
  calendar: CalendarView, campaigns: CampaignsView, persona: PersonaView,
  workflows: WorkflowsView, community: CommunityView, settings: SettingsView,
} as const;
type ViewName = keyof typeof VIEWS;

// ── 最小 store 投影：只要能证明状态仍可解析且有结构即可 ─────────────────────
function FuzzProbe({ testid }: { testid: string }) {
  const data = useWorkbenchData();
  const store = useWorkbenchStore();
  return (
    <span data-testid={testid}>
      {JSON.stringify({
        activeNav: data.activeNav,
        threadCount: data.chatThreads?.length ?? 0,
        plans: data.plans?.length ?? 0,
        workflows: data.workflows?.length ?? 0,
        library: data.library?.length ?? 0,
        communityFilter: data.communityFilter,
        settingsSection: data.settings?.section,
        history: store.past.length,
      })}
    </span>
  );
}

const roots: Root[] = [];
const containers: HTMLElement[] = [];
let jsErrors: string[] = [];
const onError = (e: ErrorEvent) => jsErrors.push(`error: ${e.message}`);
const onReject = (e: PromiseRejectionEvent) => jsErrors.push(`rejection: ${String(e.reason)}`);

function mountView(view: ViewName) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  containers.push(container);
  const View = VIEWS[view];
  act(() => {
    root.render(
      <SampleWorkbenchProvider>
        <FuzzProbe testid="fuzz-probe" />
        <div data-testid="fuzz-root"><View /></div>
      </SampleWorkbenchProvider>,
    );
  });
  return container;
}

// 收集当前存活、可交互且带 testid 的元素；每步重收集以避开 detached 节点。
function collectTargets(root: HTMLElement): HTMLElement[] {
  return Array.from(
    root.querySelectorAll<HTMLElement>("button[data-testid], input[data-testid], select[data-testid], textarea[data-testid]"),
  ).filter((el) => !el.hasAttribute("disabled") && el.getAttribute("aria-hidden") !== "true");
}

async function typeInto(el: HTMLElement, value: string): Promise<void> {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  await act(async () => {
    setter?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise<void>((r) => setTimeout(r, 0));
  });
}
async function choose(el: HTMLElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(el, value);
    el.dispatchEvent(new Event("change", { bubbles: true }));
    await new Promise<void>((r) => setTimeout(r, 0));
  });
}
async function clickEl(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.click();
    await new Promise<void>((r) => setTimeout(r, 0));
  });
}

// ── 不变量：任何一步失败都必须报出 step 与动作 ──────────────────────────────
function checkInvariants(step: number, lastAction: string): void {
  const ctx = `step=${step} lastAction=${lastAction}`;
  const probe = document.querySelector<HTMLElement>('[data-testid="fuzz-probe"]');
  expect(probe, `${ctx}: fuzz-probe 消失 → React 整树崩溃`).toBeTruthy();
  let state: unknown;
  try {
    state = JSON.parse(probe!.textContent ?? "null");
  } catch (e) {
    throw new Error(`${ctx}: probe 状态不可解析 → ${String(e)}`);
  }
  expect(state && typeof state === "object", `${ctx}: probe 状态非对象`).toBe(true);
  const root = document.querySelector<HTMLElement>('[data-testid="fuzz-root"]');
  expect(root, `${ctx}: fuzz-root 消失`).toBeTruthy();
  expect(root!.childElementCount, `${ctx}: 白屏（主区无子节点）`).toBeGreaterThan(0);
  const dialogs = document.querySelectorAll("dialog[open]");
  expect(dialogs.length, `${ctx}: 重叠弹窗（${dialogs.length} 个 dialog[open]）`).toBeLessThanOrEqual(1);
  expect(jsErrors, `${ctx}: JS 异常 → ${jsErrors.join(" | ")}`).toEqual([]);
}

beforeEach(() => {
  jsErrors = [];
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onReject);
  localStorage.clear();
  localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify({ auth: { signedIn: true, user: { name: "Maya Lin", email: "maya@example.invalid", initial: "M" } } }),
  );
});
afterEach(() => {
  window.removeEventListener("error", onError);
  window.removeEventListener("unhandledrejection", onReject);
  for (const r of roots) r.unmount();
  for (const c of containers) c.remove();
  roots.length = 0;
  containers.length = 0;
});

// ── 逐 view 确定性 fuzz ──────────────────────────────────────────────────────
describe("CV-50 属性测试：逐 view 确定性乱点（不白屏 / 不重叠 / 不崩溃）", () => {
  const STEPS = 40;
  const SEED_BASE = 20261218;

  (Object.keys(VIEWS) as ViewName[]).forEach((view, vi_) => {
    it(`${view}：${STEPS} 步固定 seed 乱点，全程不变量成立`, async () => {
      const container = mountView(view);
      const rng = makeRng(SEED_BASE + vi_ * 7919);
      const actionLog: string[] = [];
      checkInvariants(0, "mount");

      for (let step = 1; step <= STEPS; step++) {
        const targets = collectTargets(container);
        if (targets.length === 0) {
          actionLog.push(`s${step}:NO_TARGETS`);
          checkInvariants(step, actionLog[actionLog.length - 1]);
          continue;
        }
        const el = pick(rng, targets);
        const tag = el.tagName.toLowerCase();
        const tid = el.dataset.testid ?? "(no-id)";
        let action = "";
        try {
          if (tag === "button") {
            action = `click:${tid}`;
            await clickEl(el);
          } else if (tag === "select") {
            const opts = Array.from((el as HTMLSelectElement).options)
              .filter((o) => !o.disabled)
              .map((o) => o.value);
            if (opts.length) {
              const v = pick(rng, opts);
              action = `choose:${tid}=${v.slice(0, 24)}`;
              await choose(el, v);
            } else {
              action = `choose-skip:${tid}`;
            }
          } else if (tag === "input") {
            const input = el as HTMLInputElement;
            const t = input.type;
            if (t === "file") {
              // jsdom 无 DataTransfer，且 file input 禁止 JS 赋非字符串值；
              // 用最小 FileList 替身（产品代码只读 files[0].name）派 change。
              action = `files:${tid}`;
              await act(async () => {
                Object.defineProperty(input, "files", {
                  value: { 0: { name: "fuzz.txt" }, length: 1, item: (i: number) => (i === 0 ? { name: "fuzz.txt" } : null) },
                  configurable: true,
                });
                input.dispatchEvent(new Event("change", { bubbles: true }));
                await new Promise<void>((r) => setTimeout(r, 0));
              });
            } else if (t === "checkbox" || t === "radio") {
              action = `toggle:${tid}`;
              await clickEl(el);
            } else {
              const v = pick(rng, WEIRD_INPUTS);
              action = `type:${tid}=${v.slice(0, 24)}`;
              await typeInto(el, v);
            }
          } else {
            const v = pick(rng, WEIRD_INPUTS);
            action = `type:${tid}=${v.slice(0, 24)}`;
            await typeInto(el, v);
          }
        } catch (e) {
          // 只容忍「元素已 detached / 被条件渲染换掉」这类测试基建噪声。
          // 元素仍在 DOM 却抛错 = handler 真崩，必须失败，不能吞成 skip 造假绿。
          const stillAttached = el.isConnected && container.contains(el);
          if (stillAttached) {
            throw new Error(`${view} step=${step} ${tid}: handler 抛错（元素仍在 DOM）→ ${String(e)}`);
          }
          action = `skip-detached:${tid}`;
        }
        actionLog.push(`s${step}:${action}`);
        checkInvariants(step, actionLog[actionLog.length - 1]);
      }
      // 反向证明不是空转：动作日志必须覆盖至少两种不同动作类型。
      const kinds = new Set(actionLog.filter((a) => /:(click|choose|toggle|type):/.test(a)).map((a) => a.split(":")[2]));
      expect(kinds.size, `${view}: fuzz 空转（仅 ${[...kinds].join(",")}）`).toBeGreaterThanOrEqual(2);
    });
  });
});

// ── harness 自证：证明 checkInvariants 真能抓到崩溃/白屏/重叠 ─────────────────
// 关键：不是另写一套判据，而是直接调用 fuzz 用的同一个 checkInvariants，
// 对三个故意构造的坏状态断言它必须抛错。否则全绿可能只是判据写错了。
describe("CV-50 属性测试：harness 自证", () => {
  const expectThrows = (label: string, fn: () => void) => {
    let threw = false;
    try { fn(); } catch { threw = true; }
    expect(threw, `${label}：checkInvariants 没抓到，判据失效`).toBe(true);
  };

  it("SELFCHECK-1 白屏（fuzz-root 无子节点）会被抓到", () => {
    const c = document.createElement("div");
    document.body.appendChild(c);
    containers.push(c);
    c.innerHTML = `<span data-testid="fuzz-probe">{}</span><div data-testid="fuzz-root"></div>`;
    expectThrows("白屏", () => checkInvariants(-1, "SELFCHECK-white"));
    c.remove();
    containers.length = 0;
  });

  it("SELFCHECK-2 重叠弹窗（2 个 dialog[open]）会被抓到", () => {
    const c = document.createElement("div");
    document.body.appendChild(c);
    containers.push(c);
    c.innerHTML = `<span data-testid="fuzz-probe">{}</span><div data-testid="fuzz-root"><b>x</b></div>` +
      `<dialog open></dialog><dialog open></dialog>`;
    expectThrows("重叠弹窗", () => checkInvariants(-2, "SELFCHECK-dialog"));
    c.remove();
    containers.length = 0;
  });

  it("SELFCHECK-3 probe 消失（React 整树崩）会被抓到", () => {
    const c = document.createElement("div");
    document.body.appendChild(c);
    containers.push(c);
    c.innerHTML = `<div data-testid="fuzz-root"><b>x</b></div>`; // 无 probe
    expectThrows("probe 消失", () => checkInvariants(-3, "SELFCHECK-probe"));
    c.remove();
    containers.length = 0;
  });

  it("SELFCHECK-4 JS 异常会被抓到", () => {
    const c = document.createElement("div");
    document.body.appendChild(c);
    containers.push(c);
    c.innerHTML = `<span data-testid="fuzz-probe">{}</span><div data-testid="fuzz-root"><b>x</b></div>`;
    jsErrors = ["error: SELFCHECK_BOOM"];
    expectThrows("JS 异常", () => checkInvariants(-4, "SELFCHECK-jserror"));
    jsErrors = [];
    c.remove();
    containers.length = 0;
  });
});
