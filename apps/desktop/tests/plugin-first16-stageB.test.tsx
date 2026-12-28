// 阶段 B — 画布内插件集成：16 定义可见、更名、执行产出节点、Audit failed不出节点。
// setScriptInvoker 只在本测试注入 mock；生产路径使用默认本地桥。
import { afterEach, describe, expect, it } from "vitest";
import { act } from "react";
import { click, cleanup, flushEffects, render } from "./render-utils";
import { MOCK_PLUGINS } from "../src/bridge-contract.draft";
import { PLUGIN_DEFINITIONS } from "../src/lib/plugins";
import { resetScriptInvoker, setScriptInvoker, type ScriptInvokeReply } from "../src/lib/hostScript";
import { SampleWorkbenchProvider } from "./sample-fixture";
import { PluginsView } from "../src/components/views/plugins";
import { CanvasView } from "../src/components/views/canvas";

afterEach(() => {
  resetScriptInvoker();
  cleanup();
});

function okReply(extra: Partial<ScriptInvokeReply> = {}): ScriptInvokeReply {
  return {
    ok: true,
    output_path: "/tmp/stage-b-artifact.png",
    script_version: "1.2.3",
    metadata: {
      dimensions: { width: 1080, height: 1350 },
      audit_passed: true,
      overflow_details: [],
      font_stack: ["Arial", "sans-serif"],
    },
    ...extra,
  };
}

async function setSelect(el: HTMLElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
    setter?.call(el, value);
    el.dispatchEvent(new Event("change", { bubbles: true }));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
}

async function setInput(el: HTMLElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
}

async function renderPlugins() {
  return render(<SampleWorkbenchProvider><PluginsView /></SampleWorkbenchProvider>);
}

async function renderCanvas() {
  const utils = render(<SampleWorkbenchProvider><CanvasView /></SampleWorkbenchProvider>);
  await flushEffects();
  return utils;
}

describe("阶段 B · 第一阶段 16 插件展示与更名（CV-70 ai-video-gen 为第 17 定义，不在该展示面）", () => {
  const VIDEO_DEFINITION_ID = "ai-video-gen";

  it("MOCK_PLUGINS 的 canonicalId 与第一阶段 16 个定义一一对应（差集恰为 ai-video-gen）", () => {
    const canonicalIds = MOCK_PLUGINS.map((p) => p.canonicalId).filter((id): id is string => Boolean(id));
    // MOCK_PLUGINS 来自 O-3 冻结原型 bridge-contract.draft.ts，保持 16 不改。
    expect(MOCK_PLUGINS).toHaveLength(16);
    expect(canonicalIds).toHaveLength(16);
    expect(new Set(canonicalIds).size).toBe(16);
    // 防重复/防遗漏语义保留：MOCK 展示面 ⊆ 定义全集，且定义全集仅多出 CV-70 的 video 入口。
    const definitionIds = new Set(PLUGIN_DEFINITIONS.map((p) => p.id));
    expect(new Set(canonicalIds).size).toBe(canonicalIds.length);
    for (const id of canonicalIds) expect(definitionIds.has(id), id).toBe(true);
    const extra = [...definitionIds].filter((id) => !canonicalIds.includes(id));
    expect(extra).toEqual([VIDEO_DEFINITION_ID]);
  });

  it("页面可见第一阶段 16 项：15 张卡 + 1 条平台能力说明，doc-convert 不占卡片", async () => {
    const { getByTestId } = await renderPlugins();
    const page = getByTestId("page-plugins");
    const cards = document.querySelectorAll('[data-testid="pluginsGridBox"] article');
    expect(cards).toHaveLength(15);
    expect(getByTestId("plugin-platform-capability")).toBeTruthy();
    expect(getByTestId("platform-capability-doc-convert").textContent).toContain("Document Export");
    // 展示面由 MOCK_PLUGINS(16) 驱动；ai-video-gen 是 canvas 内的 video 新入口，不在此卡片页。
    for (const definition of PLUGIN_DEFINITIONS.filter((p) => p.id !== VIDEO_DEFINITION_ID)) {
      expect(page.textContent, definition.id).toContain(definition.name);
    }
    expect(page.textContent).not.toContain("AI Video Generator");
    expect(() => getByTestId("plugin-card-6")).toThrow();
  });

  it("更名生效：卡片显示 Social Carousel；低优先与 BYOK 提示可见", async () => {
    const { getByTestId } = await renderPlugins();
    const page = getByTestId("page-plugins");
    expect(page.textContent).toContain("Social Carousel");
    expect(page.textContent).not.toContain("RedNote (XHS) Publisher");
    const socialCard = document.querySelector('[data-testid="plugin-card-social-carousel"]');
    expect(socialCard?.textContent).toContain("Social Carousel");
    for (const id of ["audio-editing", "audio-mix", "mindmap"]) {
      expect(getByTestId(`plugin-low-priority-${id}`).textContent).toContain("Low priority");
    }
    expect(getByTestId("plugin-byok-hint-ai-image-gen").textContent).toContain("BYOK");
  });
});

describe("阶段 B · 画布闭环", () => {
  it("选中节点 → 运行插件 → 产物节点带 source_node_id 挂到同一画布", async () => {
    const calls: Array<{ script_name?: unknown; input?: unknown }> = [];
    setScriptInvoker(async (_command, args) => {
      calls.push({ script_name: args.script_name, input: args.input });
      return okReply();
    });
    const { getByTestId } = await renderCanvas();
    expect(document.querySelectorAll(".canvas-node").length).toBe(5);
    expect(getByTestId("canvas-inspector-title").textContent !== undefined).toBe(true);
    await setSelect(getByTestId("canvas-plugin-select"), "card-quote");
    await click(getByTestId("canvas-plugin-run"));
    await flushEffects();

    expect(getByTestId("canvas-plugin-success").textContent).toContain("1 artifact node(s) added");
    expect(document.querySelectorAll(".canvas-node").length).toBe(6);
    expect(calls.map((c) => c.script_name)).toEqual(["render_card", "card_audit"]);
    expect(calls[0].input).toMatchObject({ source_node_id: "cn-write" });
    const artifact = document.querySelector('[data-node-id^="art-card-quote-"]') as HTMLElement | null;
    expect(artifact).toBeTruthy();
    expect(artifact?.getAttribute("data-testid")).toContain("canvas-node-art-card-quote-");
  });

  it("Audit failed：展示失败提示且绝不插入产物节点", async () => {
    setScriptInvoker(async (_command, args) => {
      if (args.script_name === "card_audit") {
        return okReply({
          metadata: {
            dimensions: { width: 1080, height: 1350 },
            audit_passed: false,
            overflow_details: [{ element: "title", side: "right", overflow_px: 96 }],
            font_stack: ["Arial"],
          },
        });
      }
      return okReply();
    });
    const { getByTestId } = await renderCanvas();
    await setSelect(getByTestId("canvas-plugin-select"), "poster-hero");
    await click(getByTestId("canvas-plugin-run"));
    await flushEffects();

    expect(getByTestId("canvas-plugin-error").textContent).toContain("card_audit");
    expect(getByTestId("canvas-plugin-error").textContent).toContain("Audit failed");
    expect(document.querySelectorAll(".canvas-node").length).toBe(5);
    expect(document.querySelector('[data-node-id^="art-"]')).toBeNull();
  });

  it("BYOK n=2 必须走 runImageGenVariants：恰好插入 2 个变体节点", async () => {
    setScriptInvoker(async () => okReply({
      metadata: { model: "flux" },
      variants: [
        { output_path: "/tmp/v0.png", metadata: { model: "flux" } },
        { output_path: "/tmp/v1.png", metadata: { model: "flux" } },
      ],
    }));
    const { getByTestId } = await renderCanvas();
    await setSelect(getByTestId("canvas-plugin-select"), "ai-image-gen");
    await setInput(getByTestId("canvas-plugin-key"), "test-key-from-env");
    await setInput(getByTestId("canvas-plugin-variants"), "2");
    await click(getByTestId("canvas-plugin-run"));
    await flushEffects();

    expect(getByTestId("canvas-plugin-success").textContent).toContain("2 artifact node(s) added");
    expect(document.querySelectorAll(".canvas-node").length).toBe(7);
    expect(document.querySelectorAll('[data-node-id^="art-ai-image-gen-"]').length).toBe(2);
  });
});
