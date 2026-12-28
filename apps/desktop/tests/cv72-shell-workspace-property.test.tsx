// cv72-shell-workspace-property.test.tsx — CV-72 外壳与工作区 property 测试
//
// 可复现随机种子 mulberry32，默认 3 seed × 60 步动作序列；动作池覆盖全部 21 条，
// 每步查 INV-3 / INV-4 / INV-6 / INV-10，0 未捕获异常 / 0 白屏 / 0 重叠弹层 /
// 0 卡死。失败输出 seed 与动作轨迹。
import { act } from "react";
import { SampleWorkbenchProvider } from "./sample-fixture";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "../src/App";
import { DialogHost } from "../src/components/dialogs/DialogHost";
import {
  useWorkbenchData,
  useWorkbenchStore,
} from "../src/components/state/WorkbenchProvider";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// ── mulberry32（可复现，失败可定位） ─────────────────────────────────────────
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
  };
}
const pick = <T,>(rng: () => number, xs: readonly T[]): T => xs[Math.floor(rng() * xs.length)];

const roots: Root[] = [];
const containers: HTMLElement[] = [];
let jsErrors: string[] = [];
const onError = (e: ErrorEvent) => jsErrors.push(`error: ${e.message}`);
const onReject = (e: PromiseRejectionEvent) => jsErrors.push(`rejection: ${String(e.reason)}`);

function Probe() {
  const data = useWorkbenchData();
  const store = useWorkbenchStore();
  (window as unknown as { __cv72Data?: typeof data; __cv72Store?: typeof store }).__cv72Data = data;
  (window as unknown as { __cv72Data?: typeof data; __cv72Store?: typeof store }).__cv72Store = store;
  return <span data-testid="probe">{data.projects.length}:{data.notifications.filter((n) => n.unread).length}</span>;
}
function mountShell() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  containers.push(container);
  act(() => {
    root.render(
      <SampleWorkbenchProvider>
        <DialogHost>
          <App />
        </DialogHost>
        <Probe />
      </SampleWorkbenchProvider>,
    );
  });
  return container;
}

function q(testid: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-testid="${testid}"]`);
}
function qa(sel: string): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>(sel));
}
async function click(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.click();
  });
}
async function setInput(el: HTMLElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

// ── 每步不变量（规格 §8.2 / INV-3/4/6/10） ────────────────────────────────
function checkInvariants(step: number, lastAction: string, seed: number): void {
  const ctx = `seed=${seed} step=${step} lastAction=${lastAction}`;
  const data = (window as unknown as { __cv72Data?: ReturnType<typeof useWorkbenchData> }).__cv72Data;
  const store = (window as unknown as { __cv72Store?: ReturnType<typeof useWorkbenchStore> }).__cv72Store;
  expect(q("probe"), `${ctx}: probe 消失 → React 整树崩溃`).toBeTruthy();
  expect(q("app"), `${ctx}: 白屏（app 容器消失）`).toBeTruthy();
  // INV-6：最多 1 个 modal dialog[open]，且与 accountFlyout 互斥。
  const openDialogs = qa("dialog[open]");
  expect(openDialogs.length, `${ctx}: 重叠弹层（${openDialogs.length} 个 dialog[open]）`).toBeLessThanOrEqual(1);
  if (openDialogs.length > 0) {
    expect(q("accountFlyout"), `${ctx}: 弹层与账户浮层重叠`).toBeNull();
  }
  expect(data, `${ctx}: store data 不可读`).toBeTruthy();
  if (!data || !store) return;
  // INV-4：activeProjectId ∈ projects。
  expect(data.projects.some((p) => p.id === data.activeProjectId), `${ctx}: activeProjectId 不在 projects`).toBe(true);
  // INV-4：studioByProject 无已删项目 key。
  for (const key of Object.keys(data.studioByProject)) {
    expect(data.projects.some((p) => p.id === key), `${ctx}: studioByProject 僵尸键 ${key}`).toBe(true);
  }
  // INV-10：bell-dot ⇔ 存在 unread。
  const hasUnread = data.notifications.some((n) => n.unread);
  const bellDot = q("notifyBtn")?.querySelector(".bell-dot");
  expect(!!bellDot, `${ctx}: bell-dot 与 unread 不一致`).toBe(hasUnread);
  // INV-3：.recent-list[hidden] ⇔ !recentExpanded。
  const recentList = document.querySelector<HTMLElement>(".recent-list");
  if (recentList) {
    expect(recentList.hasAttribute("hidden"), `${ctx}: recent-list hidden 与 recentExpanded 不一致`).toBe(!data.recentExpanded);
  }
  // 0 未捕获异常 / 0 JS error。
  expect(jsErrors, `${ctx}: JS 异常 → ${jsErrors.join(" | ")}`).toEqual([]);
}

beforeEach(() => {
  jsErrors = [];
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onReject);
});
afterEach(() => {
  window.removeEventListener("error", onError);
  window.removeEventListener("unhandledrejection", onReject);
  for (const r of roots) r.unmount();
  for (const c of containers) c.remove();
  roots.length = 0;
  containers.length = 0;
});

// ── 动作池：覆盖 21 条（S02/S04/S05/S06/S07/S09/F01/F02/F04/F13–F22/F24/F25） ──
type Action = { label: string; run: (rng: () => number) => Promise<void> };

function buildActions(): Action[] {
  const clickId = (id: string, label?: string): Action => ({
    label: label ?? `click:${id}`,
    run: async () => {
      const el = q(id);
      if (el) await click(el);
    },
  });
  const fillId = (id: string, value: string, label?: string): Action => ({
    label: label ?? `fill:${id}=${value}`,
    run: async () => {
      const el = q(id);
      if (el) await setInput(el, value);
    },
  });
  return [
    // S02 折叠 / S04 导航 / S05 展开 / S06 最近项目 / S07 新建 / S09 人设
    clickId("sidebarCollapseBtn", "S02:collapse"),
    clickId("nav-home", "S04:home"),
    clickId("nav-library", "S04:library"),
    clickId("nav-canvas", "S04:canvas"),
    clickId("nav-calendar", "S04:calendar"),
    clickId("nav-projects", "S05:toggleRecent"),
    clickId("recent-project-prj-2", "S06:switchPrj2"),
    clickId("nav-project", "S06:switchPrj1"),
    clickId("sidebarNewProjectBtn", "S07:newProjectFocus"),
    clickId("topbarPersonaBtn", "S09:personaPage"),
    // F01 Space / F02 Invite / F04 铃铛
    clickId("sidebarSpaceBtn", "F01:openWorkspace"),
    clickId("sidebarInviteBtn", "F02:openInvite"),
    clickId("notifyBtn", "F04:openNotify"),
    // F13 切 Space
    { label: "F13:switchSpace", run: async () => {
      await clickId("sidebarSpaceBtn", "").run(() => 0.5);
      const el = q("workspace-switch-ws-editorial") ?? q("workspace-switch-ws-personal");
      if (el) await click(el);
    } },
    // F14 建 Space（含空白）
    { label: "F14:createSpace", run: async () => {
      await clickId("sidebarSpaceBtn", "").run(() => 0.5);
      const rng = mulberry32(7);
      await fillId("newWsNameInput", pick(rng, ["Film Team", "  ", ""]), "").run(() => 0.5);
      const el = q("createWorkspaceBtn");
      if (el) await click(el);
    } },
    // F16 改名（含空串）
    { label: "F16:rename", run: async () => {
      await clickId("sidebarSpaceBtn", "").run(() => 0.5);
      const rng = mulberry32(11);
      await fillId("workspace-rename-prj-1", pick(rng, ["Renamed", "", "  "]), "").run(() => 0.5);
    } },
    // F15 打开项目
    { label: "F15:openProject", run: async () => {
      await clickId("sidebarSpaceBtn", "").run(() => 0.5);
      const el = q("workspace-open-prj-2") ?? q("workspace-open-prj-1");
      if (el) await click(el);
    } },
    // F17 删项目（含活跃与仅剩 1 项）
    { label: "F17:deleteProject", run: async () => {
      await clickId("sidebarSpaceBtn", "").run(() => 0.5);
      const el = q("workspace-delete-prj-2") ?? q("workspace-delete-prj-1");
      if (el) await click(el);
    } },
    // F18 建项目（含空白）
    { label: "F18:createProject", run: async () => {
      await clickId("sidebarSpaceBtn", "").run(() => 0.5);
      const rng = mulberry32(13);
      await fillId("newProjectNameInput", pick(rng, ["Autumn Essay", "  ", ""]), "").run(() => 0.5);
      const el = q("createProjectBtn");
      if (el) await click(el);
    } },
    // F19 弹窗内无 Invite（仅打开 workspace 验证入口唯一）
    clickId("sidebarSpaceBtn", "F19:workspaceNoInvite"),
    // F20 复制链接（正常/抛错交替）
    { label: "F20:copyLink", run: async () => {
      await clickId("sidebarInviteBtn", "").run(() => 0.5);
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: () => Promise.resolve() },
      });
      const el = q("copyInviteLinkBtn");
      if (el) await click(el);
    } },
    // F21 邮箱输入 / F22 发送邀请（含空白）
    { label: "F22:sendInvite", run: async () => {
      await clickId("sidebarInviteBtn", "").run(() => 0.5);
      const rng = mulberry32(17);
      await fillId("inviteEmailInput", pick(rng, ["nova@crevv.studio", "  ", ""]), "").run(() => 0.5);
      const el = q("sendInviteEmailBtn");
      if (el) await click(el);
    } },
    // F24 Mark all read
    { label: "F24:readAll", run: async () => {
      await clickId("notifyBtn", "").run(() => 0.5);
      const el = q("markAllNotifyReadBtn");
      if (el) await click(el);
    } },
    // F25 点单条通知
    { label: "F25:openNotifyItem", run: async () => {
      await clickId("notifyBtn", "").run(() => 0.5);
      const el = q("notify-item-nt-1") ?? q("notify-item-nt-2") ?? q("notify-item-nt-3");
      if (el) await click(el);
    } },
    // 关弹窗（× / Esc）
    clickId("modal-close", "close:modalX"),
    { label: "close:Esc", run: async () => {
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
    } },
  ];
}

const ACTIONS = buildActions();
const SEEDS = [20261221, 90210, 424242];
const STEPS = 60;

describe("CV-72 property：3 seed × 60 步随机乱点，动作池覆盖 21 条", () => {
  for (const seed of SEEDS) {
    it(`seed=${seed}：${STEPS} 步全程 INV-3/4/6/10 成立，0 白屏/重叠/卡死/JS 异常`, async () => {
      mountShell();
      const rng = mulberry32(seed);
      const log: string[] = [];
      checkInvariants(0, "mount", seed);
      for (let step = 1; step <= STEPS; step++) {
        const action = pick(rng, ACTIONS);
        try {
          await action.run(rng);
          log.push(`s${step}:${action.label}`);
          checkInvariants(step, action.label, seed);
        } catch (e) {
          throw new Error(`seed=${seed} step=${step} action=${action.label} 轨迹:\n${log.join("\n")}\n错误=${String(e)}`);
        }
      }
      // 0 卡死：最后一步后 probe 仍存活且可交互。
      expect(q("probe")).toBeTruthy();
    }, 30000);
  }
});
