/**
 * cv71-b-group-fix.test.tsx — CV-71 B 组修复可证伪测试（28 AC + 15 INV）
 *
 * 覆盖：
 * - H08: AC-71-H08-1..5 / INV-71-1..3
 * - H26: AC-71-H26-1..8 / INV-71-4..6（注记 N3：AC-71-H26-5 拆为两条独立 it）
 * - H27: AC-71-H27-1..5 / INV-71-7..9（注记 M-2：quota 载体为 AuthGate readAuthState/persistAuth，设正哨兵）
 * - S14: AC-71-S14-1..5 / INV-71-10..12
 * - Z03: AC-71-Z03-1..5 / INV-71-13..15（注记 N3：Z03-4 内联断言；注记 N4：INV-71-13 显式断言）
 *
 * 注记 M-3：桌面既有正文输入 testid 为 `qp-body-${msg.id}`（对应原型 `qp-edit-body`），不改拼写。
 * 注记 M-4：权威规格 v0.1（sha f0f030dc）批准时间按派单口径 22:09。
 */
import { act, useEffect, useState } from "react";
import { SampleWorkbenchProvider } from "./sample-fixture";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { currentInvoke, setInvoke } from "../src/bridge";
import { persistAuth, readAuthState } from "../src/components/AuthGate";
import { AccountFlyout } from "../src/components/AccountFlyout";
import { CalendarDialog } from "../src/components/dialogs/calendarDialog";
import { HomeView } from "../src/components/views/home";
import type { WorkbenchAction } from "../src/components/state/actions";
import { createSampleWorkbenchData as createInitialWorkbenchData } from "./sample-fixture";
import { SocialStatusProvider } from "../src/components/state/socialStatus";
import {
  normalizeForCompare,
  resetLocalSaveForTests,
  WORKBENCH_READ_COMMAND,
  WORKBENCH_WRITE_COMMAND,
  WRITE_FAILED_NOTICE,
} from "../src/components/state/localSave";
import { LOCAL_SAVE_DEBOUNCE_MS, WorkbenchLocalSave } from "../src/components/state/localSaveHooks";
import {
  useWorkbenchDispatch,
  useWorkbenchStore,
} from "../src/components/state/WorkbenchProvider";
import type { WorkbenchData, WorkbenchStore } from "../src/components/state/types";
import { cleanup, click, render } from "./render-utils";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const originalInvoke = currentInvoke();

interface DiskState {
  main: string | null;
  backup: string | null;
  writes: Array<{ payload: string; repair: boolean }>;
  failWrite: boolean;
}

function validEnvelope(data: WorkbenchData): string {
  return JSON.stringify({ schemaVersion: 1, savedAt: "2026-12-20T00:00:00.000Z", data });
}

function createDisk(initial: Partial<DiskState> = {}): DiskState {
  const disk: DiskState = { main: null, backup: null, writes: [], failWrite: false, ...initial };
  setInvoke(async (command, args) => {
    if (command === WORKBENCH_READ_COMMAND) {
      return { ok: true, result: { main: disk.main, backup: disk.backup } };
    }
    if (command === WORKBENCH_WRITE_COMMAND) {
      if (disk.failWrite) throw new Error("mock write failure");
      const params = (args as { params: { payload: string; repair: boolean } }).params;
      if (disk.main !== null && !params.repair) disk.backup = disk.main;
      disk.main = params.payload;
      disk.writes.push({ payload: params.payload, repair: params.repair });
      return { ok: true, result: { saved: true } };
    }
    return { ok: true, result: {} };
  });
  return disk;
}

function fireClick(el: HTMLElement): void {
  act(() => {
    el.click();
  });
}

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

function makeQuickPost(overrides: Partial<{
  title: string;
  body: string;
  hashtags: string[];
  mediaId: string;
  platforms: string[];
  published: boolean;
}> = {}) {
  return {
    title: "Morning Coffee Note",
    body: "Pour-over coffee ritual for slow mornings.",
    hashtags: ["#coffee"],
    mediaId: "lib-2",
    platforms: ["instagram"],
    published: false,
    ...overrides,
  };
}

function mountApp(opts: {
  patch?: (d: WorkbenchData) => void;
  withLocalSave?: boolean;
  withFlyout?: boolean;
  withCalendarDialog?: boolean;
} = {}) {
  let latestStore: WorkbenchStore | null = null;
  let dispatchFn: React.Dispatch<WorkbenchAction> | null = null;

  function Capture() {
    const store = useWorkbenchStore();
    const dispatch = useWorkbenchDispatch();
    latestStore = store;
    dispatchFn = dispatch;
    return null;
  }

  function Inner() {
    const dispatch = useWorkbenchDispatch();
    const store = useWorkbenchStore();
    const [ready, setReady] = useState(Boolean(opts.withLocalSave));
    useEffect(() => {
      if (opts.withLocalSave) return;
      const data = createInitialWorkbenchData();
      data.studio.selectedPlatforms = ["bluesky"];
      opts.patch?.(data);
      dispatch({ type: "persist/hydrate", data });
      setReady(true);
    }, [dispatch]);
    if (!ready) return null;
    return (
      <>
        <HomeView />
        {opts.withFlyout ? <AccountFlyout /> : null}
        {opts.withCalendarDialog && store.ui.openDialog === "calendarDialog" ? (
          <CalendarDialog
            onClose={() => dispatch({ type: "ui/closeDialog" })}
            payload={store.ui.dialogPayload ?? undefined}
          />
        ) : null}
      </>
    );
  }

  const utils = render(
    <SampleWorkbenchProvider>
      <SocialStatusProvider>
        <Capture />
        {opts.withLocalSave ? <WorkbenchLocalSave /> : null}
        <Inner />
      </SocialStatusProvider>
    </SampleWorkbenchProvider>,
  );

  return {
    ...utils,
    store: () => latestStore!,
    data: () => latestStore!.data,
    dispatch: (a: WorkbenchAction) => {
      act(() => {
        dispatchFn!(a);
      });
    },
  };
}

async function flushMicrotasks(turns = 5): Promise<void> {
  await act(async () => {
    for (let i = 0; i < turns; i += 1) {
      await Promise.resolve();
    }
  });
}

describe("CV-71 H08 Confirm & Publish two-step confirm", () => {
  beforeEach(() => {
  try { localStorage.setItem("crevv_empty_workspace_migrated_v1", "1"); } catch {}
    localStorage.clear();
  localStorage.setItem("crevv_empty_workspace_migrated_v1", "1");
    setInvoke(async (command) => {
      if (command === "bridge_social_status") {
        return {
          ok: true,
          result: {
            platforms: [{ platform: "bluesky", status: "connected", handle: "alice.bsky.social", did: "did:plc:alice", checked_at: "2026-12-26T00:00:00Z" }],
          },
        };
      }
      return { ok: true, result: { saved: true } };
    });
    resetLocalSaveForTests();
  });
  afterEach(() => {
    act(() => {
      cleanup();
    });
    vi.useRealTimers();
    setInvoke(originalInvoke);
  });

  it("AC-71-H08-1 / INV-71-1 首点 homePublishBtn 只 arm + 显示摘要，零计划新增", async () => {
    const ui = mountApp();
    await flushMicrotasks();
    const beforePlans = ui.data().plans.length;
    const btn = ui.getByTestId("homePublishBtn");
    await click(btn);
    expect(ui.data().plans.length).toBe(beforePlans);
    expect(btn.getAttribute("data-armed")).toBe("true");
    expect(btn.getAttribute("aria-pressed")).toBe("true");
    expect(btn.textContent).toContain("Confirm below ↓");
    expect(document.querySelector('[data-testid="homePlanSummary"]')).toBeTruthy();
  });

  it("AC-71-H08-2 / INV-71-3 点击 homePlanConfirmBtn 保存为 draft distribution plan 并解除 armed", async () => {
    const ui = mountApp();
    await flushMicrotasks();
    const beforePlans = ui.data().plans.length;
    await click(ui.getByTestId("homePublishBtn"));
    await click(ui.getByTestId("homePlanConfirmBtn"));
    expect(ui.data().plans.length).toBe(beforePlans + 1);
    const created = ui.data().plans[ui.data().plans.length - 1];
    expect(created.kind).toBe("distribution");
    expect(created.status).toBe("draft");
    expect(ui.store().dirty).toBe(true);
    expect(ui.getByTestId("homePublishBtn").getAttribute("data-armed")).toBe("false");
    expect(ui.getByTestId("homePublishBtn").textContent).toContain("Confirm & Publish");
    expect(document.querySelector('[data-testid="homePlanSummary"]')).toBeNull();
    expect(ui.store().ui.toast?.text).toContain("not yet published");
  });

  it("AC-71-H08-3 / INV-71-3 点击 Cancel 或 Keep as drafts 均关闭摘要且零新增", async () => {
    const ui = mountApp();
    await flushMicrotasks();
    const beforePlans = ui.data().plans.length;

    await click(ui.getByTestId("homePublishBtn"));
    await click(ui.getByTestId("homePlanCancelBtn"));
    expect(document.querySelector('[data-testid="homePlanSummary"]')).toBeNull();
    expect(ui.getByTestId("homePublishBtn").getAttribute("data-armed")).toBe("false");
    expect(ui.data().plans.length).toBe(beforePlans);
    expect(ui.store().ui.toast).toBeNull();

    await click(ui.getByTestId("homePublishBtn"));
    await click(ui.getByTestId("homePlanDraftBtn"));
    expect(document.querySelector('[data-testid="homePlanSummary"]')).toBeNull();
    expect(ui.getByTestId("homePublishBtn").getAttribute("data-armed")).toBe("false");
    expect(ui.data().plans.length).toBe(beforePlans);
    expect(ui.store().ui.toast).toBeNull();
  });

  it("AC-71-H08-4 / INV-71-2 无定时器自动解除，外部 pointerdown 才解除 armed", async () => {
    vi.useFakeTimers();
    const ui = mountApp();
    await flushMicrotasks();
    const btn = ui.getByTestId("homePublishBtn");
    fireClick(btn);
    expect(btn.getAttribute("data-armed")).toBe("true");

    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(btn.getAttribute("data-armed")).toBe("true");

    await act(async () => {
      document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    expect(btn.getAttribute("data-armed")).toBe("false");
    expect(btn.textContent).toContain("Confirm & Publish");
  });

  it("AC-71-H08-5 零已连接目标时 homePublishBtn 保持 disabled", async () => {
    const ui = mountApp({
      patch: (d) => {
        d.studio.selectedPlatforms = [];
      },
    });
    await flushMicrotasks();
    const beforePlans = ui.data().plans.length;
    const btn = ui.getByTestId("homePublishBtn") as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    await click(btn);
    expect(btn.getAttribute("data-armed")).toBe("false");
    expect(ui.data().plans.length).toBe(beforePlans);
  });
});

describe("CV-71 H26 Quick Post edit controls", () => {
  beforeEach(() => {
    localStorage.clear();
  localStorage.setItem("crevv_empty_workspace_migrated_v1", "1");
    setInvoke(async (command) => {
      if (command === "bridge_social_status") {
        return {
          ok: true,
          result: {
            platforms: [{ platform: "bluesky", status: "connected", handle: "alice.bsky.social", did: "did:plc:alice", checked_at: "2026-12-26T00:00:00Z" }],
          },
        };
      }
      return { ok: true, result: { saved: true } };
    });
    resetLocalSaveForTests();
  });
  afterEach(() => {
    act(() => {
      cleanup();
    });
    vi.restoreAllMocks();
  });

  function seedTwoQuickPosts(d: WorkbenchData) {
    const th = d.chatThreads[0];
    th.messages = [
      { id: "m-qp-a", role: "ai", text: "Draft A", quickPost: makeQuickPost({ title: "Post A", platforms: ["instagram"] }) } as WorkbenchData["chatThreads"][number]["messages"][number],
      { id: "m-qp-b", role: "ai", text: "Draft B", quickPost: makeQuickPost({ title: "Post B", body: "Keep B untouched", platforms: ["instagram", "x"] }) } as WorkbenchData["chatThreads"][number]["messages"][number],
    ];
    d.activeThreadId = th.id;
  }

  it("AC-71-H26-1 卡片渲染全部编辑控件（桌面保留 qp-body-<id>）、全量已连接平台按钮、X 计数与合规徽标", async () => {
    const ui = mountApp({ patch: seedTwoQuickPosts });
    await flushMicrotasks();
    expect(document.querySelector('[data-testid="qp-body-m-qp-b"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="qp-add-tag-m-qp-b"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="qp-suggest-tags-m-qp-b"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="qp-swap-pic-m-qp-b"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="qp-x-counter-m-qp-b"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="qp-compliance-m-qp-b"]')).toBeTruthy();

    const per = ui.data().personas.find((p) => p.id === ui.data().activePersonaId)!;
    const connected = Object.keys(per.accounts ?? {}).filter((id) => per.accounts?.[id]?.connected).slice(0, 5);
    const platBtns = document.querySelectorAll('[data-testid^="qp-toggle-plat-m-qp-a-"]');
    expect(platBtns.length).toBeGreaterThanOrEqual(connected.length);
  });

  it("AC-71-H26-2 / INV-71-4 平台按钮双向开关且不串消息", async () => {
    const ui = mountApp({ patch: seedTwoQuickPosts });
    await flushMicrotasks();
    const xToggle = ui.getByTestId("qp-toggle-plat-m-qp-a-bluesky");
    await click(xToggle);
    const getQp = (id: string) =>
      (ui.data().chatThreads[0].messages.find((m) => m.id === id) as { quickPost: ReturnType<typeof makeQuickPost> }).quickPost;

    expect(getQp("m-qp-a").platforms).toContain("bluesky");
    expect(getQp("m-qp-b").body).toBe("Keep B untouched");

    await click(ui.getByTestId("qp-toggle-plat-m-qp-a-bluesky"));
    expect(getQp("m-qp-a").platforms).not.toContain("bluesky");
    expect(getQp("m-qp-b").platforms).toContain("x");
  });

  it("AC-71-H26-3 / INV-71-4 正文编辑实时更新 store 与 X 计数", async () => {
    const ui = mountApp({
      patch: (d) => {
        seedTwoQuickPosts(d);
        (d.chatThreads[0].messages[1] as { quickPost: ReturnType<typeof makeQuickPost> }).quickPost.body = "abc";
      },
    });
    await flushMicrotasks();
    const textarea = ui.getByTestId("qp-body-m-qp-b") as HTMLTextAreaElement;
    await act(async () => {
      setInputValue(textarea, "abcd");
    });
    const getQp = (id: string) =>
      (ui.data().chatThreads[0].messages.find((m) => m.id === id) as { quickPost: ReturnType<typeof makeQuickPost> }).quickPost;
    expect(getQp("m-qp-b").body).toBe("abcd");
    expect(getQp("m-qp-a").body).toBe("Pour-over coffee ritual for slow mornings.");
    expect(ui.getByTestId("qp-x-counter-m-qp-b").textContent).toBe(`X ${"abcd\n#coffee".length}/280`);
  });

  it("AC-71-H26-4 / INV-71-5 标签规范化去重且拒绝空串", async () => {
    const ui = mountApp({ patch: seedTwoQuickPosts });
    await flushMicrotasks();
    const input = ui.getByTestId("qp-tag-input-m-qp-a") as HTMLInputElement;
    const addBtn = ui.getByTestId("qp-add-tag-m-qp-a");
    const getTags = () =>
      (ui.data().chatThreads[0].messages[0] as { quickPost: ReturnType<typeof makeQuickPost> }).quickPost.hashtags;

    await act(async () => setInputValue(input, "##  coffee  "));
    await click(addBtn);
    expect(getTags()).toEqual(["#coffee"]);

    await act(async () => setInputValue(input, "   "));
    await click(addBtn);
    expect(getTags()).toEqual(["#coffee"]);

    await act(async () => setInputValue(input, "  morning  pour "));
    await click(addBtn);
    expect(getTags()).toEqual(["#coffee", "#morningpour"]);
  });

  it("AC-71-H26-5a (N3拆分) qp-rm-tag 精确移除单个标签", async () => {
    const ui = mountApp({
      patch: (d) => {
        seedTwoQuickPosts(d);
        (d.chatThreads[0].messages[0] as { quickPost: ReturnType<typeof makeQuickPost> }).quickPost.hashtags = ["#coffee", "#studio"];
      },
    });
    await flushMicrotasks();
    await click(ui.getByTestId("qp-rm-tag-m-qp-a-#coffee"));
    const tags = (ui.data().chatThreads[0].messages[0] as { quickPost: ReturnType<typeof makeQuickPost> }).quickPost.hashtags;
    expect(tags).toEqual(["#studio"]);
  });

  it("AC-71-H26-5b / INV-71-6 (N3拆分) Suggest 覆盖为确定性本地标签（≤5 含兜底，零网络）", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const ui = mountApp({ patch: seedTwoQuickPosts });
    await flushMicrotasks();
    const btn = ui.getByTestId("qp-suggest-tags-m-qp-a");
    await click(btn);
    const first = [...(ui.data().chatThreads[0].messages[0] as { quickPost: ReturnType<typeof makeQuickPost> }).quickPost.hashtags];
    expect(first.length).toBeGreaterThanOrEqual(1);
    expect(first.length).toBeLessThanOrEqual(5);
    expect(first).toContain("#CreatorWorkflow");

    await click(btn);
    const second = [...(ui.data().chatThreads[0].messages[0] as { quickPost: ReturnType<typeof makeQuickPost> }).quickPost.hashtags];
    expect(second).toEqual(first);
    expect(fetchSpy).toHaveBeenCalledTimes(0);
  });

  it("AC-71-H26-6 swap-pic 在 library picture 间循环回绕，clear-pic 置空并显示 Attach photo", async () => {
    const ui = mountApp({
      patch: (d) => {
        seedTwoQuickPosts(d);
        const pics = d.library.filter((a) => a.type === "picture");
        (d.chatThreads[0].messages[0] as { quickPost: ReturnType<typeof makeQuickPost> }).quickPost.mediaId = pics[0].id;
      },
    });
    await flushMicrotasks();
    const pics = ui.data().library.filter((a) => a.type === "picture");
    expect(pics.length).toBeGreaterThanOrEqual(2);
    const getMedia = () =>
      (ui.data().chatThreads[0].messages[0] as { quickPost: ReturnType<typeof makeQuickPost> }).quickPost.mediaId;

    for (let i = 1; i <= pics.length; i += 1) {
      await click(ui.getByTestId("qp-swap-pic-m-qp-a"));
      expect(getMedia()).toBe(pics[i % pics.length].id);
    }

    await click(ui.getByTestId("qp-clear-pic-m-qp-a"));
    expect(getMedia()).toBe("");
    expect(ui.getByTestId("qp-swap-pic-m-qp-a").textContent).toContain("Attach photo");
  });

  it("AC-71-H26-7 / INV-71-6 X 计数 >280 显示 (thread)，≤280 去除，去 x 隐藏徽标", async () => {
    const longBody = "a".repeat(300);
    const ui = mountApp({
      patch: (d) => {
        seedTwoQuickPosts(d);
        (d.chatThreads[0].messages[1] as { quickPost: ReturnType<typeof makeQuickPost> }).quickPost = makeQuickPost({
          body: longBody,
          hashtags: [],
          platforms: ["x"],
        });
      },
    });
    await flushMicrotasks();
    expect(ui.getByTestId("qp-x-counter-m-qp-b").textContent).toBe("X 300/280 (thread)");

    await act(async () => {
      setInputValue(ui.getByTestId("qp-body-m-qp-b") as HTMLTextAreaElement, "a".repeat(280));
    });
    expect(ui.getByTestId("qp-x-counter-m-qp-b").textContent).toBe("X 280/280");

    await click(ui.getByTestId("qp-toggle-plat-m-qp-b-x"));
    expect(document.querySelector('[data-testid="qp-x-counter-m-qp-b"]')).toBeNull();
  });

  it("AC-71-H26-8 / INV-71-6 compliance 徽标按 cn-xhs 词表动态计数", async () => {
    const ui = mountApp({
      patch: (d) => {
        seedTwoQuickPosts(d);
        const per = d.personas.find((p) => p.id === d.activePersonaId) as { complianceDefault?: string };
        per.complianceDefault = "cn-xhs";
        (d.chatThreads[0].messages[0] as { quickPost: ReturnType<typeof makeQuickPost> }).quickPost.title = "绝对好用的咖啡";
        (d.chatThreads[0].messages[0] as { quickPost: ReturnType<typeof makeQuickPost> }).quickPost.body = "日常分享";
      },
    });
    await flushMicrotasks();
    expect(ui.getByTestId("qp-compliance-m-qp-a").textContent).toBe("1 claim flag");

    await act(async () => {
      setInputValue(ui.getByTestId("qp-title-m-qp-a") as HTMLInputElement, "好用的咖啡");
    });
    expect(ui.getByTestId("qp-compliance-m-qp-a").textContent).toBe("No claim flags");
  });
});

describe("CV-71 H27 Quick Post Publish & Schedule", () => {
  beforeEach(() => {
    localStorage.clear();
  localStorage.setItem("crevv_empty_workspace_migrated_v1", "1");
    setInvoke(async (command) => {
      if (command === "bridge_social_status") {
        return {
          ok: true,
          result: {
            platforms: [{ platform: "bluesky", status: "connected", handle: "alice.bsky.social", did: "did:plc:alice", checked_at: "2026-12-26T00:00:00Z" }],
          },
        };
      }
      return { ok: true, result: { saved: true } };
    });
    resetLocalSaveForTests();
  });
  afterEach(() => {
    act(() => {
      cleanup();
    });
    vi.useRealTimers();
  });

  function seedQp(d: WorkbenchData, published = false) {
    const th = d.chatThreads[0];
    th.messages = [
      {
        id: "m-qp-1",
        role: "ai",
        text: "Draft",
        quickPost: makeQuickPost({
          title: "QP Launch Title",
          body: "QP Launch Body",
          hashtags: ["#launch", "#crevv"],
          platforms: ["bluesky"],
          published,
        }),
      } as WorkbenchData["chatThreads"][number]["messages"][number],
    ];
    d.activeThreadId = th.id;
  }

  it("AC-71-H27-1 / INV-71-7 首次点击 qp-publish 仅 arm，零发布/Analytics/日历写入", async () => {
    const ui = mountApp({ patch: (d) => seedQp(d, false) });
    await flushMicrotasks();
    const beforeEvents = ui.data().calendar.events.length;
    const beforeAnalytics = ui.data().closedLoop.analytics.length;
    const btn = ui.getByTestId("qp-publish-m-qp-1");
    await click(btn);
    const qp = (ui.data().chatThreads[0].messages[0] as { quickPost: ReturnType<typeof makeQuickPost> }).quickPost;
    expect(qp.published).toBe(false);
    expect(ui.data().calendar.events.length).toBe(beforeEvents);
    expect(ui.data().closedLoop.analytics.length).toBe(beforeAnalytics);
    expect(btn.getAttribute("data-armed")).toBe("true");
    expect(btn.textContent).toBe("Confirm & publish?");
  });

  it("AC-71-H27-2 / INV-71-8 Unbound Quick Post never fabricates published, Analytics, or quota", async () => {
    persistAuth({
      signedIn: true,
      user: { name: "Maya Lin", email: "maya@crevv.studio", plan: "Local", initial: "M", quotaUsed: 16, quotaLimit: 20 },
    });
    const ui = mountApp({
      patch: (d) => {
        seedQp(d, false);
        d.closedLoop.analytics = Array.from({ length: 8 }, (_, idx) => ({
          id: `an-seed-${idx}`,
          title: `Seed ${idx}`,
          reads: "100",
          saves: "10",
          insight: "seed",
          applied: false,
        }));
      },
    });
    await flushMicrotasks();
    const beforeEvents = ui.data().calendar.events.length;
    const btn = ui.getByTestId("qp-publish-m-qp-1");

    await click(btn);
    await click(btn);

    const qp = (ui.data().chatThreads[0].messages[0] as { quickPost: ReturnType<typeof makeQuickPost> }).quickPost;
    expect(qp.published).toBe(false);
    expect(ui.data().calendar.events.length).toBe(beforeEvents);
    expect(ui.data().closedLoop.analytics.length).toBe(8);
    expect(ui.data().closedLoop.analytics[0].id).toBe("an-seed-0");
    expect(readAuthState().user.quotaUsed).toBe(16);
    expect(ui.store().ui.toast?.text).toContain("Not yet published");
    expect(btn.getAttribute("data-armed")).toBe("false");
  });

  it("AC-71-H27-3 / INV-71-2 外部点击解除 armed 且零副作用", async () => {
    const ui = mountApp({ patch: (d) => seedQp(d, false) });
    await flushMicrotasks();
    const beforeEvents = ui.data().calendar.events.length;
    const beforeAnalytics = ui.data().closedLoop.analytics.length;
    const btn = ui.getByTestId("qp-publish-m-qp-1");
    await click(btn);
    expect(btn.getAttribute("data-armed")).toBe("true");
    await act(async () => {
      document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    expect(btn.getAttribute("data-armed")).toBe("false");
    expect(ui.data().calendar.events.length).toBe(beforeEvents);
    expect(ui.data().closedLoop.analytics.length).toBe(beforeAnalytics);
  });

  it("AC-71-H27-4 / INV-71-9 Schedule 用 quickPost 四字段预填 calendarDialog 且不发布", async () => {
    const ui = mountApp({
      withCalendarDialog: true,
      patch: (d) => {
        seedQp(d, false);
        d.studio.title = "DIFFERENT STUDIO TITLE";
        d.studio.body = "DIFFERENT STUDIO BODY";
        d.studio.hashtags = ["#studio"];
        d.studio.selectedPlatforms = ["instagram"];
      },
    });
    await flushMicrotasks();
    const beforeEvents = ui.data().calendar.events.length;
    await click(ui.getByTestId("qp-schedule-m-qp-1"));

    expect(ui.store().ui.openDialog).toBe("calendarDialog");
    expect((ui.getByTestId("calendar-title") as HTMLInputElement).value).toBe("QP Launch Title");
    expect((ui.getByTestId("calendar-body") as HTMLTextAreaElement).value).toBe("QP Launch Body");
    expect((ui.getByTestId("calendar-tags") as HTMLInputElement).value).toBe("#launch #crevv");
    expect(ui.getByTestId("calendar-channel-bluesky").getAttribute("data-active")).toBe("1");
    const qp = (ui.data().chatThreads[0].messages[0] as { quickPost: ReturnType<typeof makeQuickPost> }).quickPost;
    expect(qp.published).toBe(false);
    expect(ui.data().calendar.events.length).toBe(beforeEvents);
  });

  it("AC-71-H27-5 Publish again never writes fake Analytics when unbound", async () => {
    const ui = mountApp({
      patch: (d) => {
        seedQp(d, true);
        d.closedLoop.analytics = Array.from({ length: 8 }, (_, idx) => ({
          id: `an-seed-${idx}`,
          title: `Seed ${idx}`,
          reads: "100",
          saves: "10",
          insight: "seed",
          applied: false,
        }));
      },
    });
    await flushMicrotasks();
    const btn = ui.getByTestId("qp-publish-m-qp-1");
    expect(btn.textContent).toBe("Publish again");
    await click(btn);
    expect(btn.getAttribute("data-armed")).toBe("true");
    expect(ui.data().closedLoop.analytics[0].id).toBe("an-seed-0");

    await click(btn);
    expect(ui.data().closedLoop.analytics.length).toBe(8);
    expect(ui.data().closedLoop.analytics[0].id).toBe("an-seed-0");
  });
});

describe("CV-71 S14 & Z03 Save Draft and autoSave state machine", () => {
  beforeEach(() => {
    localStorage.clear();
  localStorage.setItem("crevv_empty_workspace_migrated_v1", "1");
    setInvoke(async (command) => {
      if (command === "bridge_social_status") {
        return {
          ok: true,
          result: {
            platforms: [{ platform: "bluesky", status: "connected", handle: "alice.bsky.social", did: "did:plc:alice", checked_at: "2026-12-26T00:00:00Z" }],
          },
        };
      }
      return { ok: true, result: { saved: true } };
    });
    resetLocalSaveForTests();
  });
  afterEach(() => {
    act(() => {
      cleanup();
    });
    vi.useRealTimers();
    vi.restoreAllMocks();
    setInvoke(originalInvoke);
  });

  it("AC-71-S14-1 仅在 autoSave 关闭且 dirty=true 时显示 Save Draft", async () => {
    const d = createInitialWorkbenchData();
    d.settings.general.autoSave = false;
    createDisk({ main: validEnvelope(d) });
    const ui = mountApp({ withLocalSave: true });
    await flushMicrotasks(10);
    expect(document.querySelector('[data-testid="topbarManualSaveBtn"]')).toBeNull();

    ui.dispatch({ type: "studio/setTitle", title: "Unsaved Change" });
    expect(ui.store().dirty).toBe(true);
    const btn = ui.getByTestId("topbarManualSaveBtn");
    expect(btn.textContent).toBe("Save Draft");
  });

  it("AC-71-S14-2 / INV-71-10 点击 Save Draft 仅走 bridge 写恰 1 次，localStorage.setItem 0 次", async () => {
    const d = createInitialWorkbenchData();
    d.settings.general.autoSave = false;
    const disk = createDisk({ main: validEnvelope(d) });
    const lsSpy = vi.spyOn(Storage.prototype, "setItem");
    const ui = mountApp({ withLocalSave: true });
    await flushMicrotasks(10);

    ui.dispatch({ type: "studio/setTitle", title: "Manual Save Title" });
    await click(ui.getByTestId("topbarManualSaveBtn"));
    await flushMicrotasks(10);

    expect(disk.writes.length).toBe(1);
    expect(lsSpy).toHaveBeenCalledTimes(0);
    const parsed = JSON.parse(disk.writes[0].payload) as { data: WorkbenchData };
    expect(parsed.data.studio.title).toBe("Manual Save Title");
  });

  it("AC-71-S14-3 写盘成功后 dirty=false、按钮消失、toast 逐字匹配、包络归一化深等", async () => {
    const d = createInitialWorkbenchData();
    d.settings.general.autoSave = false;
    const disk = createDisk({ main: validEnvelope(d) });
    const ui = mountApp({ withLocalSave: true });
    await flushMicrotasks(10);

    ui.dispatch({ type: "studio/setTitle", title: "Saved Draft Verified" });
    const beforeSave = ui.data();
    await click(ui.getByTestId("topbarManualSaveBtn"));
    await flushMicrotasks(10);

    expect(ui.store().dirty).toBe(false);
    expect(document.querySelector('[data-testid="topbarManualSaveBtn"]')).toBeNull();
    expect(ui.store().ui.toast?.text).toBe("Saved workspace draft");
    const written = (JSON.parse(disk.main!) as { data: WorkbenchData }).data;
    expect(normalizeForCompare(written)).toEqual(normalizeForCompare(beforeSave));
  });

  it("AC-71-S14-4 / INV-71-11 / INV-71-12 写失败时保留按钮、dirty=true、toast=message 且不回滚 store", async () => {
    const d = createInitialWorkbenchData();
    d.settings.general.autoSave = false;
    const disk = createDisk({ main: validEnvelope(d) });
    const ui = mountApp({ withLocalSave: true });
    await flushMicrotasks(10);

    ui.dispatch({ type: "studio/setTitle", title: "Must Not Rollback" });
    const beforeFail = structuredClone(ui.data());
    disk.failWrite = true;
    await click(ui.getByTestId("topbarManualSaveBtn"));
    await flushMicrotasks(10);

    expect(ui.store().dirty).toBe(true);
    expect(document.querySelector('[data-testid="topbarManualSaveBtn"]')).toBeTruthy();
    expect(ui.store().ui.toast?.text).toBe(WRITE_FAILED_NOTICE);
    expect(ui.data()).toEqual(beforeFail);
  });

  it("AC-71-S14-5 成功后重挂载水合保留改动且无 Save Draft 按钮", async () => {
    const d = createInitialWorkbenchData();
    d.settings.general.autoSave = false;
    const disk = createDisk({ main: validEnvelope(d) });
    const ui1 = mountApp({ withLocalSave: true });
    await flushMicrotasks(10);
    ui1.dispatch({ type: "studio/setTitle", title: "Persisted Across Mount" });
    await click(ui1.getByTestId("topbarManualSaveBtn"));
    await flushMicrotasks(10);
    cleanup();

    createDisk({ main: disk.main });
    const ui2 = mountApp({ withLocalSave: true });
    await flushMicrotasks(10);
    expect(ui2.data().studio.title).toBe("Persisted Across Mount");
    expect(ui2.store().dirty).toBe(false);
    expect(document.querySelector('[data-testid="topbarManualSaveBtn"]')).toBeNull();
  });

  it("AC-71-Z03-1 / INV-71-14 autoSave 从 On 切 Off 立即强制写盘且无未保存态", async () => {
    const d = createInitialWorkbenchData();
    d.settings.general.autoSave = true;
    const disk = createDisk({ main: validEnvelope(d) });
    const ui = mountApp({ withLocalSave: true, withFlyout: true });
    await flushMicrotasks(10);

    ui.dispatch({ type: "ui/setAccountFlyout", open: true });
    await click(ui.getByTestId("flyoutToggleAutoSave"));
    await flushMicrotasks(10);

    expect(ui.getByTestId("flyoutToggleAutoSave").textContent).toBe("Off");
    expect(disk.writes.length).toBe(1);
    expect(ui.store().dirty).toBe(false);
    expect(document.querySelector('[data-testid="topbarManualSaveBtn"]')).toBeNull();
  });

  it("AC-71-Z03-2 autoSave 关闭后改动进入 dirty 并显示 Save Draft，不自动写盘", async () => {
    vi.useFakeTimers();
    const d = createInitialWorkbenchData();
    d.settings.general.autoSave = false;
    const disk = createDisk({ main: validEnvelope(d) });
    const ui = mountApp({ withLocalSave: true });
    await flushMicrotasks(10);

    ui.dispatch({ type: "studio/setTitle", title: "Edited While Off" });
    await act(async () => {
      vi.advanceTimersByTime(LOCAL_SAVE_DEBOUNCE_MS + 50);
    });
    expect(disk.writes.length).toBe(0);
    expect(ui.store().dirty).toBe(true);
    expect(document.querySelector('[data-testid="topbarManualSaveBtn"]')).toBeTruthy();
  });

  it("AC-71-Z03-3 / INV-71-15 autoSave 开启时 250ms 后写盘并清 dirty，期间不闪现 Save Draft", async () => {
    vi.useFakeTimers();
    const d = createInitialWorkbenchData();
    d.settings.general.autoSave = true;
    const disk = createDisk({ main: validEnvelope(d) });
    const ui = mountApp({ withLocalSave: true });
    await flushMicrotasks(10);

    ui.dispatch({ type: "studio/setTitle", title: "Auto Save Title" });
    expect(ui.data().studio.title).toBe("Auto Save Title");
    expect(document.querySelector('[data-testid="topbarManualSaveBtn"]')).toBeNull();
    expect(disk.writes.length).toBe(0);

    await act(async () => {
      vi.advanceTimersByTime(LOCAL_SAVE_DEBOUNCE_MS);
    });
    await flushMicrotasks(10);
    expect(disk.writes.length).toBe(1);
    expect(ui.store().dirty).toBe(false);
    expect(document.querySelector('[data-testid="topbarManualSaveBtn"]')).toBeNull();
  });

  it("AC-71-Z03-4 / INV-71-13 (N3内联/N4显式) autoSave 关且 dirty 时 Save Draft 仍走 bridge 写盘并清 dirty", async () => {
    const d = createInitialWorkbenchData();
    d.settings.general.autoSave = false;
    const disk = createDisk({ main: validEnvelope(d) });
    const lsSpy = vi.spyOn(Storage.prototype, "setItem");
    const ui = mountApp({ withLocalSave: true });
    await flushMicrotasks(10);

    ui.dispatch({ type: "studio/setTitle", title: "Z03 Manual Save" });
    await click(ui.getByTestId("topbarManualSaveBtn"));
    await flushMicrotasks(10);

    expect(disk.writes.length).toBe(1);
    expect(lsSpy).toHaveBeenCalledTimes(0);
    expect(ui.store().dirty).toBe(false);
    expect(document.querySelector('[data-testid="topbarManualSaveBtn"]')).toBeNull();
    expect(ui.store().ui.toast?.text).toBe("Saved workspace draft");
  });

  it("AC-71-Z03-5 autoSave 关 → 开 → 改动恢复 250ms 自动写盘并持久化开关", async () => {
    vi.useFakeTimers();
    const d = createInitialWorkbenchData();
    d.settings.general.autoSave = false;
    const disk = createDisk({ main: validEnvelope(d) });
    const ui = mountApp({ withLocalSave: true, withFlyout: true });
    await flushMicrotasks(10);

    ui.dispatch({ type: "ui/setAccountFlyout", open: true });
    fireClick(ui.getByTestId("flyoutToggleAutoSave"));
    expect(ui.data().settings.general.autoSave).toBe(true);
    ui.dispatch({ type: "studio/setTitle", title: "After Re-enable" });

    await act(async () => {
      vi.advanceTimersByTime(LOCAL_SAVE_DEBOUNCE_MS);
    });
    await flushMicrotasks(10);
    expect(disk.writes.length).toBe(1);
    const saved = (JSON.parse(disk.main!) as { data: WorkbenchData }).data;
    expect(saved.settings.general.autoSave).toBe(true);
    expect(saved.studio.title).toBe("After Re-enable");
  });
});
