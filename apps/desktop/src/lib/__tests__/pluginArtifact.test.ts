// 阶段 A：产物 metadata 契约测试（SPEC-PLUGIN-FIRST16-001 v0.3 §2.1）。
// 断言必须可失败：缺字段、rendered 非 true、审计失败、脑图类例外。
import { describe, expect, it } from "vitest";
import {
  ArtifactValidationError,
  assertArtifactMeta,
  validateArtifactMeta,
  type ArtifactCategory,
} from "../pluginArtifact";

function common(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "image",
    mime: "image/png",
    rendered: true,
    source_node_id: "node-1",
    script_name: "render_card",
    script_version: "1.2.3",
    ...overrides,
  };
}

function renderMeta(): Record<string, unknown> {
  return common({
    dimensions: { width: 1080, height: 1350, aspect: "4:5" },
    audit_passed: true,
    overflow_details: [],
    font_stack: ["Arial", "sans-serif"],
  });
}

describe("pluginArtifact metadata 统一契约", () => {
  it("渲染类完整 metadata 通过校验", () => {
    const result = validateArtifactMeta(renderMeta(), "render");
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.meta.rendered).toBe(true);
  });

  it.each(["type", "mime", "rendered", "source_node_id", "script_name", "script_version"])(
    "公共字段 %s 缺失时返回具体字段名而非静默吞掉",
    (field) => {
      const meta = renderMeta();
      delete meta[field];
      const result = validateArtifactMeta(meta, "render");
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.missingFields).toContain(field);
        expect(result.errors.join(" ")).toContain(field);
      }
    },
  );

  it("rendered !== true 不得生成产物节点", () => {
    const result = validateArtifactMeta(common({ rendered: false }), "render");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.missingFields).toContain("rendered");
  });

  it("审计失败 audit_passed=false 不得生成 PNG 节点", () => {
    const result = validateArtifactMeta({ ...renderMeta(), audit_passed: false }, "render");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.missingFields).toContain("audit_passed");
  });

  it("渲染类缺 audit 字段时列出具体缺字段名", () => {
    const meta = common({ dimensions: { width: 1200, height: 675 } });
    const result = validateArtifactMeta(meta, "render");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.missingFields).toEqual(expect.arrayContaining(["audit_passed", "overflow_details", "font_stack"]));
    }
  });

  it("脑图类只要求 dimensions，不要求任何 audit 字段", () => {
    const meta = common({
      dimensions: { width: 1600, height: 900 },
      script_name: "markmap.py",
    });
    const result = validateArtifactMeta(meta, "mindmap");
    expect(result.ok).toBe(true);
    expect(result.ok && result.meta.audit_passed).toBeFalsy();
    expect(result.ok && result.meta.overflow_details).toBeUndefined();
    expect(result.ok && result.meta.font_stack).toBeUndefined();
  });

  it.each<[ArtifactCategory, Record<string, unknown>, string]>([
    ["cutout", { rembg_model: "u2net", alpha_channel: true, edge_opacity_max: 1 }, "edge_opacity_max"],
    ["audio", { duration_ms: 1200 }, "codec"],
    ["video", { aspect: "9:16", duration_ms: 3000 }, "codec"],
    ["subtitle", { timecode_preserved: false, languages: ["es"] }, "timecode_preserved"],
    ["calendar", { entries: [] }, "timezone"],
    ["chart", { chart_type: "bar" }, "fallback_used"],
    ["byok-image", { model: "flux", variant_index: -1 }, "variant_index"],
  ])("%s 类别字段非法时拒绝（%s）", (category, extra, expectedField) => {
    const result = validateArtifactMeta({ ...common(), ...extra }, category);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.missingFields).toContain(expectedField);
  });

  it("各类别合法 metadata 通过校验", () => {
    const cases: Array<[ArtifactCategory, Record<string, unknown>]> = [
      ["cutout", { rembg_model: "u2net", alpha_channel: true, edge_opacity_max: 0.85 }],
      ["audio", { duration_ms: 1200, codec: "aac" }],
      ["video", { aspect: "9:16", duration_ms: 3000, codec: "h264" }],
      ["subtitle", { timecode_preserved: true, languages: ["es", "fr"] }],
      ["calendar", { entries: [], timezone: "UTC" }],
      ["chart", { chart_type: "bar", fallback_used: false }],
      ["report", {}],
      ["document", {}],
      ["byok-image", { model: "flux", variant_index: 0 }],
    ];
    for (const [category, extra] of cases) {
      expect(validateArtifactMeta({ ...common(), ...extra }, category).ok, category).toBe(true);
    }
  });

  it("assertArtifactMeta 抛带缺字段名的结构化错误", () => {
    try {
      assertArtifactMeta({}, "render");
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(ArtifactValidationError);
      const typed = error as ArtifactValidationError;
      expect(typed.missingFields).toContain("script_version");
      expect(typed.message).toContain("rendered");
    }
  });
});
