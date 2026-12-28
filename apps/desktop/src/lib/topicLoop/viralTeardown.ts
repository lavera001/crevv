// B 段爆款拆解编排（规格 §4.2 / 锚 #48 + Popost）。
//
// 宿主脚本：store_schema（落结构化 schema）/ extract_frames（画面层）/
// fetch_account_metrics（Saves/Shares 复盘）/ qmn_lint（第五类并入 I1 四道）。
// 模型只做理解与生成；结构拆解不抄文案（8-gram 重合率 ≤ 0.18）。
//
// 硬约束：
//   - 仅人类显式选定的真爆款可拆解（AC-VT-1 / AC-G-9）。
//   - schema 产出后不自动流入 C 段（AC-VT-7 / AC-VT-10）：C 段入口须显式调用且验上游签名。
//   - 去重键 source_node_id + artifact_type 覆盖四类产物（AC-VT-9）。
//   - 结构化节点不写 rendered:true（AC-VT-8 / 不变量 I3）。

import {
  type DataGap,
  type PatternReviewNode,
  type QmnCheckNode,
  type QmnItem,
  type RecommendationNode,
  type TeardownSchemaNode,
  TEARDOWN_MAX_NGRAM_OVERLAP,
  NGRAM_SIZE,
  createSchemaNode,
  type GateState,
  type GatedNode,
} from "./contract";
import { assertGate } from "./gate";
import { DedupSet, teardownKey, hashContent } from "./checkpoint";

// ── 重复度（规范化 8-gram 重合率，ADR-4 / 阈值 0.18）────────────────────────
export function normalizeText(text: string): string {
  return text.toLowerCase().replace(/[\p{P}\p{S}]/gu, " ").replace(/\s+/g, " ").trim();
}

export function ngramOverlap(candidate: string, original: string, n = NGRAM_SIZE): number {
  const a = normalizeText(candidate).split(" ").filter(Boolean);
  const b = normalizeText(original).split(" ").filter(Boolean);
  if (a.length < n || b.length < n) return 0;
  const grams = (tokens: string[]): Set<string> => {
    const out = new Set<string>();
    for (let i = 0; i + n <= tokens.length; i += 1) out.add(tokens.slice(i, i + n).join(" "));
    return out;
  };
  const ga = grams(a);
  const gb = grams(b);
  if (ga.size === 0) return 0;
  let hit = 0;
  for (const g of ga) if (gb.has(g)) hit += 1;
  return hit / ga.size;
}

export class TeardownError extends Error {
  readonly code: "not_selected" | "overlap_too_high" | "missing_dimensions" | "qmn_incomplete" | "gate_denied";
  constructor(code: TeardownError["code"], detail: string) {
    super(`[${code}] ${detail}`);
    this.name = "TeardownError";
    this.code = code;
  }
}

// ── store_schema：拆解字段齐全 + 重复度检查──────────────────────────────────
export interface SchemaInput {
  readonly sourceNodeId: string;
  readonly originalText: string;
  readonly dimensions: { hook: string; structure: string; pacing: string; layout: string };
  readonly modelId: string;
  readonly dataGap: readonly DataGap[];
  readonly unverified?: boolean;
}

export function storeSchema(input: SchemaInput, status: GateState = "已选中"): TeardownSchemaNode {
  const dims = input.dimensions;
  for (const field of ["hook", "structure", "pacing", "layout"] as const) {
    if (!dims[field]?.trim()) throw new TeardownError("missing_dimensions", `Missing teardown dimension: ${field}`);
  }
  const composed = `${dims.hook} ${dims.structure} ${dims.pacing} ${dims.layout}`;
  const overlap = ngramOverlap(composed, input.originalText);
  if (overlap > TEARDOWN_MAX_NGRAM_OVERLAP) {
    throw new TeardownError(
      "overlap_too_high",
      `Overlap with original (${overlap.toFixed(3)}) exceeds threshold ${TEARDOWN_MAX_NGRAM_OVERLAP}; possible copy`,
    );
  }
  return createSchemaNode({
    id: `schema-${input.sourceNodeId}`,
    source_node_id: input.sourceNodeId,
    status,
    teardown_dimensions: dims,
    data_gap: input.dataGap,
    ...(input.unverified ? { unverified: true as const } : {}),
    model_id: input.modelId,
    prompt_source_node_id: input.sourceNodeId,
    overlap_score: overlap,
  });
}

// ── 入口：仅人类显式选定节点可拆解（AC-VT-1）────────────────────────────────
export function assertSelected(upstream: GatedNode): void {
  const result = (() => {
    try {
      return assertGate(upstream, "候选", "已选中");
    } catch {
      return undefined;
    }
  })();
  if (!result) {
    throw new TeardownError("gate_denied", "human_pick required: nodes not explicitly picked by a human cannot be torn down");
  }
}

// ── 多模态 / Saves-Shares / 证据推荐（结构化节点，rendered:false）───────────
export interface PatternReviewInput {
  readonly sourceNodeId: string;
  readonly patterns: readonly { id: string; evidence: string }[];
  readonly stopDoing: readonly { id: string; evidence: string }[];
  readonly dataGap: readonly DataGap[];
}

export function toPatternReview(input: PatternReviewInput): PatternReviewNode {
  if (input.patterns.length === 0 || input.stopDoing.length === 0) {
    throw new TeardownError("missing_dimensions", "Saves/Shares review requires 5 patterns and 3 stop-doing items");
  }
  return {
    type: "pattern_review",
    id: `pattern-review-${input.sourceNodeId}`,
    source_node_id: input.sourceNodeId,
    patterns: input.patterns,
    stop_doing: input.stopDoing,
    data_gap: input.dataGap,
    generation_mode: "model",
    rendered: false,
    mime: "application/json",
  };
}

export function toRecommendation(input: {
  sourceNodeId: string;
  evidenceRef: string;
  unverified?: boolean;
}): RecommendationNode {
  if (!input.evidenceRef.trim()) {
    // 无证据不得产出；标 unverified 由调用方显式决定。
    if (!input.unverified) throw new TeardownError("missing_dimensions", "Recommendation lacks evidence and is not marked unverified");
  }
  return {
    type: "recommendation",
    id: `rec-${input.sourceNodeId}-${hashContent(input.evidenceRef).slice(-8)}`,
    source_node_id: input.sourceNodeId,
    evidence_ref: input.evidenceRef,
    ...(input.unverified ? { unverified: true as const } : {}),
    generation_mode: "model",
    rendered: false,
    mime: "application/json",
  };
}

/** QMN 五项确定性 lint（第五类，接 I1 四道不减）。 */
export function makeQmnCheck(input: {
  sourceNodeId: string;
  items: readonly QmnItem[];
}): QmnCheckNode {
  if (input.items.length !== 5 || input.items.some((i) => !i.reason.trim())) {
    throw new TeardownError("qmn_incomplete", "qmn_check must include 5 items, each with a reason");
  }
  return {
    type: "qmn_check",
    id: `qmn-${input.sourceNodeId}`,
    source_node_id: input.sourceNodeId,
    qmn_check: input.items,
    generation_mode: "host_script",
    rendered: false,
    mime: "application/json",
  };
}

// ── 去重：四类产物按 source_node_id + artifact_type 计 ──────────────────────
export function dedupBStage(nodes: readonly {
  source_node_id: string;
  type: string;
}[]): { accepted: number; duplicates: number } {
  const dedup = new DedupSet();
  let accepted = 0;
  let duplicates = 0;
  const artifactType = (type: string) => {
    if (type === "teardown_schema") return "schema" as const;
    if (type === "pattern_review") return "pattern_review" as const;
    if (type === "recommendation") return "recommendation" as const;
    return "qmn_check" as const;
  };
  for (const node of nodes) {
    const key = teardownKey({ source_node_id: node.source_node_id, artifact_type: artifactType(node.type) });
    if (dedup.add(key)) accepted += 1;
    else duplicates += 1;
  }
  return { accepted, duplicates };
}

// ── C 段入口门面（AC-VT-10 / M2 对照构造锚点）──────────────────────────────
/**
 * 生成 premium 视觉的 C 段入口。
 * **必须**走 assertGate 验上游 `已确认骨架` + 人工签名；schema 产出后本函数不会被自动调用。
 * **mutation M2**：删除下面的 assertGate 行后，AC-VT-10 的「上游带签名对照构造」必须真红。
 */
export function generatePremiumVisual(upstream: GatedNode): { ok: true; upstreamId: string } {
  assertGate(upstream, "已确认骨架", "成品草稿");
  return { ok: true, upstreamId: upstream.id };
}

/** 对照构造：模拟人已确认骨架（带齐签名），供 M2 mutation 真红验证。 */
export function confirmedSkeletonNode(id: string): GatedNode {
  return {
    id,
    status: "已确认骨架",
    human_gate_passed: true,
    human_action_signature: {
      ts: "2026-12-20T00:00:00Z",
      action_type: "human_confirm_skeleton",
      operator_id: "test-operator",
    },
  };
}
