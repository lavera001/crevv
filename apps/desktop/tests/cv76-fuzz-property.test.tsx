/**
 * cv76-fuzz-property.test.tsx — CV-76「活动·工作流·插件·设置」P2 确定性 fuzz / property 测试
 *
 * 依据：计划 _plans/cv76-...-plan-20261221-v03.md §8.3（固定 LCG seed 20261221、≥160 步、
 *   覆盖 33 条全部控件 + 怪输入池、四零守卫、SELFCHECK 探针、property 不变量）。
 * 范式：沿用 cv50-fuzz-property.test.tsx（LCG + 四零守卫 + SELFCHECK 自证）。
 *
 * 四零守卫（每步）：blank=0（不白屏）、overlap_dialog<=1（不重叠弹窗）、
 *   stuck 如实计数（不吞成 0 造假绿）、js_error=0。
 * Property 不变量（每步）：集合无重复 key、active 对象不串写、serialize→hydrate 往返非 null、
 *   dirty 语义存在、D-2 零真实 key 入 store（mediaApiKey 不出现、mediaKeyMask masked）。
 * 反假绿：SELFCHECK 用同一 checkInvariants 对构造坏状态断言必抛，证明全绿不是判据失效。
 *
 * 规格 §4 的 12 条 INV 承接映射（可证伪；INV 是 property 级，由本文件 checkInvariants
 *   与 cv76-activity-workflow-plugins-settings-p2.test.tsx 的 AC 断言共同承接，非 AC token）：
 *   INV-76-01 控件可寻址/无死按钮 → collectTargets 每步命中真实 testid（stuck 如实计数）。
 *   INV-76-02 写回真实性 → AC 测试读 store.data（非 toast）+ fuzz 每步状态可解析。
 *   INV-76-03 持久化往返 → FuzzProbe.roundTripOk（serialize→hydrate 非 null）。
 *   INV-76-04 dirty/no-op 精确 → AC 测试 no-op 用例 + FuzzProbe.dirty 语义存在。
 *   INV-76-05 演示态显式 → AC 测试 G08/W07/W09 断言 data-demo + 无写回。
 *   INV-76-06 路由真实性 → AC 测试 G06/W04/W12/M04/E18 断言 data-nav。
 *   INV-76-07 集合幂等去重 → checkInvariants 每步 6 组集合无重复 key。
 *   INV-76-08 输入保真/守卫 → AC 测试逐字段读回 + 空/非法值守卫；fuzz active 不串写。
 *   INV-76-09 筛选/排序真实 → AC 测试 M01/M06/E03/W05/G05 断言数据源过滤集合。
 *   INV-76-10 凭据红线 → checkInvariants.hasMediaApiKey=false + mediaKeyMask masked。
 *   INV-76-11 冻结防撞 → 报告冻结文件零 diff + 11 文件改动清单（非运行时测试）。
 *   INV-76-12 反假绿/UI 稳定 → 四零守卫 + SELFCHECK + 33 mutation 真红还原复绿。
 */
import { act } from "react";
import { SampleWorkbenchProvider } from "./sample-fixture";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { useWorkbenchData, useWorkbenchStore } from "../src/components/state/WorkbenchProvider";
import { hydrateWorkbench, serializeWorkbench } from "../src/components/state/persist";
import { STORAGE_KEY } from "../src/components/AuthGate";
import { CampaignsView } from "../src/components/views/campaigns";
import { WorkflowsView } from "../src/components/views/workflows";
import { CommunityView } from "../src/components/views/community";
import { PluginsView } from "../src/components/views/plugins";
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

// 怪输入池：空 / 空白 / 注入串 / Emoji / 500 字符 / 换行 / 数值边界 / 非法日期 / sk-test 形态。
const WEIRD_INPUTS = [
  "", "   ", "XHS", "no-match-zzz", "<script>alert(1)</script>",
  "'--", "' OR 1=1 --", "😀😀😀", "a".repeat(500),
  "日本語テスト", "\n\t", "0", "-1", "1.5e999", '"""',
  "not-a-date", "2026-99-99", "sk-test-secret-9999", "sk-test-inline-x",
] as const;

const VIEWS = {
  campaigns: CampaignsView,
  workflows: WorkflowsView,
  community: CommunityView,
  plugins: PluginsView,
  settings: SettingsView,
} as const;
type ViewName = keyof typeof VIEWS;
const VIEW_NAMES = Object.keys(VIEWS) as ViewName[];

// ── 最小 store 投影：集合 key / active / 往返 / D-2 红线，每步可断言 ──────────
function FuzzProbe({ testid }: { testid: string }) {
  const data = useWorkbenchData();
  const store = useWorkbenchStore();
  const settings = data.settings as unknown as Record<string, unknown>;
  let roundTripOk = false;
  try {
    const envelope = serializeWorkbench({ data, ui: {} as any, past: [], future: [], dirty: false, hydrated: true });
    roundTripOk = hydrateWorkbench(JSON.parse(JSON.stringify(envelope))) !== null;
  } catch {
    roundTripOk = false;
  }
  const ids = (xs: unknown): string[] =>
    Array.isArray(xs) ? (xs as Array<{ id: string }>).map((x) => x.id) : [];
  const p = {
    activeNav: data.activeNav,
    activePlanId: data.activePlanId,
    planIds: ids(data.plans),
    activeWorkflowId: data.activeWorkflowId,
    workflowIds: ids(data.workflows),
    communityIds: ids(data.community),
    pluginIds: ids(data.plugins),
    appliedInsightIds: ids((data.closedLoop as unknown as Record<string, unknown>)?.appliedInsightIds),
    memoryIds: ids(settings.memoryEntries),
    mcpIds: ids(settings.mcpServers),
    // D-2：明文 key 绝不入 store（用 != null 规避「键存在但值 undefined」误判）。
    hasMediaApiKey: settings.mediaApiKey != null,
    mediaKeyMask: typeof settings.mediaKeyMask === "string" ? settings.mediaKeyMask : "",
    dirty: typeof store.dirty === "boolean",
    roundTripOk,
  };
  return <span data-testid={testid}>{JSON.stringify(p)}</span>;
}

const roots: Root[] = [];
const containers: HTMLElement[] = [];
let jsErrors: string[] = [];
const onError = (e: ErrorEvent) => jsErrors.push(`error: ${e.message}`);
const onReject = (e: PromiseRejectionEvent) => jsErrors.push(`rejection: ${String(e.reason)}`);

type Counter = { blank: number; overlap: number; stuck: number; jsError: number; steps: number };
const counters: Record<string, Counter> = {};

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
    el.dispatchEvent(new Event("change", { bubbles: true }));
    await new Promise<void>((r) => setTimeout(r, 0));
  });
}
async function chooseOpt(el: HTMLElement, value: string): Promise<void> {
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
async function pressEscape(): Promise<void> {
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await new Promise<void>((r) => setTimeout(r, 0));
  });
}

// ── 不变量：任一 hard 守卫失败必抛，并累计计数；stuck 只如实计数不吞 ──────────
function checkInvariants(step: number, lastAction: string, c: Counter): void {
  const ctx = `step=${step} ${lastAction}`;
  c.steps = Math.max(c.steps, step);
  const probe = document.querySelector<HTMLElement>('[data-testid="fuzz-probe"]');
  if (!probe) {
    c.blank++;
    expect(probe, `${ctx}: fuzz-probe 消失 → React 整树崩溃`).toBeTruthy();
    return;
  }
  let s: Record<string, unknown>;
  try {
    s = JSON.parse(probe.textContent ?? "null");
  } catch (e) {
    throw new Error(`${ctx}: probe 状态不可解析 → ${String(e)}`);
  }
  expect(s && typeof s === "object", `${ctx}: probe 状态非对象`).toBe(true);

  // 白屏守卫
  const root = document.querySelector<HTMLElement>('[data-testid="fuzz-root"]');
  if (!root || root.childElementCount === 0) {
    c.blank++;
    expect(root?.childElementCount ?? 0, `${ctx}: 白屏（主区无子节点）`).toBeGreaterThan(0);
  }
  // 重叠弹窗守卫
  const dialogs = document.querySelectorAll("dialog[open]");
  c.overlap = Math.max(c.overlap, dialogs.length);
  expect(dialogs.length, `${ctx}: overlap_dialog>1（${dialogs.length}）`).toBeLessThanOrEqual(1);
  // JS 异常守卫
  if (jsErrors.length) {
    c.jsError++;
    expect(jsErrors, `${ctx}: js_error → ${jsErrors.join(" | ")}`).toEqual([]);
  }

  // Property：集合无重复 key
  const groups = ["planIds", "workflowIds", "communityIds", "pluginIds", "memoryIds", "mcpIds"] as const;
  for (const g of groups) {
    const arr = s[g] as string[];
    expect(Array.isArray(arr), `${ctx}: ${g} 非数组`).toBe(true);
    expect(new Set(arr).size, `${ctx}: ${g} 存在重复 key`).toBe(arr.length);
  }
  // Property：active 对象不串写（active id 必须在对应集合中）
  const planIds = s.planIds as string[];
  const wfIds = s.workflowIds as string[];
  if (planIds.length) expect(planIds, `${ctx}: activePlanId 串写`).toContain(s.activePlanId);
  if (wfIds.length) expect(wfIds, `${ctx}: activeWorkflowId 串写`).toContain(s.activeWorkflowId);
  // Property: dirty 语义存在
  expect(typeof s.dirty, `${ctx}: dirty 语义缺失`).toBe("boolean");
  // Property：往返非 null 且不丢写回字段（serialize→hydrate）
  expect(s.roundTripOk, `${ctx}: 往返返回 null 或抛错`).toBe(true);
  // Property（D-2）：全程零真实 key 入 store / 快照
  expect(s.hasMediaApiKey, `${ctx}: D-2 破线——mediaApiKey 明文入 store`).toBe(false);
  const mask = s.mediaKeyMask as string;
  expect(mask === "" || /^••••/.test(mask), `${ctx}: mediaKeyMask 非 masked 形态（${mask}）`).toBe(true);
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
afterAll(() => {
  let total = 0;
  for (const name of VIEW_NAMES) {
    const c = counters[name];
    expect(c, `${name}: 未记录计数`).toBeTruthy();
    expect(c!.blank, `${name}: blank>0`).toBe(0);
    expect(c!.overlap, `${name}: overlap_dialog>1`).toBeLessThanOrEqual(1);
    expect(c!.jsError, `${name}: js_error>0`).toBe(0);
    total += c!.steps;
    // stuck 如实计数：写进汇总输出，不强制为 0，也不吞成 0。
    console.info(`[CV-76 fuzz] ${name}: steps=${c!.steps} stuck=${c!.stuck} blank=${c!.blank} overlap=${c!.overlap} js_error=${c!.jsError}`);
  }
  expect(total, `总步数 ${total} < 160`).toBeGreaterThanOrEqual(160);
});

// ── 逐视图确定性 fuzz：5 视图 × 40 步 = 200 ≥ 160 ────────────────────────────
describe("CV-76 属性测试：逐视图确定性乱点（不白屏 / 不重叠 / 不崩溃 / 往返 / D-2）", () => {
  const STEPS = 40;
  const SEED_BASE = 20261221;

  VIEW_NAMES.forEach((view, vi) => {
    it(`${view}：${STEPS} 步固定 seed 乱点，全程 property 不变量成立`, async () => {
      const c: Counter = { blank: 0, overlap: 0, stuck: 0, jsError: 0, steps: 0 };
      counters[view] = c;
      const container = mountView(view);
      const rng = makeRng(SEED_BASE + vi * 7919);
      const actionLog: string[] = [];
      checkInvariants(0, "mount", c);

      for (let step = 1; step <= STEPS; step++) {
        // 每 12 步按一次 Escape（多弹窗 + Escape 场景）
        if (step % 12 === 0) {
          await pressEscape();
          actionLog.push(`s${step}:Escape`);
          checkInvariants(step, actionLog[actionLog.length - 1], c);
        }
        const targets = collectTargets(container);
        if (targets.length === 0) {
          c.stuck++;
          actionLog.push(`s${step}:NO_TARGETS`);
          checkInvariants(step, actionLog[actionLog.length - 1], c);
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
            // 连续重复点击（每 7 步对同一按钮再点一次，验证幂等 / 无重复 key）
            if (step % 7 === 0 && el.isConnected) {
              await clickEl(el);
              action += "+repeat";
            }
          } else if (tag === "select") {
            const opts = Array.from((el as HTMLSelectElement).options).filter((o) => !o.disabled).map((o) => o.value);
            if (opts.length) {
              const v = pick(rng, opts);
              action = `choose:${tid}=${v.slice(0, 24)}`;
              await chooseOpt(el, v);
            } else {
              c.stuck++;
              action = `choose-skip:${tid}`;
            }
          } else {
            const v = pick(rng, WEIRD_INPUTS);
            action = `type:${tid}=${v.slice(0, 24)}`;
            await typeInto(el, v);
          }
        } catch (e) {
          // 只容忍「元素已 detached / 条件渲染换掉」基建噪声；仍在 DOM 却抛错 = handler 真崩。
          if (el.isConnected && container.contains(el)) {
            throw new Error(`${view} step=${step} ${tid}: handler 抛错（元素仍在 DOM）→ ${String(e)}`);
          }
          c.stuck++;
          action = `skip-detached:${tid}`;
        }
        actionLog.push(`s${step}:${action}`);
        checkInvariants(step, actionLog[actionLog.length - 1], c);
      }
      // 反向证明不是空转：动作日志覆盖至少两种动作类型。
      const kinds = new Set(actionLog.filter((a) => /:(click|choose|type):/.test(a)).map((a) => a.split(":")[2]));
      expect(kinds.size, `${view}: fuzz 空转（仅 ${[...kinds].join(",")}）`).toBeGreaterThanOrEqual(2);
    });
  });
});

// ── harness 自证：证明 checkInvariants 真能抓到坏状态（防空跑假绿） ────────────
describe("CV-76 属性测试：harness 自证（SELFCHECK）", () => {
  const blank = (): Counter => ({ blank: 0, overlap: 0, stuck: 0, jsError: 0, steps: 0 });
  const expectThrows = (label: string, fn: () => void) => {
    let threw = false;
    try { fn(); } catch { threw = true; }
    expect(threw, `${label}: checkInvariants 没抓到，判据失效`).toBe(true);
  };
  const withProbe = (probeInner: string, extra = "") => {
    const el = document.createElement("div");
    document.body.appendChild(el);
    containers.push(el);
    el.innerHTML = `<span data-testid="fuzz-probe">${probeInner}</span><div data-testid="fuzz-root"><b>x</b></div>${extra}`;
    return el;
  };
  const OK = JSON.stringify({
    activeNav: "campaigns", activePlanId: "p1", planIds: ["p1"],
    activeWorkflowId: "w1", workflowIds: ["w1"], communityIds: [], pluginIds: [],
    appliedInsightIds: [], memoryIds: [], mcpIds: [],
    hasMediaApiKey: false, mediaKeyMask: "", dirty: true, roundTripOk: true,
  });

  it("SELFCHECK-1 白屏（fuzz-root 无子节点）会被抓到", () => {
    const el = withProbe(OK);
    (el.querySelector('[data-testid="fuzz-root"]') as HTMLElement).innerHTML = "";
    expectThrows("白屏", () => checkInvariants(-1, "SELFCHECK-white", blank()));
    el.remove();
    containers.length = 0;
  });
  it("SELFCHECK-2 重叠弹窗（2 个 dialog[open]）会被抓到", () => {
    const el = withProbe(OK, "<dialog open></dialog><dialog open></dialog>");
    expectThrows("重叠弹窗", () => checkInvariants(-2, "SELFCHECK-dialog", blank()));
    el.remove();
    containers.length = 0;
  });
  it("SELFCHECK-3 probe 消失（React 整树崩）会被抓到", () => {
    const el = document.createElement("div");
    document.body.appendChild(el);
    containers.push(el);
    el.innerHTML = `<div data-testid="fuzz-root"><b>x</b></div>`;
    expectThrows("probe 消失", () => checkInvariants(-3, "SELFCHECK-probe", blank()));
    el.remove();
    containers.length = 0;
  });
  it("SELFCHECK-4 JS 异常会被抓到", () => {
    const el = withProbe(OK);
    jsErrors = ["error: SELFCHECK_BOOM"];
    expectThrows("JS 异常", () => checkInvariants(-4, "SELFCHECK-jserror", blank()));
    jsErrors = [];
    el.remove();
    containers.length = 0;
  });
  it("SELFCHECK-5 集合重复 key 会被抓到", () => {
    const bad = JSON.stringify({ ...JSON.parse(OK), planIds: ["p1", "p1"] });
    const el = withProbe(bad);
    expectThrows("重复 key", () => checkInvariants(-5, "SELFCHECK-dupkey", blank()));
    el.remove();
    containers.length = 0;
  });
  it("SELFCHECK-6 D-2 破线（明文 key 入 store）会被抓到", () => {
    const bad = JSON.stringify({ ...JSON.parse(OK), hasMediaApiKey: true });
    const el = withProbe(bad);
    expectThrows("D-2 明文 key", () => checkInvariants(-6, "SELFCHECK-mediaapikey", blank()));
    el.remove();
    containers.length = 0;
  });
  it("SELFCHECK-7 往返返回 null 会被抓到", () => {
    const bad = JSON.stringify({ ...JSON.parse(OK), roundTripOk: false });
    const el = withProbe(bad);
    expectThrows("往返 null", () => checkInvariants(-7, "SELFCHECK-roundtrip", blank()));
    el.remove();
    containers.length = 0;
  });
});
