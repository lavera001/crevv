// CV-60 — 桌面插件步级入口（M06 筛选/搜索 + M07 Install/启停/Configure）。
// 每条断言「点下去之后状态真的变了、过滤/徽标随之更新」，不是只断言按钮存在。
// 离线 jsdom，无 bridge、无网络、无真实凭据。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MOCK_SETTINGS } from "../src/bridge-contract.draft";
import { createSampleWorkbenchData } from "./sample-fixture";
import { act, useEffect } from "react";
import { cleanup, click, render } from "./render-utils";
import { WorkbenchProvider, useWorkbenchDispatch, useWorkbenchStore } from "../src/components/state/WorkbenchProvider";
import type { WorkbenchStore } from "../src/components/state/types";
import { DialogHost } from "../src/components/dialogs/DialogHost";
import { PluginsView } from "../src/components/views/plugins";

beforeEach(() => { localStorage.clear(); });
afterEach(() => { cleanup(); });

type GetByTestId = (id: string) => HTMLElement;

function StoreProbe() {
  const store = useWorkbenchStore();
  useEffect(() => {
    (window as unknown as { __cv60Store: WorkbenchStore }).__cv60Store = store;
  }, [store]);
  return null;
}

function DialogProbe() {
  const dispatch = useWorkbenchDispatch();
  useEffect(() => {
    (window as unknown as { __cv60OpenDialog: typeof dispatch }).__cv60OpenDialog = dispatch;
    return () => { delete (window as unknown as { __cv60OpenDialog?: typeof dispatch }).__cv60OpenDialog; };
  }, [dispatch]);
  return null;
}

async function renderPlugins(state: "populated" | "empty" = "populated") {
  const seed = createSampleWorkbenchData();
  seed.settings = {
    ...seed.settings,
    apiKeys: structuredClone(MOCK_SETTINGS.apiKeys),
  };
  const utils = await render(
    <WorkbenchProvider initialData={seed}>
      <StoreProbe />
      <DialogProbe />
      <PluginsView state={state} />
      <DialogHost />
    </WorkbenchProvider>,
  );
  return utils;
}

function store(): WorkbenchStore {
  return (window as unknown as { __cv60Store: WorkbenchStore }).__cv60Store;
}

async function setSearch(input: HTMLInputElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function cards(_getByTestId: GetByTestId): HTMLElement[] {
  const box = document.querySelector('[data-testid="pluginsGridBox"]');
  if (!box) return []; // 空态（effectiveState=empty）时 grid 不渲染，等价于 0 张卡。
  return Array.from(box.querySelectorAll("article"));
}

describe("CV-60 M06 筛选与搜索", () => {
  it("AC-PENTRY-1 点分类 seg-tab：active 类切换、只显示该分类卡", async () => {
    const { getByTestId } = await renderPlugins();
    const before = cards(getByTestId).length;
    await click(getByTestId("plugins-filters").querySelector('[data-plg-filter="AI Creation"]') as HTMLElement);
    expect(store().ui.pluginsFilter).toBe("AI Creation");
    const after = cards(getByTestId);
    expect(after.length).toBeLessThan(before);
    expect(after.every((c) => (c.textContent || "").includes("AI Creation"))).toBe(true);
  });

  it("AC-PENTRY-2 搜索按 name/desc/category 大小写不敏感实时过滤", async () => {
    const { getByTestId } = await renderPlugins();
    const input = document.getElementById("pluginSearchInput") as HTMLInputElement;
    await setSearch(input, "XHS");
    expect(store().ui.pluginsSearch).toBe("XHS");
    expect(cards(getByTestId).length).toBeGreaterThan(0);
    await setSearch(input, "zzzz-no-match");
    expect(cards(getByTestId).length).toBe(0);
  });

  it("AC-PENTRY-3 过滤为空显示 empty 态；清除搜索恢复 populated", async () => {
    const { getByTestId } = await renderPlugins();
    const input = document.getElementById("pluginSearchInput") as HTMLInputElement;
    await setSearch(input, "zzzz-no-match");
    expect(cards(getByTestId).length).toBe(0);
    expect(getByTestId("plugin-clear-search")).toBeTruthy();
    await click(getByTestId("plugin-clear-search"));
    expect(store().ui.pluginsSearch).toBe("");
    expect(store().ui.pluginsFilter).toBe("all");
    expect(cards(getByTestId).length).toBeGreaterThan(0);
  });
});

describe("CV-60 M07 插件卡步级入口", () => {
  it("AC-PENTRY-4 徽标由 installed/enabled 派生", async () => {
    const { getByTestId } = await renderPlugins();
    const installed = store().data.plugins.find((p) => p.installed);
    expect(installed).toBeTruthy();
    const card = cards(getByTestId).find((c) => c.textContent?.includes(installed!.name));
    expect(card?.textContent).toContain(installed!.enabled ? "Enabled" : "Paused");
  });

  it("AC-PENTRY-5 Install：未安装→已安装、enabled=true、徽标 Enabled、不入栈", async () => {
    const { getByTestId } = await renderPlugins();
    const target = store().data.plugins.find((p) => !p.installed);
    expect(target).toBeTruthy();
    const pastBefore = store().past.length;
    const futureBefore = store().future.length;
    const card = cards(getByTestId).find((c) => c.textContent?.includes(target!.name))!;
    const btn = Array.from(card.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Install")!;
    await click(btn);
    const after = store().data.plugins.find((p) => p.id === target!.id)!;
    expect(after.installed).toBe(true);
    expect(after.enabled).toBe(true);
    expect(card.textContent).toContain("Enabled");
    expect(store().past.length).toBe(pastBefore);
    expect(store().future.length).toBe(futureBefore);
  });

  it("AC-PENTRY-6 Enable/Disable：切 enabled、徽标切换、不入栈", async () => {
    const { getByTestId } = await renderPlugins();
    const target = store().data.plugins.find((p) => p.installed && p.enabled);
    expect(target).toBeTruthy();
    const pastBefore = store().past.length;
    const futureBefore = store().future.length;
    const card = cards(getByTestId).find((c) => c.textContent?.includes(target!.name))!;
    await click(Array.from(card.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Disable")!);
    expect(store().data.plugins.find((p) => p.id === target!.id)!.enabled).toBe(false);
    expect(card.textContent).toContain("Paused");
    expect(store().past.length).toBe(pastBefore);
    expect(store().future.length).toBe(futureBefore);
  });

  it("AC-PENTRY-7 Configure：dispatch ui/openDialog 带 pluginId payload", async () => {
    const { getByTestId } = await renderPlugins();
    const target = store().data.plugins.find((p) => p.installed);
    expect(target).toBeTruthy();
    const card = cards(getByTestId).find((c) => c.textContent?.includes(target!.name))!;
    await click(Array.from(card.querySelectorAll("button")).find((b) => b.textContent?.includes("Configure"))!);
    expect(store().ui.openDialog).toBe("pluginConfigDialog");
    expect(store().ui.dialogPayload).toEqual({ pluginId: target!.id });
  });

  it("AC-PENTRY-8 Needs a key 提示随配置写回消失", async () => {
    const { getByTestId } = await renderPlugins();
    // 基线无任何 installed && requiresAccess && !keyId 的卡（唯一空 keyId 的
    // plg-whisper 未安装且 requiresAccess=audio，基线 key 无 audio access）。
    // 因此先 cleanse 一个已安装卡的 keyId，构造真实可失败形态，绝不 vacuous pass。
    const target = store().data.plugins.find((p) => p.installed && p.requiresAccess === "text");
    expect(target).toBeTruthy();
    await act(async () => {
      (window as unknown as { __cv60OpenDialog: (a: { type: string; pluginId: string; keyId: string; modeRule: string }) => void }).__cv60OpenDialog({
        type: "plugin/updateConfig", pluginId: target!.id, keyId: "", modeRule: "Standard Formatting",
      });
    });
    let card = cards(getByTestId).find((c) => c.textContent?.includes(target!.name))!;
    expect(card.textContent).toContain("Needs a key");
    await act(async () => {
      (window as unknown as { __cv60OpenDialog: (a: { type: string; pluginId: string; keyId: string; modeRule: string }) => void }).__cv60OpenDialog({
        type: "plugin/updateConfig", pluginId: target!.id, keyId: "key-1", modeRule: "Standard Formatting",
      });
    });
    expect(store().data.plugins.find((p) => p.id === target!.id)!.keyId).toBe("key-1");
    // 重新取 DOM 节点：写回会触发 grid 重渲染，旧引用不保证反映最新文案。
    card = cards(getByTestId).find((c) => c.textContent?.includes(target!.name))!;
    expect(card.textContent).not.toContain("Needs a key");
  });

  it("AC-PENTRY-9 Ping 只本地反馈，写回 lastPing、不发网络请求（CV-75 D-25 裁定 A 同步更新）", async () => {
    const { getByTestId } = await renderPlugins();
    const target = store().data.plugins.find((p) => p.installed)!;
    expect(target).toBeTruthy();
    const lastPingBefore = store().data.plugins.find((p) => p.id === target!.id)!.lastPing;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("CV-60 Ping must not use network");
    });
    try {
      // 走真实 UI 路径：点卡片 Configure → DialogHost 渲染插件配置弹窗。
      const card = cards(getByTestId).find((c) => c.textContent?.includes(target!.name))!;
      await click(Array.from(card.querySelectorAll("button")).find((b) => b.textContent?.includes("Configure"))!);
      expect(store().ui.openDialog).toBe("pluginConfigDialog");
      const result = getByTestId("plugin-config-ping-result");
      expect(result.textContent).toContain(`Last ping: ${lastPingBefore ?? "never"}`);
      await click(getByTestId("plugin-ping"));
      const pinged = getByTestId("plugin-config-ping-result").textContent ?? "";
      expect(pinged).toMatch(/\d+ms · OK/);
      // CV-75 D-25（Victoria 2026-12-21 裁定选项 A）：对齐原型 :9405，Ping 写回 plugin.lastPing（仍零网络）。
      expect(store().data.plugins.find((p) => p.id === target!.id)!.lastPing).toBe(pinged);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
