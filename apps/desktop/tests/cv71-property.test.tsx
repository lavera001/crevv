/**
 * cv71-property.test.tsx — CV-71 固定种子随机点击 / property 测试（选项 B：零依赖）
 *
 * 按计划 v0.2 §6.3：
 * - 固定种子 xorshift32 PRNG（可通过 CV71_SEED 环境变量复现，禁止随机 seed）。
 * - 失败时输出 seed 与完整步序，便于删步最小化反例。
 * - 覆盖三类状态机：H26 Quick Post 编辑控件、H08/H27 两段确认、S14/Z03 Save Draft 状态机。
 */
import { act, useEffect, useState } from "react";
import { SampleWorkbenchProvider } from "./sample-fixture";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { currentInvoke, setInvoke } from "../src/bridge";
import { AccountFlyout } from "../src/components/AccountFlyout";
import { HomeView } from "../src/components/views/home";
import type { WorkbenchAction } from "../src/components/state/actions";
import { createSampleWorkbenchData as createInitialWorkbenchData } from "./sample-fixture";
import {
  resetLocalSaveForTests,
  WORKBENCH_READ_COMMAND,
  WORKBENCH_WRITE_COMMAND,
} from "../src/components/state/localSave";
import { WorkbenchLocalSave } from "../src/components/state/localSaveHooks";
import {
  useWorkbenchDispatch,
  useWorkbenchStore,
} from "../src/components/state/WorkbenchProvider";
import { SocialStatusProvider } from "../src/components/state/socialStatus";
import type { WorkbenchData, WorkbenchStore } from "../src/components/state/types";
import { cleanup, click, render } from "./render-utils";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const originalInvoke = currentInvoke();
const DEFAULT_SEED = 0xc71b2026;
const envSeed = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.CV71_SEED;
const SEED = envSeed ? Number(envSeed) >>> 0 : DEFAULT_SEED;

function makeRng(seed: number) {
  let state = seed >>> 0 || 0x1;
  return {
    nextInt(max: number): number {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      return (state >>> 0) % max;
    },
  };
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

function mount(opts: { patch?: (d: WorkbenchData) => void; withLocalSave?: boolean; withFlyout?: boolean } = {}) {
  let latest: WorkbenchStore | null = null;
  let dispatchFn: React.Dispatch<WorkbenchAction> | null = null;
  function Capture() {
    latest = useWorkbenchStore();
    dispatchFn = useWorkbenchDispatch();
    return null;
  }
  function Inner() {
    const dispatch = useWorkbenchDispatch();
    const [ready, setReady] = useState(Boolean(opts.withLocalSave));
    useEffect(() => {
      if (opts.withLocalSave) return;
      const d = createInitialWorkbenchData();
      d.studio.selectedPlatforms = ["bluesky"];
      opts.patch?.(d);
      dispatch({ type: "persist/hydrate", data: d });
      setReady(true);
    }, [dispatch]);
    if (!ready) return null;
    return (
      <>
        <HomeView />
        {opts.withFlyout ? <AccountFlyout /> : null}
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
    store: () => latest!,
    data: () => latest!.data,
    dispatch: (a: WorkbenchAction) => act(() => dispatchFn!(a)),
  };
}

async function flushMicrotasks(n = 6): Promise<void> {
  await act(async () => {
    for (let i = 0; i < n; i += 1) await Promise.resolve();
  });
}

describe(`CV-71 Property tests (seed=0x${SEED.toString(16)})`, () => {
  beforeEach(() => {
  try { localStorage.setItem("crevv_empty_workspace_migrated_v2", "1"); } catch {}
    localStorage.clear();
  localStorage.setItem("crevv_empty_workspace_migrated_v2", "1");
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

  it("PROP-71-H26 随机编辑/标签/平台/换图序列保持消息隔离、标签幂等、零网络", async () => {
    const rng = makeRng(SEED);
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const steps: string[] = [];
    const ui = mount({
      patch: (d) => {
        d.chatThreads[0].messages = [
          {
            id: "m-a",
            role: "ai",
            text: "A",
            quickPost: { title: "TA", body: "BA", hashtags: ["#coffee"], mediaId: "lib-2", platforms: ["instagram"], published: false },
          } as WorkbenchData["chatThreads"][number]["messages"][number],
          {
            id: "m-b",
            role: "ai",
            text: "B",
            quickPost: { title: "TB", body: "BB", hashtags: ["#init"], mediaId: "lib-2", platforms: ["x"], published: false },
          } as WorkbenchData["chatThreads"][number]["messages"][number],
        ];
        d.activeThreadId = d.chatThreads[0].id;
      },
    });
    await flushMicrotasks();
    const initialB = structuredClone(
      (ui.data().chatThreads[0].messages[1] as { quickPost: unknown }).quickPost,
    );
    const sampleTags = ["##  coffee  ", "   ", "#NewTag", "  two words  "];
    const sampleBodies = ["coffee note", "绝对测试", "x".repeat(290), "short"];

    for (let i = 0; i < 40; i += 1) {
      const op = rng.nextInt(5);
      if (op === 0) {
        const body = sampleBodies[rng.nextInt(sampleBodies.length)];
        steps.push(`body=${body.length}`);
        await act(async () => setInputValue(ui.getByTestId("qp-body-m-a") as HTMLTextAreaElement, body));
      } else if (op === 1) {
        const tag = sampleTags[rng.nextInt(sampleTags.length)];
        steps.push(`addTag=${JSON.stringify(tag)}`);
        await act(async () => setInputValue(ui.getByTestId("qp-tag-input-m-a") as HTMLInputElement, tag));
        await click(ui.getByTestId("qp-add-tag-m-a"));
      } else if (op === 2) {
        steps.push("suggest");
        await click(ui.getByTestId("qp-suggest-tags-m-a"));
      } else if (op === 3) {
        steps.push("toggle-bluesky");
        await click(ui.getByTestId("qp-toggle-plat-m-a-bluesky"));
      } else {
        steps.push("swap-pic");
        await click(ui.getByTestId("qp-swap-pic-m-a"));
      }

      const qpA = (ui.data().chatThreads[0].messages[0] as { quickPost: { hashtags: string[]; platforms: string[] } }).quickPost;
      const qpB = (ui.data().chatThreads[0].messages[1] as { quickPost: unknown }).quickPost;
      expect(qpB, `seed=${SEED} steps=${steps.join(",")}`).toEqual(initialB);
      expect(new Set(qpA.hashtags).size, `seed=${SEED} steps=${steps.join(",")}`).toBe(qpA.hashtags.length);
      expect(qpA.hashtags.every((t) => t.startsWith("#") && !/\s/.test(t))).toBe(true);
    }
    expect(fetchSpy).toHaveBeenCalledTimes(0);
  });

  it("PROP-71-CONFIRM 随机交错 arm/pointerdown/cancel/confirm 保持两段确认不变量", async () => {
    vi.useFakeTimers();
    const rng = makeRng(SEED ^ 0x1111);
    const ui = mount();
    await flushMicrotasks();
    let expectedPlans = ui.data().plans.length;
    const steps: string[] = [];

    for (let i = 0; i < 40; i += 1) {
      const btn = ui.getByTestId("homePublishBtn");
      const armed = btn.getAttribute("data-armed") === "true";
      const op = rng.nextInt(4);
      if (!armed) {
        steps.push("arm");
        fireClick(btn);
        expect(ui.data().plans.length, `seed=${SEED} steps=${steps.join(",")}`).toBe(expectedPlans);
        expect(btn.getAttribute("data-armed")).toBe("true");
      } else if (op === 0) {
        steps.push("tick");
        await act(async () => vi.advanceTimersByTime(30_000));
        expect(btn.getAttribute("data-armed"), `seed=${SEED} steps=${steps.join(",")}`).toBe("true");
      } else if (op === 1) {
        steps.push("outside");
        await act(async () => {
          document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
        });
        expect(btn.getAttribute("data-armed")).toBe("false");
        expect(ui.data().plans.length).toBe(expectedPlans);
      } else if (op === 2) {
        steps.push("cancel");
        fireClick(ui.getByTestId("homePlanCancelBtn"));
        expect(btn.getAttribute("data-armed")).toBe("false");
        expect(ui.data().plans.length).toBe(expectedPlans);
      } else {
        steps.push("confirm");
        fireClick(ui.getByTestId("homePlanConfirmBtn"));
        expectedPlans += 1;
        expect(ui.data().plans.length, `seed=${SEED} steps=${steps.join(",")}`).toBe(expectedPlans);
        expect(btn.getAttribute("data-armed")).toBe("false");
      }
    }
  });

  it("PROP-71-SAVEDRAFT 随机编辑/开关/Save Draft/失败注入保持 INV-71-11/13/14", async () => {
    const rng = makeRng(SEED ^ 0x2222);
    const d = createInitialWorkbenchData();
    d.settings.general.autoSave = false;
    let main: string | null = JSON.stringify({ schemaVersion: 1, savedAt: "2026-12-20T00:00:00.000Z", data: d });
    let failWrite = false;
    setInvoke(async (command, args) => {
      if (command === WORKBENCH_READ_COMMAND) return { ok: true, result: { main, backup: null } };
      if (command === WORKBENCH_WRITE_COMMAND) {
        if (failWrite) throw new Error("fail");
        main = (args as { params: { payload: string } }).params.payload;
        return { ok: true, result: { saved: true } };
      }
      return { ok: true, result: {} };
    });
    const lsSpy = vi.spyOn(Storage.prototype, "setItem");
    const ui = mount({ withLocalSave: true, withFlyout: true });
    await flushMicrotasks(10);

    for (let i = 0; i < 30; i += 1) {
      const op = rng.nextInt(3);
      if (op === 0) {
        ui.dispatch({ type: "studio/setTitle", title: `Title-${i}` });
      } else if (op === 1) {
        ui.dispatch({ type: "ui/setAccountFlyout", open: true });
        failWrite = false;
        await click(ui.getByTestId("flyoutToggleAutoSave"));
        await flushMicrotasks(8);
      } else if (ui.data().settings.general.autoSave === false && ui.store().dirty) {
        failWrite = rng.nextInt(2) === 0;
        await click(ui.getByTestId("topbarManualSaveBtn"));
        await flushMicrotasks(8);
        if (failWrite) {
          expect(ui.store().dirty).toBe(true);
          expect(document.querySelector('[data-testid="topbarManualSaveBtn"]')).toBeTruthy();
        } else {
          expect(ui.store().dirty).toBe(false);
          expect(document.querySelector('[data-testid="topbarManualSaveBtn"]')).toBeNull();
        }
      }
      expect(lsSpy).toHaveBeenCalledTimes(0);
    }
  });
});
