// 阶段 A：宿主执行器与 16 插件定义测试。
// 覆盖 15 脚本映射完整、成功/失败/超时/产物缺失、BYOK 无 key 提示、
// 审计失败不出节点、插件 key/低优先/更名/平台能力标记。
import { afterEach, describe, expect, it } from "vitest";
import {
  BYOK_IMAGE_SPEC,
  DEFAULT_HOST_SCRIPT_TIMEOUT_MS,
  HOST_SCRIPT_COMMAND,
  HOST_SCRIPT_SPECS,
  HostScriptError,
  resetScriptInvoker,
  runHostScript,
  runImageGenVariants,
  runPluginScript,
  setScriptInvoker,
  specForScript,
  type ScriptInvoker,
  type ScriptInvokeReply,
} from "../hostScript";
import {
  LEGACY_PLUGIN_IDS,
  PLUGIN_DEFINITIONS,
  PLUGIN_IDS,
  STANDALONE_PLUGIN_IDS,
  getPluginDefinition,
} from "../plugins";

afterEach(() => {
  resetScriptInvoker();
});

function okReply(extra: Partial<ScriptInvokeReply> = {}): ScriptInvokeReply {
  return {
    ok: true,
    output_path: "/tmp/artifact.png",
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

function invokerReturning(reply: ScriptInvokeReply): ScriptInvoker {
  return async () => reply;
}

describe("15 个宿主脚本映射（成功路径之外不得生成节点）", () => {
  it("恰好 15 个脚本规格，与清单逐项一致，BYOK 单列", () => {
    expect(HOST_SCRIPT_SPECS).toHaveLength(15);
    expect(HOST_SCRIPT_SPECS.map((spec) => spec.pluginId)).toEqual([
      "audio-editing", "audio-mix", "chart-visualization", "remove-bg", "skill-content-calendar-log",
      "card-quote", "social-carousel", "comparison-card", "data-report", "doc-convert",
      "mindmap", "poster-hero", "skill-event-calendar", "subtitle-translate", "video-reframe",
    ]);
    const scriptNames = HOST_SCRIPT_SPECS.map((spec) => spec.scripts.join("+"));
    expect(scriptNames).toEqual([
      "ffmpeg", "audio_mix", "chart_render", "remove_bg.py", "calendar_ops",
      "render_card+card_audit", "render_card+card_audit", "render_card+card_audit", "report_render", "doc_export",
      "markmap.py", "render_card+card_audit", "date_engine", "subtitle_ops", "ffmpeg",
    ]);
    expect(HOST_SCRIPT_SPECS.some((spec) => spec.pluginId === "ai-image-gen")).toBe(false);
    expect(BYOK_IMAGE_SPEC.scripts).toEqual(["image_gen"]);
    expect(specForScript("image_gen")).toBe(BYOK_IMAGE_SPEC);
  });

  it("成功路径返回 output_path 与 rendered=true 的 metadata，走本地 bridge 命令", () => {
    let seenCommand = "";
    setScriptInvoker(async (command) => {
      seenCommand = command;
      return okReply();
    });
    return runHostScript("card_audit", { source_node_id: "node-7" }).then((result) => {
      expect(seenCommand).toBe(HOST_SCRIPT_COMMAND);
      expect(result.output_path).toBe("/tmp/artifact.png");
      expect(result.metadata).toMatchObject({
        rendered: true,
        source_node_id: "node-7",
        script_name: "card_audit",
        script_version: "1.2.3",
        audit_passed: true,
      });
    });
  });

  it("脚本失败：抛带脚本名的结构化错误，不返回产物节点", async () => {
    setScriptInvoker(invokerReturning({ ok: false, exit_code: 3, message: "boom" }));
    try {
      await runHostScript("card_audit", { source_node_id: "n1" });
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(HostScriptError);
      const typed = error as HostScriptError;
      expect(typed.code).toBe("nonzero_exit");
      expect(typed.message).toContain("card_audit");
      expect(typed.message).toContain("exit=3");
    }
  });

  it("超时：抛带脚本名的 timeout 错误，不返回产物节点", async () => {
    setScriptInvoker(() => new Promise<ScriptInvokeReply>(() => { /* 永不返回 */ }));
    try {
      await runHostScript("ffmpeg", { source_node_id: "n1" }, { timeoutMs: 15 });
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(HostScriptError);
      const typed = error as HostScriptError;
      expect(typed.code).toBe("timeout");
      expect(typed.message).toContain("ffmpeg");
      expect(typed.message).toContain("15ms");
    }
  });

  it("产物缺失 / 审计失败都拒绝生成节点", async () => {
    setScriptInvoker(invokerReturning(okReply({ output_path: undefined })));
    await expect(runHostScript("render_card", { source_node_id: "n1" }))
      .rejects.toMatchObject({ code: "missing_artifact", message: expect.stringContaining("render_card") });

    setScriptInvoker(invokerReturning(okReply({
      metadata: { dimensions: { width: 1080, height: 1350 }, audit_passed: false, overflow_details: [{ element: "title" }] },
    })));
    await expect(runHostScript("card_audit", { source_node_id: "n1" }))
      .rejects.toMatchObject({ code: "audit_failed", message: expect.stringContaining("card_audit") });
  });

  it("script_version 缺失：抛带脚本名的 missing_version 错误", async () => {
    setScriptInvoker(invokerReturning(okReply({ script_version: undefined })));
    await expect(runHostScript("card_audit", { source_node_id: "n8" }))
      .rejects.toMatchObject({ code: "missing_version", message: expect.stringContaining("card_audit") });
  });

  it("未知脚本拒绝执行", async () => {
    await expect(runHostScript("not_a_script", { source_node_id: "n1" }))
      .rejects.toMatchObject({ code: "unknown_script", message: expect.stringContaining("not_a_script") });
  });

  it("多脚本链按顺序执行，最终节点记录完整脚本名", async () => {
    const scripts: string[] = [];
    setScriptInvoker(async (_command, args) => {
      scripts.push(String(args.script_name));
      return okReply();
    });
    const result = await runPluginScript("social-carousel", { source_node_id: "n2" });
    expect(scripts).toEqual(["render_card", "card_audit"]);
    expect(result.metadata.script_name).toBe("render_card+card_audit");
    expect(result.metadata.rendered).toBe(true);
  });
});

describe("BYOK image_gen（唯一 key: image）", () => {
  it("无 image key 时给出明确提示且完全不出网", async () => {
    let called = false;
    setScriptInvoker(async () => {
      called = true;
      return okReply();
    });
    try {
      await runHostScript("image_gen", { source_node_id: "n3" });
      throw new Error("should have thrown");
    } catch (error) {
      const typed = error as HostScriptError;
      expect(typed.code).toBe("no_key");
      expect(typed.message).toContain("image key");
      expect(typed.message).toContain("no network request sent");
      expect(called).toBe(false);
    }
  });

  it("有 key 且 n=2 时产出 exactly 2 个变体，variant_index=0..n-1", async () => {
    setScriptInvoker(invokerReturning(okReply({
      metadata: { model: "flux" },
      variants: [
        { output_path: "/tmp/v0.png", metadata: { model: "flux", variant_index: 99 } },
        { output_path: "/tmp/v1.png", metadata: { model: "flux" } },
      ],
    })));
    const results = await runImageGenVariants(
      { source_node_id: "n4" },
      { apiKey: "test-key-from-env", n: 2 },
    );
    expect(results).toHaveLength(2);
    expect(results.map((r) => r.metadata.variant_index)).toEqual([0, 1]);
    expect(results.map((r) => r.output_path)).toEqual(["/tmp/v0.png", "/tmp/v1.png"]);
    expect(results[0].metadata.rendered).toBe(true);
    expect(results[0].metadata.script_name).toBe("image_gen");
  });

  it("变体数量不符时拒绝，不产出部分节点", async () => {
    setScriptInvoker(invokerReturning(okReply({
      metadata: { model: "flux" },
      variants: [{ output_path: "/tmp/v0.png", metadata: { model: "flux" } }],
    })));
    await expect(runImageGenVariants({ source_node_id: "n5" }, { apiKey: "test-key-from-env", n: 2 }))
      .rejects.toMatchObject({ code: "invalid_variants", message: expect.stringContaining("image_gen") });
  });

  it("F1 回归：n=2 但回包无 variants 数组时必须抛错，不得静默返回 1 个节点", async () => {
    setScriptInvoker(invokerReturning(okReply({ metadata: { model: "flux" } })));
    let caught: unknown;
    try {
      await runImageGenVariants({ source_node_id: "n6" }, { apiKey: "test-key-from-env", n: 2 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(HostScriptError);
    const typed = caught as HostScriptError;
    expect(typed.code).toBe("invalid_variants");
    expect(typed.message).toContain("image_gen");
    expect(typed.message).toContain("expected 2");
  });

  it("n=1 且回包无 variants 数组：正常返回恰好 1 个节点", async () => {
    setScriptInvoker(invokerReturning(okReply({ metadata: { model: "flux" } })));
    const results = await runImageGenVariants({ source_node_id: "n7" }, { apiKey: "test-key-from-env", n: 1 });
    expect(results).toHaveLength(1);
    expect(results[0].metadata.variant_index).toBe(0);
    expect(results[0].metadata.model).toBe("flux");
  });

  it("n=1 但回包 variants>1：明确拒绝，不静默产出多余节点", async () => {
    setScriptInvoker(invokerReturning(okReply({
      metadata: { model: "flux" },
      variants: [
        { output_path: "/tmp/v0.png", metadata: { model: "flux" } },
        { output_path: "/tmp/v1.png", metadata: { model: "flux" } },
      ],
    })));
    await expect(runImageGenVariants({ source_node_id: "n9" }, { apiKey: "test-key-from-env", n: 1 }))
      .rejects.toMatchObject({ code: "invalid_variants", message: expect.stringContaining("image_gen") });
  });
});

describe("插件定义清单（第一阶段 16 + CV-70 ai-video-gen 第 17）", () => {
  it("17 个插件定义，16 个独立 + doc-convert 平台能力", () => {
    expect(PLUGIN_DEFINITIONS).toHaveLength(17);
    expect(PLUGIN_IDS).toHaveLength(17);
    expect(new Set(PLUGIN_IDS).size).toBe(17);
    expect(STANDALONE_PLUGIN_IDS).toHaveLength(16);
    expect(getPluginDefinition("doc-convert")?.platformCapability).toBe(true);
    expect(STANDALONE_PLUGIN_IDS).not.toContain("doc-convert");
    // CV-70: ai-video-gen 是第 17 个独立定义（key=video，非平台能力）。
    expect(getPluginDefinition("ai-video-gen")).toMatchObject({ key: "video", platformCapability: false });
  });

  it("只有 ai-image-gen 需要 image key，其余 15 个 key=none", () => {
    expect(PLUGIN_DEFINITIONS.filter((plugin) => plugin.key === "image").map((plugin) => plugin.id))
      .toEqual(["ai-image-gen"]);
    expect(PLUGIN_DEFINITIONS.filter((plugin) => plugin.key === "none")).toHaveLength(15);
  });

  it("低优先标记恰好是 audio-editing / audio-mix / mindmap", () => {
    expect(PLUGIN_DEFINITIONS.filter((plugin) => plugin.lowPriority).map((plugin) => plugin.id).sort())
      .toEqual(["audio-editing", "audio-mix", "mindmap"]);
  });

  it("social-carousel 使用新 id，旧 card-xiaohongshu 不再作为插件 id", () => {
    expect(getPluginDefinition("social-carousel")?.legacyId).toBe("card-xiaohongshu");
    expect(LEGACY_PLUGIN_IDS).toEqual(["card-xiaohongshu"]);
    expect(PLUGIN_IDS).not.toContain("card-xiaohongshu");
  });

  it("默认超时为 30s，避免无限等待", () => {
    expect(DEFAULT_HOST_SCRIPT_TIMEOUT_MS).toBe(30_000);
  });
});
