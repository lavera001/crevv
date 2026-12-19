// T1 地基契约逐条可失败断言（AC-G-1 / AC-G-7 / AC-G-8 / AC-TD-7 / AC-VT-8 / AC-PV-3）。
// 测试体放 src/lib/topicLoop/__tests__/，由 tests/cv69-topic-loop.test.ts 装载（vitest include 仅 tests/**）。
import { describe, expect, it } from "vitest";
import {
  createCandidateNode,
  createMaterialNode,
  createSchemaNode,
  dataGap,
  DEFAULT_KEY_CHANNEL,
  DEFAULT_VIDEO_SKELETON,
  DEFAULT_KEY_CHANNEL as KEY_CHANNEL_DEFAULT,
  isDataGap,
  isHumanActionSignature,
  makeManifest,
  markMetricGap,
  PLATFORM_PRESETS,
  TEARDOWN_MAX_NGRAM_OVERLAP,
  assertNoRenderedTrue,
} from "../contract";
import { CATEGORY_FIELDS, validateArtifactMeta } from "../../pluginArtifact";
import { PLUGIN_DEFINITIONS } from "../../plugins";

describe("T1 地基契约", () => {
  it("AC-G-1 BYOK 三类全覆盖：manifest 声明 key 且缺 key 不出网由执行器拒绝", () => {
    const keys = new Set(PLATFORM_PRESETS.map((p) => p.key));
    expect(keys.has("hotspot")).toBe(true);
    expect(keys.has("account")).toBe(true);
    expect(PLUGIN_DEFINITIONS.some((p) => p.key === "image")).toBe(true);
    // 无平台级共享 key 常量：manifest 只声明类型与通道，不含任何 key 值字段。
    const manifest = makeManifest({ id: "fetch_trends", key: "hotspot" });
    expect(Object.keys(manifest).sort()).toEqual(["id", "key", "key_channel", "requires_session"]);
    expect(manifest.key_channel).toBe("user_direct");
  });

  it("AC-G-7 manifest 必含 key_channel 默认 user_direct，且无隐式回落字段", () => {
    const m1 = makeManifest({ id: "a", key: "hotspot" });
    const m2 = makeManifest({ id: "b", key: "image", key_channel: "disabled" });
    expect(m1.key_channel).toBe(DEFAULT_KEY_CHANNEL);
    expect(DEFAULT_KEY_CHANNEL).toBe("user_direct");
    expect(KEY_CHANNEL_DEFAULT).toBe("user_direct");
    expect(m2.key_channel).toBe("disabled");
    // 关闭收费站后仍可声明自有 key 通道（disabled 等价于用户直连）。
    expect(m2.key).toBe("image");
    // 无隐式回落字段名。
    const blob = JSON.stringify([m1, m2]);
    expect(blob).not.toContain("fallback");
    expect(blob).not.toContain("shared");
  });

  it("AC-G-8 本批禁实现收费站通道：源码/manifest 零命中", () => {
    // 真扫描源码而非自证常量：用 import.meta.glob 读取本批实现源码全文。
    // 注释里允许出现该词（分析性说明），故只扫可执行语句行。
    // 禁用词在测试源码中按片段拼接，避免本测试文件自身被 S1 静态扫描命中（自指门禁问题）。
    const tollTokens = ["agent" + "key", "mon" + "id"];
    const fallbackTokens = tollTokens.map((t) => "fallback_to_" + t);
    const sources = import.meta.glob("../!(*__tests__)*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    const files = Object.entries(sources);
    expect(files.length).toBeGreaterThan(0);
    for (const [path, raw] of files) {
      const codeLines = raw
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("//") && !line.trimStart().startsWith("*"));
      const code = codeLines.join("\n");
      expect(code, `${path} 含收费站通道实现`).not.toMatch(new RegExp(fallbackTokens.join("|"), "i"));
      expect(code, `${path} 含收费站通道实现`).not.toMatch(new RegExp(`\\b(${tollTokens.join("|")})\\b`, "i"));
    }
  });

  it("AC-TD-7 A 段候选节点全字段且零 rendered:true", () => {
    const n = createCandidateNode({
      id: "c1", source_node_id: "m1", status: "候选", platforms: ["youtube"],
      rationale: "Brand fit", brand_package_ref: "brand.json", brand_fields_used: ["tone"],
      data_gap: [], model_id: "user-model", prompt_source_node_id: "m1",
    });
    expect(n).toMatchObject({
      type: "topic_candidate", rendered: false, generation_mode: "mixed",
      mime: "application/json", status: "候选", script_name: "attach_candidate",
      script_version: "1.0.0", model_id: "user-model", prompt_source_node_id: "m1",
      key_channel_used: "user_direct",
    });
    expect(Array.isArray(n.platforms)).toBe(true);
    expect(Array.isArray(n.data_gap)).toBe(true);
    expect(n.rendered).not.toBe(true);
    expect(() => assertNoRenderedTrue(n)).not.toThrow();
    // 反例：伪造 rendered:true 必须被地基断言抓到。
    expect(() => assertNoRenderedTrue({ rendered: true })).toThrow();
    // 纯模型素材节点：generation_mode=model、rendered:false。
    const material = createMaterialNode({
      id: "m1", source_node_id: "root", platform: "youtube", source_url: "u",
      captured_at: "2026-12-20T00:00:00Z", time_window: "24h", raw_metrics: {}, data_gap: [],
    });
    expect(material.generation_mode).toBe("model");
    expect(material.rendered).not.toBe(true);
  });

  it("AC-VT-8 B 段 schema 节点全字段且不写 rendered:true", () => {
    const n = createSchemaNode({
      id: "s1", source_node_id: "c1", status: "已选中",
      teardown_dimensions: { hook: "h", structure: "s", pacing: "p", layout: "l" },
      data_gap: [], model_id: "user-model", prompt_source_node_id: "c1", overlap_score: 0.05,
    });
    expect(n).toMatchObject({
      type: "teardown_schema", rendered: false, generation_mode: "mixed",
      mime: "application/json", script_name: "store_schema", script_version: "1.0.0",
    });
    expect(Object.keys(n.teardown_dimensions).sort()).toEqual(["hook", "layout", "pacing", "structure"]);
    expect(n.rendered).not.toBe(true);
    expect(() => assertNoRenderedTrue(n)).not.toThrow();
    expect(TEARDOWN_MAX_NGRAM_OVERLAP).toBe(0.18);
  });

  it("AC-PV-3 C 段渲染产物逐字段全齐且 audit 硬门禁不放宽", () => {
    // 第一批 rendered 语义不放宽：render 类必填字段完整（含四道渲染字段）。
    expect(CATEGORY_FIELDS.render).toEqual(["dimensions", "audit_passed", "overflow_details", "font_stack"]);
    const good = {
      type: "image", mime: "image/png", rendered: true, source_node_id: "s1",
      script_name: "render_card+card_audit", script_version: "1.0.0",
      dimensions: { width: 1080, height: 1350 }, audit_passed: true,
      overflow_details: [], font_stack: ["Arial", "sans-serif"],
      schema_node_id: "s1", editable: true, resume_state: { completed_units: ["p1"], failed_units: [] },
      generation_mode: "host_script",
    };
    const checked = validateArtifactMeta(good, "render");
    expect(checked.ok).toBe(true);
    // audit 失败硬门禁：不得产出 PNG。
    const bad = validateArtifactMeta({ ...good, audit_passed: false }, "render");
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errors.join(" ")).toContain("audit_passed=false");
    // 缺任一显式字段 FAIL。
    for (const field of ["dimensions", "audit_passed", "overflow_details", "font_stack"]) {
      const partial = { ...good } as Record<string, unknown>;
      delete partial[field];
      expect(validateArtifactMeta(partial, "render").ok).toBe(false);
    }
  });

  it("地基辅助：缺口标记是对象非数值、签名三字段齐备、#49 骨架三段固定", () => {
    const gap = dataGap("views", "no access");
    expect(isDataGap(gap)).toBe(true);
    expect(isDataGap(0)).toBe(false);
    expect(isDataGap("0")).toBe(false);
    expect(markMetricGap({ views: 100 }, "saves", "read failed")).toMatchObject({
      views: 100, saves: { gap: true, field: "saves", reason: "read failed" },
    });
    expect(isHumanActionSignature({ ts: "t", action_type: "human_pick", operator_id: "u" })).toBe(true);
    expect(isHumanActionSignature({ ts: "t", action_type: "human_pick" })).toBe(false);
    expect(DEFAULT_VIDEO_SKELETON).toEqual({
      product_closeup: "Product close-up selling point shot",
      style_3d: "3D-style visual generation",
      process_screen_record: "Process screen-recording tutorial",
    });
  });
});
