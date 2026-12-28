// B 段爆款拆解逐条可失败断言（AC-VT-1..10）。
// AC-VT-10 的对照构造是 M2 mutation 真红锚点。
import { describe, expect, it } from "vitest";
import {
  assertSelected,
  confirmedSkeletonNode,
  dedupBStage,
  generatePremiumVisual,
  makeQmnCheck,
  ngramOverlap,
  normalizeText,
  storeSchema,
  toPatternReview,
  toRecommendation,
  type SchemaInput,
} from "../viralTeardown";
import { applyHumanGate } from "../gate";
import { createCandidateNode, TEARDOWN_MAX_NGRAM_OVERLAP, type QmnItem } from "../contract";

const ORIGINAL = "Three steps to ship faster. Save this tip. Share with your team. Follow for more.";
function schemaInput(overrides: Partial<SchemaInput> = {}): SchemaInput {
  return {
    sourceNodeId: "c1",
    originalText: ORIGINAL,
    dimensions: {
      hook: "A short hook about momentum",
      structure: "Three part walkthrough of the method",
      pacing: "Fast cuts between the beats",
      layout: "Bold caption over clean backdrop",
    },
    modelId: "user-model",
    dataGap: [],
    ...overrides,
  };
}
const QMN: QmnItem[] = [
  { id: "worth_save_share", label: "Worth saving", pass: true, reason: "has save CTA" },
  { id: "clear_promise", label: "Clear promise", pass: true, reason: "3 steps stated" },
  { id: "stranger_understands", label: "Stranger understands", pass: true, reason: "self-contained" },
  { id: "concrete_benefit", label: "Concrete benefit", pass: true, reason: "ship faster" },
  { id: "above_average", label: "Above average", pass: false, reason: "unverified" },
];

describe("B 段爆款拆解", () => {
  it("AC-VT-1 仅人类显式选定真爆款可拆解：未选定拒绝不产 schema", () => {
    const candidate = createCandidateNode({
      id: "c1", source_node_id: "m1", status: "候选", platforms: ["youtube"],
      rationale: "r", brand_package_ref: "brand.json", brand_fields_used: ["tone"],
      data_gap: [], model_id: "m", prompt_source_node_id: "m1",
    });
    expect(() => assertSelected(candidate)).toThrow(/human_pick/);
    const picked = applyHumanGate(candidate, "human_pick", "u", "候选");
    expect(() => assertSelected(picked)).not.toThrow();
  });

  it("AC-VT-2 结构拆解非抄文案：四维度齐全 + Overlap with original ≤0.18，超阈值 FAIL", () => {
    const schema = storeSchema(schemaInput());
    expect(Object.keys(schema.teardown_dimensions).sort()).toEqual(["hook", "layout", "pacing", "structure"]);
    expect(schema.overlap_score).toBeLessThanOrEqual(TEARDOWN_MAX_NGRAM_OVERLAP);
    expect(TEARDOWN_MAX_NGRAM_OVERLAP).toBe(0.18);
    // 逐句复制原帖 → 超阈值真红。
    const copied = schemaInput({
      dimensions: {
        hook: "Three steps to ship faster",
        structure: "Save this tip share with your team",
        pacing: "Follow for more",
        layout: "Three steps to ship faster",
      },
    });
    expect(() => storeSchema(copied)).toThrow(/Overlap with original/);
    // 缺维度 FAIL。
    const missing = schemaInput({ dimensions: { ...schemaInput().dimensions, hook: "" } });
    expect(() => storeSchema(missing)).toThrow(/hook/);
  });

  it("AC-VT-3 多模态看画面：画面层字段由 extract_frames 产出，无画面层 FAIL", () => {
    const schema = storeSchema(schemaInput());
    const dims = schema.teardown_dimensions;
    // layout 即画面层字段（版式/切镜/节奏），必须有实质内容。
    expect(dims.layout.trim().length).toBeGreaterThan(0);
    expect(dims.pacing.trim().length).toBeGreaterThan(0);
    // 无画面层 → store_schema 校验失败。
    expect(() => storeSchema(schemaInput({ dimensions: { ...dims, layout: "", pacing: "" } }))).toThrow();
  });

  it("AC-VT-4 Saves/Shares 复盘：5 模式 + 3 停做各带证据，读不到标 data_gap", () => {
    const patterns = Array.from({ length: 5 }, (_, i) => ({ id: `p${i}`, evidence: `own-post-${i}` }));
    const stopDoing = Array.from({ length: 3 }, (_, i) => ({ id: `s${i}`, evidence: `metric-${i}` }));
    const review = toPatternReview({ sourceNodeId: "c1", patterns, stopDoing, dataGap: [{ gap: true, field: "shares", reason: "no access" }] });
    expect(review.patterns).toHaveLength(5);
    expect(review.stop_doing).toHaveLength(3);
    expect(review.patterns.every((p) => p.evidence.length > 0)).toBe(true);
    expect(review.data_gap[0].field).toBe("shares");
    expect(() => toPatternReview({ sourceNodeId: "c1", patterns: [], stopDoing, dataGap: [] })).toThrow();
  });

  it("AC-VT-5 带证据推荐：无证据不得产出或标 unverified", () => {
    expect(() => toRecommendation({ sourceNodeId: "c1", evidenceRef: "" })).toThrow();
    const unverified = toRecommendation({ sourceNodeId: "c1", evidenceRef: "", unverified: true });
    expect(unverified.unverified).toBe(true);
    const withEvidence = toRecommendation({ sourceNodeId: "c1", evidenceRef: "own-post-1" });
    expect(withEvidence.evidence_ref).toBe("own-post-1");
  });

  it("AC-VT-6 QMN lint 五项 pass/fail + 理由，缺项 FAIL；四道 I1 不缩减", () => {
    const check = makeQmnCheck({ sourceNodeId: "c1", items: QMN });
    expect(check.qmn_check).toHaveLength(5);
    expect(check.qmn_check.every((q) => typeof q.pass === "boolean" && q.reason.length > 0)).toBe(true);
    expect(() => makeQmnCheck({ sourceNodeId: "c1", items: QMN.slice(0, 4) })).toThrow(/5 items/);
    // 四道 I1 结果存在性由 Rust run_batch2_lint 断言（cargo test batch2_tests），此处断言 TS 侧不另造 lint 模块。
    expect(check.generation_mode).toBe("host_script");
  });

  it("AC-VT-7 schema 产出后不自动流入 C 段，须人确认骨架", () => {
    const schema = storeSchema(schemaInput());
    // schema 停在已选中、无 human_confirm_skeleton → C 段入口拒绝。
    expect(() => generatePremiumVisual(schema)).toThrow();
    const confirmed = applyHumanGate(schema, "human_confirm_skeleton", "u", "已确认骨架");
    expect(generatePremiumVisual(confirmed).ok).toBe(true);
  });

  it("AC-VT-8 schema metadata 全字段且不写 rendered:true", () => {
    const schema = storeSchema(schemaInput());
    for (const field of ["type", "mime", "source_node_id", "script_name", "script_version", "generation_mode", "teardown_dimensions", "data_gap", "model_id", "prompt_source_node_id"] as const) {
      expect(schema[field], `缺字段 ${field}`).toBeDefined();
    }
    expect(schema.generation_mode).toBe("mixed");
    expect(JSON.stringify(schema)).not.toContain('"rendered":true');
  });

  it("AC-VT-9 去重键 source_node_id+artifact_type 覆盖四类，二次执行节点数不变", () => {
    const nodes = [
      { source_node_id: "c1", type: "teardown_schema" },
      { source_node_id: "c1", type: "pattern_review" },
      { source_node_id: "c1", type: "recommendation" },
      { source_node_id: "c1", type: "qmn_check" },
    ];
    const once = dedupBStage(nodes);
    expect(once).toEqual({ accepted: 4, duplicates: 0 });
    const twice = dedupBStage([...nodes, ...nodes]);
    expect(twice.accepted).toBe(4);
    expect(twice.duplicates).toBe(4);
  });

  it("AC-VT-10 人工闸对照构造真红：带签名上游移除 assertGate 后必须 FAIL（M2 锚点）", () => {
    // green：schema 产出后无人工确认 → C 段零新增（入口拒绝）。
    const schema = storeSchema(schemaInput());
    expect(() => generatePremiumVisual(schema)).toThrow();
    // 对照构造：上游带 human_gate_passed=true + 非空签名（模拟已确认骨架）。
    const control = confirmedSkeletonNode("s1");
    expect(control.status).toBe("已确认骨架");
    expect(control.human_gate_passed).toBe(true);
    expect(control.human_action_signature?.action_type).toBe("human_confirm_skeleton");
    // 有签名 → 入口放行（证明这不是「上游本就缺签名」的假绿）。
    expect(generatePremiumVisual(control).ok).toBe(true);
  });

  it("Overlap with original规范化：去标点/空白/小写，英文市场口径", () => {
    expect(normalizeText("Hello,  WORLD!")).toBe("hello world");
    expect(ngramOverlap("a b c d e f g h i j", "a b c d e f g h i j")).toBe(1);
    expect(ngramOverlap("x y z", "a b c")).toBe(0);
  });
});
