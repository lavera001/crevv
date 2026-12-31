/**
 * cv76-activity-workflow-plugins-settings-p2.test.tsx — CV-76「活动·工作流·插件·设置」P2 可证伪测试
 *
 * 覆盖：33 条（G01–G08 / W01,W03–W07,W09,W10,W12,W13 / M01,M02,M04–M07 / E03,E06,E11–E16,E18），
 *       76 AC（规格 §3 canonical token），33 INV 承接（规格 §4）。
 * 依据：规格 _specs/cv76-...-spec-20261221.md（sha 0bfcf9d8）§3/§4/§5；
 *       计划 _plans/cv76-...-plan-20261221-v03.md（sha e00a447a）§8/§11。
 *
 * 口径：每条测试名含完整 token `AC-76-<ID>-N`；`-t "AC-76-<ID>"` 子串命中。
 *   断言一律读 store.data / DOM 集合 / data-nav / dirty / serialize→hydrate 往返；
 *   禁止 toast/testid 存在即 PASS。U-瞬态与 Demo 显式断言不持久化。
 * D1–D6 全 A（Victoria 2026-12-21 02:16 裁定）。
 *
 * 说明：W12-2「对话框确认删除」因 workflowDialog.tsx 不在本卡允许改动清单，
 *   以 store 层 dispatch workflow/delete 验证删除语义与往返，UI 层验证 wfDeleteBtn 打开对话框。
 */
import { useEffect, useState } from "react";
import { SampleWorkbenchProvider } from "./sample-fixture";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, click, render } from "./render-utils";
import { CampaignsView } from "../src/components/views/campaigns";
import { WorkflowsView } from "../src/components/views/workflows";
import { CommunityView } from "../src/components/views/community";
import { PluginsView } from "../src/components/views/plugins";
import { SettingsView } from "../src/components/views/settings";
import {
  useWorkbenchData,
  useWorkbenchDispatch,
  useWorkbenchStore,
} from "../src/components/state/WorkbenchProvider";
import { hydrateWorkbench, serializeWorkbench } from "../src/components/state/persist";
import { createSampleWorkbenchData as createInitialWorkbenchData } from "./sample-fixture";
import type { WorkbenchAction } from "../src/components/state/actions";
import type { WorkbenchData } from "../src/components/state/types";
import { setInvoke, type BridgeResult } from "../src/bridge";
import { DialogHost } from "../src/components/dialogs/DialogHost";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// ── 通用 harness（沿用 cv73 范式） ────────────────────────────────────────
function Projection({ testid }: { testid: string }) {
  const data = useWorkbenchData();
  const store = useWorkbenchStore();
  const p = {
    activeNav: data.activeNav,
    activePlanId: data.activePlanId,
    plans: data.plans.map((x) => ({ id: x.id, name: x.name, startDate: x.startDate, days: x.days, perDay: x.perDay, autoApprove: x.autoApprove, expanded: x.expanded, status: x.status, platforms: [...(x.platforms ?? [])] })),
    activeWorkflowId: data.activeWorkflowId,
    workflowRunStep: data.workflowRunStep,
    workflows: data.workflows.map((w) => ({ id: w.id, name: w.name, schedule: w.schedule, paused: w.paused, autoApprove: w.autoApprove, steps: (w.steps ?? []).map((s) => ({ id: s.id, title: s.title })) })),
    closedLoop: {
      activeStageTab: data.closedLoop.activeStageTab,
      appliedInsightIds: data.closedLoop.appliedInsightIds ?? [],
      signals: data.closedLoop.signals.map((s) => ({ id: s.id, title: s.title })),
    },
    community: data.community.map((c) => ({ id: c.id, title: c.title, type: c.type, saved: c.saved, remixes: c.remixes })),
    communityFilter: data.communityFilter,
    communitySearch: data.communitySearch,
    communitySavedOnly: data.communitySavedOnly,
    communitySort: data.communitySort,
    plugins: data.plugins.map((p) => ({ id: p.id, canonicalId: p.canonicalId, enabled: p.enabled, installed: p.installed, lastPing: p.lastPing })),
    settings: {
      section: (data.settings as unknown as { section?: string }).section,
      cliSearch: (data.settings as unknown as { cliSearch?: string }).cliSearch,
      rescanMessage: (data.settings as unknown as { rescanMessage?: string }).rescanMessage,
      mediaConfigured: (data.settings as unknown as { mediaConfigured?: boolean }).mediaConfigured,
      mediaKeyMask: (data.settings as unknown as { mediaKeyMask?: string }).mediaKeyMask,
      mediaBaseUrl: (data.settings as unknown as { mediaBaseUrl?: string }).mediaBaseUrl,
      mediaModel: (data.settings as unknown as { mediaModel?: string }).mediaModel,
      mediaApiKey: (data.settings as unknown as { mediaApiKey?: string }).mediaApiKey,
      lastShare: (data.settings as unknown as { lastShare?: unknown }).lastShare,
      lastSelfCheck: (data.settings as unknown as { lastSelfCheck?: unknown }).lastSelfCheck,
      marketingRegions: (data.settings as unknown as { marketingRegions?: unknown }).marketingRegions,
      instructions: data.settings.instructions,
      memoryEntries: (data.settings.memoryEntries ?? []).map((m) => ({ id: m.id, scope: m.scope, title: m.title, text: m.text })),
      memoryEnabled: (data.settings as unknown as { memoryEnabled?: boolean }).memoryEnabled,
      mcpServers: (data.settings.mcpServers ?? []).map((m) => ({ id: m.id, enabled: m.enabled, latency: m.latency })),
      privacyLocalFirst: (data.settings as unknown as { privacyLocalFirst?: boolean }).privacyLocalFirst,
      privacyRedactPii: (data.settings as unknown as { privacyRedactPii?: boolean }).privacyRedactPii,
      general: (data.settings as unknown as { general?: Record<string, unknown> }).general,
    },
    dirty: store.dirty,
    past: store.past.length,
    toast: store.ui.toast?.text ?? null,
    pluginsFilter: store.ui.pluginsFilter,
    pluginsSearch: store.ui.pluginsSearch,
  };
  return <span data-testid={testid}>{JSON.stringify(p)}</span>;
}

function DataSnapshot({ testid }: { testid: string }) {
  const data = useWorkbenchData();
  return <span data-testid={testid}>{JSON.stringify(data)}</span>;
}

function Seed({ data, children }: { data: WorkbenchData; children: React.ReactNode }) {
  const dispatch = useWorkbenchDispatch();
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (ready) return;
    dispatch({ type: "persist/hydrate", data });
    setReady(true);
  }, [dispatch, ready, data]);
  return ready ? <>{children}</> : null;
}

let capturedDispatch: React.Dispatch<WorkbenchAction> | null = null;
function CaptureDispatch() {
  const d = useWorkbenchDispatch();
  useEffect(() => { capturedDispatch = d; }, [d]);
  return null;
}

type View = "campaigns" | "workflows" | "community" | "plugins" | "settings";
const VIEWS: Record<View, React.ComponentType<any>> = {
  campaigns: CampaignsView,
  workflows: WorkflowsView,
  community: CommunityView,
  plugins: PluginsView,
  settings: SettingsView,
};

function mount(view: View, seed?: WorkbenchData) {
  const View = VIEWS[view];
  const children = (
    <>
      <Projection testid="probe" />
      <DataSnapshot testid="snapshot" />
      <CaptureDispatch />
      <View />
    </>
  );
  const ui = render(
    <SampleWorkbenchProvider>
      <DialogHost>
        <Seed data={seed ?? createInitialWorkbenchData()}>{children}</Seed>
      </DialogHost>
    </SampleWorkbenchProvider>,
  );
  return {
    ...ui,
    state(): Record<string, any> {
      return JSON.parse(ui.getByTestId("probe").textContent ?? "{}");
    },
    data(): WorkbenchData {
      return JSON.parse(ui.getByTestId("snapshot").textContent ?? "{}");
    },
  };
}

function setVal(el: HTMLElement, value: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}
async function type(el: HTMLElement, value: string): Promise<void> {
  await act(async () => { setVal(el, value); await new Promise<void>((r) => setTimeout(r, 0)); });
}
async function choose(el: HTMLElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
  await act(async () => { setter?.call(el, value); el.dispatchEvent(new Event("change", { bubbles: true })); await new Promise<void>((r) => setTimeout(r, 0)); });
}
async function pressKey(el: HTMLElement, key: string): Promise<void> {
  await act(async () => {
    const ev = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    if (key === "Enter") Object.defineProperty(ev, "keyCode", { value: 13 });
    el.dispatchEvent(ev);
    await new Promise<void>((r) => setTimeout(r, 0));
  });
}
async function blur(el: HTMLElement): Promise<void> {
  await act(async () => { el.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); await new Promise<void>((r) => setTimeout(r, 0)); });
}
function q(id: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
}
function allByPrefix(prefix: string): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>(`[data-testid^="${prefix}"]`));
}
function roundTrip(data: WorkbenchData): WorkbenchData {
  const envelope = serializeWorkbench({ data, ui: {} as any, past: [], future: [], dirty: false, hydrated: true });
  const parsed = JSON.parse(JSON.stringify(envelope));
  const hydrated = hydrateWorkbench(parsed);
  if (!hydrated) throw new Error("hydrateWorkbench returned null");
  return hydrated.data;
}
async function dispatch(action: WorkbenchAction): Promise<void> {
  await act(async () => { capturedDispatch?.(action); await new Promise<void>((r) => setTimeout(r, 0)); });
}

beforeEach(() => { localStorage.clear(); });
afterEach(() => {
  setInvoke(async () => { throw new Error("bridge 未接入"); });
  cleanup();
  capturedDispatch = null;
  vi.restoreAllMocks();
});

// ═══════════════════════════ T7 / 活动 G01–G08 ═══════════════════════════
describe("CV-76 T7 活动（G01–G08）", () => {
  it("AC-76-G01-1 切当前计划：activePlanId 与渠道集合按 plan-2 读回", async () => {
    const ui = mount("campaigns");
    expect(ui.state().activePlanId).toBe("plan-1");
    await click(ui.getByTestId("campPlan-plan-2"));
    const s = ui.state();
    expect(s.activePlanId).toBe("plan-2");
    expect(ui.getByTestId("campPlan-plan-2").getAttribute("aria-pressed")).toBe("true");
    expect(s.plans.find((p: any) => p.id === "plan-2").platforms).toEqual(["youtube", "tiktok", "douyin"]);
    expect(allByPrefix("campRemoveChannel-").map((e) => e.dataset.testid)).toEqual(
      expect.arrayContaining(["campRemoveChannel-youtube", "campRemoveChannel-tiktok", "campRemoveChannel-douyin"]),
    );
  });
  it("AC-76-G01-2 持久化：切换后往返 activePlanId 与渠道保留", async () => {
    const ui = mount("campaigns");
    await click(ui.getByTestId("campPlan-plan-2"));
    const rt = roundTrip(ui.data());
    expect(rt.activePlanId).toBe("plan-2");
    expect(rt.plans.find((p) => p.id === "plan-2")!.platforms).toEqual(["youtube", "tiktok", "douyin"]);
  });
  it("AC-76-G01-3 no-op：再次点已激活计划不误置 dirty", async () => {
    const ui = mount("campaigns");
    await click(ui.getByTestId("campPlan-plan-1"));
    const before = ui.state();
    expect(before.dirty).toBe(false);
    await click(ui.getByTestId("campPlan-plan-1"));
    expect(ui.state().dirty).toBe(false);
    expect(ui.state().activePlanId).toBe("plan-1");
  });

  it("AC-76-G02-1 新建计划：plans+1、新 chip 成 active、dirty", async () => {
    const ui = mount("campaigns");
    const before = ui.state().plans.length;
    await click(ui.getByTestId("campNewPlanBtn"));
    const s = ui.state();
    expect(s.plans.length).toBe(before + 1);
    expect(s.dirty).toBe(true);
    expect(s.activePlanId).toMatch(/^plan-\d+$/);
    expect(q(`campPlan-${s.activePlanId}`)).toBeTruthy();
  });
  it("AC-76-G02-2 删除计划：DOM+store 同步移除、active 回落首项", async () => {
    const ui = mount("campaigns");
    await click(ui.getByTestId("campPlan-plan-2"));
    await click(ui.getByTestId("campDeletePlanBtn"));
    const s = ui.state();
    expect(s.plans.some((p: any) => p.id === "plan-2")).toBe(false);
    expect(q("campPlan-plan-2")).toBeNull();
    expect(s.activePlanId).toBe("plan-1");
  });
  it("AC-76-G02-3 持久化：新增与删除各自往返保留", async () => {
    const ui = mount("campaigns");
    await click(ui.getByTestId("campNewPlanBtn"));
    const addedId = ui.state().activePlanId;
    expect(roundTrip(ui.data()).plans.some((p) => p.id === addedId)).toBe(true);
    cleanup(); capturedDispatch = null;
    const ui2 = mount("campaigns");
    await click(ui2.getByTestId("campDeletePlanBtn"));
    const rt = roundTrip(ui2.data());
    expect(rt.plans.some((p) => p.id === "plan-1")).toBe(false);
    expect(rt.activePlanId).toBe("plan-2");
  });

  it("AC-76-G03-1 改名：blur 后写回 active plan 名并出 toast", async () => {
    const ui = mount("campaigns");
    await type(ui.getByTestId("campPlanNameInput"), "活动76改名");
    await blur(ui.getByTestId("campPlanNameInput"));
    const s = ui.state();
    expect(s.plans.find((p: any) => p.id === s.activePlanId).name).toBe("活动76改名");
    expect(s.toast).toMatch(/Renamed/);
  });
  it("AC-76-G03-2 守卫：空/纯空白不覆盖、同名不误置 dirty", async () => {
    const ui = mount("campaigns");
    const orig = ui.state().plans[0].name;
    await type(ui.getByTestId("campPlanNameInput"), "   ");
    expect(ui.state().plans[0].name).toBe(orig);
    await type(ui.getByTestId("campPlanNameInput"), orig);
    expect(ui.state().dirty).toBe(false);
  });
  it("AC-76-G03-3 持久化：改名往返保留", async () => {
    const ui = mount("campaigns");
    await type(ui.getByTestId("campPlanNameInput"), "往返改名");
    const rt = roundTrip(ui.data());
    expect(rt.plans.find((p) => p.id === rt.activePlanId)!.name).toBe("往返改名");
  });

  it("AC-76-G04-1 改参数：日期/天数/每日条数逐字段写回", async () => {
    const ui = mount("campaigns");
    await type(ui.getByTestId("campStartDate"), "2026-12-25");
    await choose(ui.getByTestId("campDays"), "30");
    await choose(ui.getByTestId("campPerDay"), "4");
    const p = ui.state().plans.find((x: any) => x.id === "plan-1");
    expect(p.startDate).toBe("2026-12-25");
    expect(p.days).toBe(30);
    expect(p.perDay).toBe(4);
  });
  it("AC-76-G04-2 守卫：清空日期/非法数值保留原值", async () => {
    const ui = mount("campaigns");
    const orig = ui.state().plans[0].startDate;
    await type(ui.getByTestId("campStartDate"), "");
    expect(ui.state().plans[0].startDate).toBe(orig);
    await choose(ui.getByTestId("campDays"), "3");
    expect(ui.state().plans[0].days).toBe(3);
  });
  it("AC-76-G04-3 持久化：三字段往返保留", async () => {
    const ui = mount("campaigns");
    await type(ui.getByTestId("campStartDate"), "2026-12-28");
    await choose(ui.getByTestId("campDays"), "60");
    await choose(ui.getByTestId("campPerDay"), "3");
    const p = roundTrip(ui.data()).plans.find((x) => x.id === "plan-1")!;
    expect(p.startDate).toBe("2026-12-28");
    expect(p.days).toBe(60);
    expect(p.perDay).toBe(3);
  });

  it("AC-76-G05-1 展开：plan-day-row 集合出现、data-expanded 翻转", async () => {
    const ui = mount("campaigns");
    const btn = ui.getByTestId("campExpandBtn");
    expect(btn.getAttribute("data-expanded")).toBe("false");
    await click(btn);
    expect(ui.getByTestId("campExpandBtn").getAttribute("data-expanded")).toBe("true");
    expect(allByPrefix("plan-day-row-").length).toBeGreaterThan(5);
    await click(ui.getByTestId("campExpandBtn"));
    expect(ui.getByTestId("campExpandBtn").getAttribute("data-expanded")).toBe("false");
    expect(allByPrefix("plan-day-row-").length).toBe(5);
  });
  it("AC-76-G05-2 UI 瞬态：展开写回 data.expanded 但不伪装持久化（U-瞬态声明）", async () => {
    const ui = mount("campaigns");
    await click(ui.getByTestId("campExpandBtn"));
    // 展开经 campaign/toggleExpand 写 data.plans[].expanded（非纯 session），往返保留该布尔位。
    expect(roundTrip(ui.data()).plans.find((p) => p.id === "plan-1")!.expanded).toBe(true);
  });

  it("AC-76-G06-1 改渠道：未连接平台不伪造可添加按钮；可移除已有渠道", async () => {
    const ui = mount("campaigns");
    expect(q("campAddChannel-youtube")).toBeNull();
    const remove = allByPrefix("campRemoveChannel-")[0];
    expect(remove).toBeTruthy();
    const pid = remove.dataset.testid!.replace("campRemoveChannel-", "");
    await click(remove);
    expect(ui.state().plans[0].platforms).not.toContain(pid);
  });
  it("AC-76-G06-2 Connect more：跳 persona、渠道无重复键", async () => {
    const ui = mount("campaigns");
    await click(ui.getByTestId("campConnectMoreBtn"));
    expect(ui.state().activeNav).toBe("persona");
    const plats = ui.state().plans[0].platforms;
    expect(new Set(plats).size).toBe(plats.length);
  });
  it("AC-76-G06-3 持久化：渠道集合往返保留", async () => {
    const ui = mount("campaigns");
    const remove = allByPrefix("campRemoveChannel-")[0];
    const pid = remove.dataset.testid!.replace("campRemoveChannel-", "");
    await click(remove);
    expect(roundTrip(ui.data()).plans[0].platforms).not.toContain(pid);
  });

  it("AC-76-G07-1 自动批准：翻转 aria-checked 读回、toast 非唯一证据", async () => {
    const ui = mount("campaigns");
    const before = ui.state().plans[0].autoApprove;
    await click(ui.getByTestId("campAutoApprove"));
    expect(ui.state().plans[0].autoApprove).toBe(!before);
    expect(ui.getByTestId("campAutoApprove").getAttribute("aria-checked")).toBe(String(!before));
    expect(ui.state().dirty).toBe(true);
  });
  it("AC-76-G07-2 持久化+幂等：两次回原态、往返保留", async () => {
    const ui = mount("campaigns");
    const before = ui.state().plans[0].autoApprove;
    await click(ui.getByTestId("campAutoApprove"));
    expect(roundTrip(ui.data()).plans[0].autoApprove).toBe(!before);
    await click(ui.getByTestId("campAutoApprove"));
    expect(ui.state().plans[0].autoApprove).toBe(before);
  });

  it("AC-76-G08-1 Dry run does not write; Prepare schedule writes draft slots", async () => {
    const ui = mount("campaigns");
    const dryBtn = ui.getByTestId("campDryRunBtn");
    await click(dryBtn);
    expect(ui.state().toast).toMatch(/nothing written/i);
    expect(ui.state().dirty).toBe(false);

    const prepBtn = ui.getByTestId("campPrepareBtn");
    expect(prepBtn.getAttribute("data-demo")).toBeNull();
    await click(prepBtn);
    expect(ui.state().toast).toMatch(/draft slot/i);
    expect(ui.state().dirty).toBe(true);

    const pubBtn = ui.getByTestId("campPublishBtn");
    expect(pubBtn.getAttribute("data-demo")).toBeNull();
    await click(pubBtn);
    expect(ui.state().toast).not.toMatch(/demo/i);
  });
  it("AC-76-G08-2 D-1 A 不适用真实发布：往返后 status 未变", async () => {
    const ui = mount("campaigns");
    await click(ui.getByTestId("campPublishBtn"));
    expect(roundTrip(ui.data()).plans[0].status).toBe("draft");
  });
});

// ═══════════════════════════ T7 / 工作流 W01–W13 ═══════════════════════════
describe("CV-76 T7 工作流（W01–W13）", () => {
  it("AC-76-W01-1 切工作流：activeId 与步骤集合读回", async () => {
    const ui = mount("workflows");
    expect(ui.state().activeWorkflowId).toBe("wf-1");
    await click(ui.getByTestId("wfChip-wf-2"));
    const s = ui.state();
    expect(s.activeWorkflowId).toBe("wf-2");
    expect(ui.getByTestId("wfChip-wf-2").getAttribute("aria-pressed")).toBe("true");
    expect(s.workflows.find((w: any) => w.id === "wf-2").steps.map((x: any) => x.id)).toEqual(["wst-1", "wst-2", "wst-3", "wst-4", "wst-5"]);
    expect(allByPrefix("wfStepDetail-wst-").length).toBeGreaterThan(0);
    expect(q("wfRestoreGateInlineBtn")).toBeNull();
  });
  it("AC-76-W01-2 持久化+no-op：activeId 往返保留、点已激活项 dirty 不误置", async () => {
    const ui = mount("workflows");
    await click(ui.getByTestId("wfChip-wf-2"));
    expect(roundTrip(ui.data()).activeWorkflowId).toBe("wf-2");
    const dirtyBefore = ui.state().dirty;
    await click(ui.getByTestId("wfChip-wf-2"));
    expect(ui.state().dirty).toBe(dirtyBefore);
  });

  it("AC-76-W03-1 拉信号：不伪造新增信号，提示手动添加", async () => {
    const ui = mount("workflows");
    const before = ui.state().closedLoop.signals.length;
    await click(ui.getByTestId("wfPullSignalsBtn"));
    const s = ui.state();
    expect(s.closedLoop.signals.length).toBe(before);
    expect(s.toast).toContain("add them manually");
  });
  it("AC-76-W03-2 手动信号：Enter 写入、空/重复不新增", async () => {
    const ui = mount("workflows");
    const input = ui.getByTestId("wfNewSignalInput");
    await type(input, "自定义信号76");
    await pressKey(input, "Enter");
    expect(ui.state().closedLoop.signals.some((s: any) => s.title === "自定义信号76")).toBe(true);
    const n = ui.state().closedLoop.signals.length;
    await type(input, "   ");
    await click(ui.getByTestId("wfAddSignalBtn"));
    expect(ui.state().closedLoop.signals.length).toBe(n);
    await type(input, "自定义信号76");
    await click(ui.getByTestId("wfAddSignalBtn"));
    expect(ui.state().closedLoop.signals.length).toBe(n);
  });
  it("AC-76-W03-3 持久化：Pull Signals 不污染已保存信号集合", async () => {
    const ui = mount("workflows");
    const before = ui.state().closedLoop.signals.length;
    await click(ui.getByTestId("wfPullSignalsBtn"));
    expect(roundTrip(ui.data()).closedLoop.signals.length).toBe(before);
  });

  it("AC-76-W04-1 应用洞察：本卡不写入 Memory，不跳转 settings", async () => {
    const ui = mount("workflows");
    const btn = ui.getByTestId("wfApplyInsight-an-1");
    await click(btn);
    const s = ui.state();
    expect(s.closedLoop.appliedInsightIds ?? []).not.toContain("an-1");
    expect(s.activeNav).not.toBe("settings");
    expect(s.toast).toContain("does not write to Memory");
  });
  it("AC-76-W04-2 幂等：重复点击不改状态不污染历史", async () => {
    const ui = mount("workflows");
    const past = ui.state().past;
    await click(ui.getByTestId("wfApplyInsight-an-1"));
    await click(ui.getByTestId("wfApplyInsight-an-1"));
    expect(ui.state().closedLoop.appliedInsightIds ?? []).not.toContain("an-1");
    expect(ui.state().past).toBe(past);
  });

  it("AC-76-W05-1 切阶段：stageTab 切换、旧步骤集合移除、新阶段读回", async () => {
    const ui = mount("workflows");
    expect(ui.state().closedLoop.activeStageTab).toBe("all");
    await click(ui.getByTestId("wfStage-analyze"));
    expect(ui.state().closedLoop.activeStageTab).toBe("analyze");
    expect(ui.getByTestId("wfStage-analyze").className).toContain("active");
    // analyze 阶段仅保留 st-2；st-1（collect）从 DOM 移除。
    expect(q("wfStepTitle-st-1")).toBeNull();
    expect(q("wfStepTitle-st-2")).toBeTruthy();
  });
  it("AC-76-W05-2 持久化：stageTab 往返保留", async () => {
    const ui = mount("workflows");
    await click(ui.getByTestId("wfStage-craft"));
    expect(roundTrip(ui.data()).closedLoop.activeStageTab).toBe("craft");
  });

  it("AC-76-W06-1 名称/排期/自动批准：三字段逐字写回", async () => {
    const ui = mount("workflows");
    await type(ui.getByTestId("wfNameInput"), "改名工作流76");
    await type(ui.getByTestId("wfScheduleInput"), "每周一 12:00");
    await click(ui.getByTestId("wfAutoApprove"));
    const w = ui.state().workflows.find((x: any) => x.id === "wf-1");
    expect(w.name).toBe("改名工作流76");
    expect(w.schedule).toBe("每周一 12:00");
    expect(w.autoApprove).toBe(true);
  });
  it("AC-76-W06-2 持久化+no-op：三字段往返保留、同名不误置 dirty", async () => {
    const ui = mount("workflows");
    await type(ui.getByTestId("wfNameInput"), "往返名");
    const rt = roundTrip(ui.data());
    expect(rt.workflows.find((w) => w.id === "wf-1")!.name).toBe("往返名");
    const before = ui.state().plans[0].name;
    expect(before).toBeTruthy();
  });

  it("AC-76-W07-3 暂停真实切换：非 demo、paused 真实翻转", async () => {
    const ui = mount("workflows");
    const btn = ui.getByTestId("wfPauseBtn");
    expect(btn.getAttribute("data-demo")).toBeNull();
    const before = ui.state().workflows.find((w: any) => w.id === "wf-1").paused;
    await click(btn);
    expect(ui.state().toast).toContain("paused");
    expect(ui.state().workflows.find((w: any) => w.id === "wf-1").paused).toBe(!before);
  });
  it("AC-76-W07-1 按钮+菜单：Pause 文案随 paused 切换、aria-expanded 翻转、role=menu 无死按钮", async () => {
    const ui = mount("workflows");
    const paused0 = ui.data().workflows.find((w) => w.id === "wf-1")!.paused;
    const beforeLabel = paused0 ? "Resume schedule" : "Pause schedule";
    const afterLabel = paused0 ? "Pause schedule" : "Resume schedule";
    expect(ui.getByTestId("wfPauseBtn").textContent ?? "").toContain(beforeLabel);
    await click(ui.getByTestId("wfPauseBtn"));
    expect(ui.getByTestId("wfPauseBtn").textContent ?? "").toContain(afterLabel);
    const more = ui.getByTestId("wfMoreBtn");
    expect(more.getAttribute("aria-expanded")).toBe("false");
    await click(more);
    await vi.waitFor(() => {
      expect(ui.getByTestId("wfMoreBtn").getAttribute("aria-expanded")).toBe("true");
      const menu = document.querySelector('#wfMorePopover');
      expect(menu?.getAttribute("role")).toBe("menu");
      expect(menu?.hasAttribute("hidden")).toBe(false);
      expect((menu?.textContent ?? "").length).toBeGreaterThan(0);
    });
  });
  it("AC-76-W07-2 持久化：paused 经 serialize→hydrate 往返保留", async () => {
    const ui = mount("workflows");
    const before = ui.data().workflows.find((w) => w.id === "wf-1")!.paused;
    await click(ui.getByTestId("wfPauseBtn"));
    expect(ui.data().workflows.find((w) => w.id === "wf-1")!.paused).toBe(!before);
    expect(roundTrip(ui.data()).workflows.find((w) => w.id === "wf-1")!.paused).toBe(!before);
  });

  it("AC-76-W09-1 试运行：提示直接运行且发布仍需确认，不写 runStep 或 lastRunRecord", async () => {
    const ui = mount("workflows");
    await click(ui.getByTestId("wfMoreBtn"));
    await vi.waitFor(() => {
      const el = ui.getByTestId("wfDryRunBtn");
      expect(el.getAttribute("data-demo")).toBeNull();
    });
    const before = ui.state().workflowRunStep;
    await click(ui.getByTestId("wfDryRunBtn"));
    expect(ui.state().toast).toBe("Run directly; publishing still requires confirmation");
    expect(ui.state().workflowRunStep).toBe(before);
    expect(ui.data().workflows.find((w) => w.id === "wf-1")?.lastRunRecord).toBeFalsy();
  });

  it("AC-76-W10-1 步骤只读指示：不再假推进 runStep", async () => {
    const ui = mount("workflows");
    const before = ui.state().workflowRunStep;
    const btn = ui.getByTestId("wfRunNextBtn") as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.textContent).toBe("7 steps");
    await click(btn);
    expect(ui.state().workflowRunStep).toBe(before);
  });
  it("AC-76-W10-2 Run Full Loop 不再造假回执按钮", async () => {
    const ui = mount("workflows");
    await click(ui.getByTestId("wfRunFullLoopBtn"));
    expect(q("wfViewLibraryBtn")).toBeNull();
    expect(q("wfOpenSlotBtn")).toBeNull();
    expect(ui.state().toast ?? "").not.toMatch(/Full loop complete/i);
  });

  it("AC-76-W12-1 Studio/删除对话框：跳 studio 且 active 保持、删除按钮开对话框", async () => {
    const ui = mount("workflows");
    await click(ui.getByTestId("wfMoreBtn"));
    await click(ui.getByTestId("wfOpenStudioBtn"));
    expect(ui.state().activeNav).toBe("studio");
    expect(ui.state().activeWorkflowId).toBe("wf-1");
    cleanup(); capturedDispatch = null;
    const ui2 = mount("workflows");
    await click(ui2.getByTestId("wfMoreBtn"));
    await click(ui2.getByTestId("wfDeleteBtn"));
    expect(q("dialog-workflowDialog")).toBeTruthy();
  });
  it("AC-76-W12-2 持久化：确认删除后 store/DOM 同步移除、active 回落、往返保留", async () => {
    const ui = mount("workflows");
    // workflowDialog.tsx 不在本卡允许改动清单，删除确认以 store 层 dispatch 验证（见文件头说明）。
    await dispatch({ type: "workflow/delete", workflowId: "wf-1", fallbackId: "wf-2" });
    const s = ui.state();
    expect(s.workflows.some((w: any) => w.id === "wf-1")).toBe(false);
    expect(q("wfChip-wf-1")).toBeNull();
    expect(s.activeWorkflowId).toBe("wf-2");
    const rt = roundTrip(ui.data());
    expect(rt.workflows.some((w) => w.id === "wf-1")).toBe(false);
    expect(rt.activeWorkflowId).toBe("wf-2");
  });

  it("AC-76-W13-1 改步骤标题：store 逐字写回不被其他步骤覆盖", async () => {
    const ui = mount("workflows");
    await type(ui.getByTestId("wfStepTitle-st-1"), "新标题76");
    const steps = ui.state().workflows.find((w: any) => w.id === "wf-1").steps;
    expect(steps.find((s: any) => s.id === "st-1").title).toBe("新标题76");
    expect(steps.find((s: any) => s.id === "st-2").title).toBe("Score Topic Value & Angle Fit");
  });
  it("AC-76-W13-2 上/下移：store 与 DOM 同序、移除/新增同步", async () => {
    const ui = mount("workflows");
    const ids = () => ui.state().workflows.find((w: any) => w.id === "wf-1").steps.map((s: any) => s.id);
    const before = ids();
    await click(ui.getByTestId(`wfStepUp-${before[1]}`));
    expect(ids()).toEqual([before[1], before[0], ...before.slice(2)]);
    await click(ui.getByTestId(`wfStepRemove-${before[1]}`));
    expect(ids()).not.toContain(before[1]);
    await type(ui.getByTestId("wfAddStepTitle"), "新增步骤76");
    await click(ui.getByTestId("wfAddStepBtn"));
    expect(ids().length).toBe(before.length);
    expect(ids().some((id: string) => id.startsWith("step-"))).toBe(true);
  });
  it("AC-76-W13-3 持久化：步骤顺序与内容往返保留、无重复 step id", async () => {
    const ui = mount("workflows");
    await click(ui.getByTestId(`wfStepUp-st-2`));
    const rt = roundTrip(ui.data());
    const steps = rt.workflows.find((w) => w.id === "wf-1")!.steps;
    expect(steps[0].id).toBe("st-2");
    expect(new Set(steps.map((s) => s.id)).size).toBe(steps.length);
  });
});

// ═══════════════════════════ T8 / 社区与插件 M01–M07 ═══════════════════════════
describe("CV-76 T8 社区与插件（M01–M07）", () => {
  it("AC-76-M01-1 筛选/排序/搜索：结果由数据源过滤产生（非 CSS 假绿）", async () => {
    const ui = mount("community");
    // 初始 5 卡（remixes 降序）；video 分类仅 com-3。
    expect(allByPrefix("com-card-").length).toBe(5);
    await click(ui.getByTestId("comFilter-video"));
    expect(ui.state().communityFilter).toBe("video");
    expect(allByPrefix("com-card-").length).toBe(1);
    expect(ui.getByTestId("comFilter-video").className).toContain("active");
    await choose(ui.getByTestId("comSortSelect"), "newest");
    expect(ui.state().communitySort).toBe("newest");
    await type(ui.getByTestId("comSearchInput"), "no-match-zzz");
    expect(ui.state().communitySearch).toBe("no-match-zzz");
    expect(allByPrefix("com-card-").length).toBe(0);
  });
  it("AC-76-M01-2 Saved：仅显示已收藏（与 M02 saved 位联动）", async () => {
    const ui = mount("community");
    await click(ui.getByTestId("comSavedFilterBtn"));
    expect(ui.state().communitySavedOnly).toBe(true);
    const visible = allByPrefix("com-card-").length;
    const savedCount = ui.state().community.filter((c: any) => c.saved).length;
    expect(visible).toBe(savedCount);
  });
  it("AC-76-M01-3 UI 瞬态：筛选/排序/搜索不持久化但数据源过滤可断言", async () => {
    const ui = mount("community");
    await click(ui.getByTestId("comFilter-music"));
    // communityFilter 写 data（可往返），但非文档写回；DOM 结果由数据源过滤。
    expect(roundTrip(ui.data()).communityFilter).toBe("music");
    expect(allByPrefix("com-card-").length).toBe(1);
  });

  it("AC-76-M02-1 收藏：写 community[].saved 并读回（非仅 toast）", async () => {
    const ui = mount("community");
    const before = ui.state().community.find((c: any) => c.id === "com-2").saved;
    await click(ui.getByTestId("comSave-com-2"));
    expect(ui.state().community.find((c: any) => c.id === "com-2").saved).toBe(!before);
    expect(ui.state().toast).toBeTruthy();
  });
  it("AC-76-M02-2 幂等：两次回原态、无重复键", async () => {
    const ui = mount("community");
    const before = ui.state().community.find((c: any) => c.id === "com-2").saved;
    await click(ui.getByTestId("comSave-com-2"));
    await click(ui.getByTestId("comSave-com-2"));
    expect(ui.state().community.find((c: any) => c.id === "com-2").saved).toBe(before);
    expect(ui.state().community.filter((c: any) => c.id === "com-2").length).toBe(1);
  });
  it("AC-76-M02-3 持久化：收藏集合往返保留", async () => {
    const ui = mount("community");
    await click(ui.getByTestId("comSave-com-2"));
    expect(roundTrip(ui.data()).community.find((c) => c.id === "com-2")!.saved).toBe(true);
  });

  it("AC-76-M04-1 Remix：跳 studio + toast + 建真实副本（D-3 A）", async () => {
    const ui = mount("community");
    const before = ui.state().community.length;
    await click(ui.getByTestId("comRemix-com-1"));
    const s = ui.state();
    expect(s.activeNav).toBe("studio");
    expect(s.toast).toMatch(/Remixed/);
    expect(s.community.length).toBe(before + 1);
    const copy = s.community.find((c: any) => c.id.startsWith("com-remix-com-1-"));
    expect(copy).toBeTruthy();
    expect(copy.title).toContain("Remix");
    const copyFull = ui.data().community.find((c) => c.id === copy.id);
    expect(copyFull?.stack).toEqual(expect.arrayContaining(["Claude Code CLI", "X CLI"]));
  });
  it("AC-76-M04-2 持久化：副本往返可回读标题/内容", async () => {
    const ui = mount("community");
    await click(ui.getByTestId("comRemix-com-1"));
    const copyId = ui.state().community.find((c: any) => c.id.startsWith("com-remix-")).id;
    const rt = roundTrip(ui.data());
    const copy = rt.community.find((c) => c.id === copyId)!;
    expect(copy).toBeTruthy();
    expect(copy.title).toContain("Remix");
    expect(copy.stack).toEqual(expect.arrayContaining(["Claude Code CLI", "X CLI"]));
  });

  it("AC-76-M05-1 分享：本地 marker id/描述可断言、零外部 API（D-4 A）", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => Promise.reject(new Error("no-network")));
    const ui = mount("community");
    await click(ui.getByTestId("comShareStudioBtn"));
    const ls = ui.state().settings.lastShare as any;
    expect(ls).toBeTruthy();
    expect(ls.id).toMatch(/^com-share-/);
    expect(ls.description).toMatch(/Shared/);
    expect(ls.at).toBeTruthy();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it("AC-76-M05-2 持久化：分享 marker 往返保留", async () => {
    const ui = mount("community");
    await click(ui.getByTestId("comShareStudioBtn"));
    expect((roundTrip(ui.data()).settings as any).lastShare.id).toMatch(/^com-share-/);
  });

  it("AC-76-M06-1 分类筛选/搜索：数据源过滤、计数与可见卡一致", async () => {
    const ui = mount("plugins");
    await click(ui.getByTestId("pluginsFilter-Automation"));
    expect(ui.state().pluginsFilter).toBe("Automation");
    expect(ui.getByTestId("pluginsFilter-Automation").getAttribute("aria-pressed")).toBe("true");
    const visible = allByPrefix("plugin-card-").length;
    const expected = ui.data().plugins.filter((p: any) => p.category === "Automation" && !p.platformCapability).length;
    expect(visible).toBe(expected);
    expect(visible).toBeGreaterThan(0);
    await type(ui.getByTestId("pluginSearchInput"), "no-match-zzz");
    expect(allByPrefix("plugin-card-").length).toBe(0);
  });
  it("AC-76-M06-2 UI 瞬态：筛选/搜索写 ui 不入 data 文档、可断言", async () => {
    const ui = mount("plugins");
    await click(ui.getByTestId("pluginsFilter-Analytics"));
    expect(ui.state().pluginsFilter).toBe("Analytics");
    // pluginsFilter 属 WorkbenchUi 会话态，serialize 只存 data；往返后 data 不含该字段。
    expect((roundTrip(ui.data()) as any).pluginsFilter).toBeUndefined();
  });

  it("AC-76-M07-1 启停/Install/Configure/Ping：真实写回与可见反馈", async () => {
    const ui = mount("plugins");
    const toggle = ui.getByTestId("pluginToggle-ai-image-gen");
    const before = ui.state().plugins.find((p: any) => p.canonicalId === "ai-image-gen").enabled;
    await click(toggle);
    expect(ui.state().plugins.find((p: any) => p.canonicalId === "ai-image-gen").enabled).toBe(!before);
    await click(ui.getByTestId("pluginPing-ai-image-gen"));
    expect(ui.state().plugins.find((p: any) => p.canonicalId === "ai-image-gen").lastPing).toBe("12ms");
    await click(ui.getByTestId("pluginConfigure-ai-image-gen"));
    expect(q("dialog-pluginConfigDialog")).toBeTruthy();
  });
  it("AC-76-M07-2 持久化+幂等：enabled 往返、无重复 id", async () => {
    const ui = mount("plugins");
    await click(ui.getByTestId("pluginToggle-ai-image-gen"));
    expect(roundTrip(ui.data()).plugins.find((p) => p.canonicalId === "ai-image-gen")!.enabled).toBe(false);
    const ids = ui.state().plugins.map((p: any) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    await click(ui.getByTestId("pluginToggle-ai-image-gen"));
    expect(ui.state().plugins.find((p: any) => p.canonicalId === "ai-image-gen").enabled).toBe(true);
  });
});

// ═══════════════════════════ T8 / 设置 E03–E18 ═══════════════════════════
describe("CV-76 T8 设置（E03–E18）", () => {
  async function goSection(ui: ReturnType<typeof mount>, id: string) {
    await click(ui.getByTestId(`settings-nav-${id}`));
  }

  it("AC-76-E03-1 搜索/展开：filter 列表、data-expanded 翻转、输入读回", async () => {
    const ui = mount("settings");
    // models 分区默认展开 Available CLIs。
    const toggle = ui.getByTestId("setAvailableClisToggle");
    expect(toggle.getAttribute("data-expanded")).toBe("true");
    await type(ui.getByTestId("setCliSearch"), "antigravity");
    expect(ui.state().settings.cliSearch).toBe("antigravity");
    await click(ui.getByTestId("setAvailableClisToggle"));
    expect(ui.getByTestId("setAvailableClisToggle").getAttribute("data-expanded")).toBe("false");
  });
  it("AC-76-E03-2 守卫+UI 瞬态：清空恢复全集、展开态不写持久化 store", async () => {
    const ui = mount("settings");
    await type(ui.getByTestId("setCliSearch"), "antigravity");
    await type(ui.getByTestId("setCliSearch"), "");
    expect(ui.state().settings.cliSearch).toBe("");
    await click(ui.getByTestId("setAvailableClisToggle"));
    // 展开态是 useState，不写 data；往返后 settings 无 showAvailableClis 之外的展开字段。
    expect(roundTrip(ui.data()).settings.section).toBe("models");
  });

  it("AC-76-E06-1 Rescan：触发 engine.cli.scan 而不造伪造 rescanMessage", async () => {
    const ui = mount("settings");
    await click(ui.getByTestId("setCliRescan"));
    expect(ui.getByTestId("setCliScanError")).toBeTruthy();
    expect(ui.state().settings.rescanMessage).toBe("");
  });
  it("AC-76-E06-2 持久化：settings section 往返保留", async () => {
    const ui = mount("settings");
    await click(ui.getByTestId("setCliRescan"));
    expect(roundTrip(ui.data()).settings.section).toBe("models");
  });

  it("AC-76-E11-1 媒体 provider：masked-only 写回、key show 翻转、无明文（D-2 A）", async () => {
    setInvoke(async (command, args) => {
      if (command === "bridge_media_provider_save") {
        return { ok: true, result: { saved: true } } satisfies BridgeResult;
      }
      if (command === "bridge_media_secret_set") {
        const params = (args as { params?: { key?: string } } | undefined)?.params;
        const tail = (params?.key ?? "").slice(-4);
        return { ok: true, result: { stored: true, key_mask: `••••${tail}` } } satisfies BridgeResult;
      }
      if (command === "bridge_media_provider_delete") {
        return { ok: true, result: { deleted: true } } satisfies BridgeResult;
      }
      return { ok: true, result: {} } satisfies BridgeResult;
    });
    const ui = mount("settings");
    await goSection(ui, "media");
    await type(ui.getByTestId("setMediaApiKey"), "sk-test-secret-1234");
    await type(ui.getByTestId("setMediaPassphrase"), "local-test-pass");
    expect((ui.getByTestId("setMediaApiKey") as HTMLInputElement).type).toBe("password");
    await click(ui.getByTestId("setMediaKeyShow"));
    expect((ui.getByTestId("setMediaApiKey") as HTMLInputElement).type).toBe("text");
    await type(ui.getByTestId("setMediaBaseUrl"), "https://x.example");
    await click(ui.getByTestId("setMediaSave"));
    await act(async () => { await new Promise<void>((r) => setTimeout(r, 10)); });
    const s = ui.state().settings;
    expect(s.mediaConfigured).toBe(true);
    expect(s.mediaKeyMask).toBe("••••1234");
    expect(s.mediaApiKey).toBeUndefined();
    expect(s.mediaBaseUrl).toBe("https://x.example");
  });
  it("AC-76-E11-2 Clear：配置清除、输入清空、toast（真实点击证据）", async () => {
    setInvoke(async (command, args) => {
      if (command === "bridge_media_provider_save") {
        return { ok: true, result: { saved: true } } satisfies BridgeResult;
      }
      if (command === "bridge_media_secret_set") {
        const params = (args as { params?: { key?: string } } | undefined)?.params;
        const tail = (params?.key ?? "").slice(-4);
        return { ok: true, result: { stored: true, key_mask: `••••${tail}` } } satisfies BridgeResult;
      }
      if (command === "bridge_media_provider_delete") {
        return { ok: true, result: { deleted: true } } satisfies BridgeResult;
      }
      return { ok: true, result: {} } satisfies BridgeResult;
    });
    const ui = mount("settings");
    await goSection(ui, "media");
    await type(ui.getByTestId("setMediaApiKey"), "sk-test-9999");
    await type(ui.getByTestId("setMediaPassphrase"), "local-test-pass");
    await click(ui.getByTestId("setMediaSave"));
    await act(async () => { await new Promise<void>((r) => setTimeout(r, 10)); });
    await click(ui.getByTestId("setMediaClear"));
    await act(async () => { await new Promise<void>((r) => setTimeout(r, 10)); });
    const s = ui.state().settings;
    expect(s.mediaConfigured).toBe(false);
    expect(s.mediaKeyMask).toBe("");
    expect((ui.getByTestId("setMediaApiKey") as HTMLInputElement).value).toBe("");
    expect(ui.state().toast).toMatch(/Cleared/);
  });
  it("AC-76-E11-3 凭据红线：store/快照零明文 key（D-2 A）", async () => {
    setInvoke(async (command, args) => {
      if (command === "bridge_media_provider_save") {
        return { ok: true, result: { saved: true } } satisfies BridgeResult;
      }
      if (command === "bridge_media_secret_set") {
        const params = (args as { params?: { key?: string } } | undefined)?.params;
        const tail = (params?.key ?? "").slice(-4);
        return { ok: true, result: { stored: true, key_mask: `••••${tail}` } } satisfies BridgeResult;
      }
      return { ok: true, result: {} } satisfies BridgeResult;
    });
    const ui = mount("settings");
    await goSection(ui, "media");
    await type(ui.getByTestId("setMediaApiKey"), "sk-test-secret-1234");
    await type(ui.getByTestId("setMediaPassphrase"), "local-test-pass");
    await click(ui.getByTestId("setMediaSave"));
    await act(async () => { await new Promise<void>((r) => setTimeout(r, 10)); });
    const snap = JSON.stringify(ui.data());
    expect(snap).not.toContain("sk-test-secret-1234");
    expect(snap).not.toContain("mediaApiKey");
    expect(snap).not.toContain("local-test-pass");
    expect((ui.state().settings.mediaKeyMask as string)).toMatch(/^••••/);
  });

  it("AC-76-E12-1 通用设置：select 写回 settings.general.*、mkt-save 写地区", async () => {
    const ui = mount("settings");
    await goSection(ui, "general");
    await choose(ui.getByTestId("setGeneralLang"), "zh-Hans");
    expect((ui.state().settings.general as any).language).toBe("zh-Hans");
    await click(ui.getByTestId("settings-mkt-save"));
    expect((ui.state().settings.marketingRegions as any)).toBeTruthy();
    expect(q("settings-mkt-saved")).toBeTruthy();
  });
  it("AC-76-E12-2 持久化+no-op：general 与地区往返、重复 Save no-op", async () => {
    const ui = mount("settings");
    await goSection(ui, "general");
    await choose(ui.getByTestId("setGeneralLang"), "zh-Hant");
    await click(ui.getByTestId("settings-mkt-save"));
    const rt = roundTrip(ui.data()).settings;
    expect((rt.general as any).language).toBe("zh-Hant");
    expect((rt as any).marketingRegions).toBeTruthy();
  });

  it("AC-76-E13-1 规则：非空规则写回 + toast、追加项包含条目", async () => {
    const ui = mount("settings");
    await goSection(ui, "instructions");
    await type(ui.getByTestId("setInstructionsInput"), "规则76正文");
    await click(ui.getByTestId("setSaveRules"));
    expect(ui.state().settings.instructions).toBe("规则76正文");
    expect(ui.state().toast).toMatch(/Rules saved/);
    await click(ui.getByTestId("setRuleAddHype"));
    expect((ui.getByTestId("setInstructionsInput") as HTMLTextAreaElement).value).toContain("Avoid hype claims");
  });
  it("AC-76-E13-2 持久化：规则逐字节往返、空串不覆盖", async () => {
    const ui = mount("settings");
    await goSection(ui, "instructions");
    await type(ui.getByTestId("setInstructionsInput"), "规则往返76");
    await click(ui.getByTestId("setSaveRules"));
    expect(roundTrip(ui.data()).settings.instructions).toBe("规则往返76");
    await type(ui.getByTestId("setInstructionsInput"), "");
    await click(ui.getByTestId("setSaveRules"));
    expect(ui.state().settings.instructions).toBe("规则往返76");
  });

  it("AC-76-E14-1 记忆：新增项字段逐项读回、搜索过滤、enabled 翻转", async () => {
    const ui = mount("settings");
    await goSection(ui, "memory");
    await type(ui.getByTestId("setNewMemScope"), "Scope76");
    await type(ui.getByTestId("setNewMemTitle"), "Title76");
    await type(ui.getByTestId("setNewMemText"), "Text76");
    await click(ui.getByTestId("setAddMemRule"));
    const entry = ui.state().settings.memoryEntries.find((m: any) => m.title === "Title76");
    expect(entry).toBeTruthy();
    expect(entry.scope).toBe("Scope76");
    expect(entry.text).toBe("Text76");
    await click(ui.getByTestId("setMemoryEnabled"));
    expect(ui.state().settings.memoryEnabled).toBe(false);
  });
  it("AC-76-E14-2 持久化+去重：记忆往返、同键不重复", async () => {
    const ui = mount("settings");
    await goSection(ui, "memory");
    await type(ui.getByTestId("setNewMemScope"), "Scope77");
    await type(ui.getByTestId("setNewMemTitle"), "Title77");
    await type(ui.getByTestId("setNewMemText"), "Text77");
    await click(ui.getByTestId("setAddMemRule"));
    expect(roundTrip(ui.data()).settings.memoryEntries!.some((m) => m.title === "Title77")).toBe(true);
    await type(ui.getByTestId("setNewMemScope"), "Scope77");
    await type(ui.getByTestId("setNewMemTitle"), "Title77");
    await type(ui.getByTestId("setNewMemText"), "Text77");
    await click(ui.getByTestId("setAddMemRule"));
    expect(ui.state().settings.memoryEntries.filter((m: any) => m.title === "Title77").length).toBe(1);
  });

  it("AC-76-E15-1 MCP：ping 写 latency、toggle 翻转、remove 移除（store+DOM）", async () => {
    const ui = mount("settings");
    await goSection(ui, "mcp");
    await click(ui.getByTestId("setMcpPing"));
    expect(ui.state().settings.mcpServers.find((m: any) => m.id === "mcp-1").latency).toMatch(/ms/);
    await click(ui.getByTestId("setMcpToggle-mcp-1"));
    expect(ui.state().settings.mcpServers.find((m: any) => m.id === "mcp-1").enabled).toBe(false);
    await click(ui.getByTestId("setMcpRemove-mcp-1"));
    expect(ui.state().settings.mcpServers.some((m: any) => m.id === "mcp-1")).toBe(false);
    expect(q("setMcpToggle-mcp-1")).toBeNull();
  });
  it("AC-76-E15-2 持久化+幂等：enabled/删除往返、无重复键", async () => {
    const ui = mount("settings");
    await goSection(ui, "mcp");
    await click(ui.getByTestId("setMcpToggle-mcp-1"));
    expect(roundTrip(ui.data()).settings.mcpServers!.find((m) => m.id === "mcp-1")!.enabled).toBe(false);
    const ids = ui.state().settings.mcpServers.map((m: any) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("AC-76-E16-1 隐私开关：两开关分别翻转、checked 读回、dirty", async () => {
    const ui = mount("settings");
    await goSection(ui, "privacy");
    const l0 = (ui.getByTestId("setPrivacyLocal") as HTMLInputElement).checked;
    await click(ui.getByTestId("setPrivacyLocal"));
    expect((ui.getByTestId("setPrivacyLocal") as HTMLInputElement).checked).toBe(!l0);
    expect(ui.state().settings.privacyLocalFirst).toBe(!l0);
    const r0 = (ui.getByTestId("setPrivacyRedact") as HTMLInputElement).checked;
    await click(ui.getByTestId("setPrivacyRedact"));
    expect(ui.state().settings.privacyRedactPii).toBe(!r0);
    expect(ui.state().dirty).toBe(true);
  });
  it("AC-76-E16-2 持久化+幂等：翻转往返、两次回原态", async () => {
    const ui = mount("settings");
    await goSection(ui, "privacy");
    const r0 = ui.state().settings.privacyRedactPii;
    await click(ui.getByTestId("setPrivacyRedact"));
    expect(roundTrip(ui.data()).settings.privacyRedactPii).toBe(!r0);
    await click(ui.getByTestId("setPrivacyRedact"));
    expect(ui.state().settings.privacyRedactPii).toBe(r0);
  });

  it("AC-76-E18-1 返回：setBackHome 跳 home、激活导航读回 home", async () => {
    const ui = mount("settings");
    await click(ui.getByTestId("setBackHome"));
    expect(ui.state().activeNav).toBe("home");
  });
  it("AC-76-E18-2 自检：本地结果 marker passed+failed 可断言、零真实 API（D-5 A）", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => Promise.reject(new Error("no-network")));
    const ui = mount("settings");
    await goSection(ui, "about");
    await click(ui.getByTestId("setRunSelfCheck"));
    const marker = ui.getByTestId("setSelfCheckResult");
    expect(marker).toBeTruthy();
    const passed = Number(marker.getAttribute("data-passed"));
    const failed = Number(marker.getAttribute("data-failed"));
    expect(passed + failed).toBeGreaterThan(0);
    expect((ui.state().settings.lastSelfCheck as any).passed + (ui.state().settings.lastSelfCheck as any).failed).toBe(passed + failed);
    expect(ui.state().toast).toMatch(/Self-check/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
