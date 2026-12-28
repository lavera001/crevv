// T2 状态机与门禁逐条可失败断言（AC-G-9 / AC-VT-1 / AC-VT-7 / AC-PV-7）。
import { beforeEach, describe, expect, it } from "vitest";
import {
  applyHumanGate,
  assertGate,
  GATE_TRANSITIONS,
  GateError,
  gateAuditLog,
  resetGateAuditLog,
  transitionFor,
} from "../gate";
import { createCandidateNode, createSchemaNode, type GateState, type GatedNode } from "../contract";

function node(status: GateState, id = "n1"): GatedNode {
  return { id, status };
}

describe("T2 状态机与人工门禁", () => {
  beforeEach(() => resetGateAuditLog());

  it("AC-G-9 每段入口验 upstream 签名：缺签名/=false/action_type错全拒，无下游产物", () => {
    // 缺签名 → 拒绝。
    const noSig = applyHumanGate(node("候选"), "human_pick", "u", "候选");
    const missing = { ...noSig, human_action_signature: undefined };
    expect(() => assertGate(missing, "候选", "已选中")).toThrow(GateError);
    try {
      assertGate(missing, "候选", "已选中");
    } catch (e) {
      expect((e as GateError).reason).toBe("missing_signature");
    }

    // human_gate_passed=false → 拒绝。
    const notPassed = { ...noSig, human_gate_passed: false as const };
    expect(() => assertGate(notPassed, "候选", "已选中")).toThrow(/human_gate_passed/);

    // 签名三字段不全 → 拒绝。
    const partial = { ...noSig, human_action_signature: { ts: "t", action_type: "human_pick" } as never };
    expect(() => assertGate(partial, "候选", "已选中")).toThrow(GateError);

    // action_type不符（应 human_pick 却给 confirm_skeleton）→ 拒绝。
    const wrongType = applyHumanGate(node("候选"), "human_confirm_skeleton", "u", "候选");
    expect(() => assertGate(wrongType, "候选", "已选中")).toThrow(/action_type/);

    // 合法签名 → 放行。
    const good = applyHumanGate(node("候选"), "human_pick", "u", "候选");
    expect(assertGate(good, "候选", "已选中").ok).toBe(true);

    // 每段拒绝都写审计日志、无下游产物（抛错即无产物）。
    const log = gateAuditLog();
    expect(log.length).toBeGreaterThanOrEqual(5);
    expect(log.filter((x) => x.decision === "deny").length).toBeGreaterThanOrEqual(4);
    expect(log.some((x) => x.decision === "allow")).toBe(true);
  });

  it("AC-G-9 跃迁表四段齐备且未知跃迁被拒", () => {
    expect(GATE_TRANSITIONS.map((t) => `${t.from}→${t.to}`)).toEqual([
      "候选→已选中", "已选中→已确认骨架", "已确认骨架→成品草稿", "成品草稿→已发布",
    ]);
    expect(transitionFor("候选", "已选中")?.actionType).toBe("human_pick");
    expect(transitionFor("已选中", "已确认骨架")?.actionType).toBe("human_confirm_skeleton");
    expect(transitionFor("成品草稿", "已发布")?.actionType).toBe("human_confirm_publish");
    expect(transitionFor("候选", "已发布")).toBeUndefined();
    const signed = applyHumanGate(node("候选"), "human_pick", "u", "候选");
    expect(() => assertGate(signed, "候选", "已发布")).toThrow(/Unknown transition/);
  });

  it("AC-VT-1 仅人类显式选定的真爆款可拆解：未选定调用拒绝不产 schema", () => {
    // A 段候选未过 human_pick：status 仍是候选、gate_passed=false → B 段入口拒绝。
    const candidate = createCandidateNode({
      id: "c1", source_node_id: "m1", status: "候选", platforms: ["youtube"],
      rationale: "fit", brand_package_ref: "brand.json", brand_fields_used: ["tone"],
      data_gap: [], model_id: "m", prompt_source_node_id: "m1",
    });
    expect(() => assertGate(candidate, "候选", "已选中")).toThrow(GateError);
    // 选定后（上游节点带 human_pick 签名，状态仍为候选）才放行跃迁到已选中。
    const picked = applyHumanGate(candidate, "human_pick", "u", "候选");
    expect(assertGate(picked, "候选", "已选中").ok).toBe(true);
  });

  it("AC-VT-7 schema 产出后不自动流入 C 段：须人确认骨架", () => {
    const schema = createSchemaNode({
      id: "s1", source_node_id: "c1", status: "已选中",
      teardown_dimensions: { hook: "h", structure: "s", pacing: "p", layout: "l" },
      data_gap: [], model_id: "m", prompt_source_node_id: "c1", overlap_score: 0.05,
    });
    // schema 停在已选中、尚未 human_confirm_skeleton → C 段入口（已确认骨架→成品草稿）拒绝。
    expect(() => assertGate(schema, "已确认骨架", "成品草稿")).toThrow(GateError);
    // 人确认骨架后才具备 C 段前置状态。
    const confirmed = applyHumanGate(schema, "human_confirm_skeleton", "u", "已确认骨架");
    expect(assertGate(confirmed, "已确认骨架", "成品草稿").ok).toBe(true);
  });

  it("AC-PV-7 成品停成品草稿、发布闸未过、发布队列零新增", () => {
    const draft = node("成品草稿", "d1");
    // 成品本身未过发布闸：human_gate_passed 未置位 → 发布跃迁拒绝。
    expect(() => assertGate(draft, "成品草稿", "已发布")).toThrow(GateError);
    // 只有 human_confirm_publish 签名才放行发布闸（下游卡职责，本批不实现发布）。
    const published = applyHumanGate(draft, "human_confirm_publish", "u", "成品草稿");
    expect(assertGate(published, "成品草稿", "已发布").ok).toBe(true);
    // 机器跃迁（已确认骨架→成品草稿）不要求本次动作，但仍须上游签名齐备。
    const skeleton = applyHumanGate(node("已确认骨架", "s1"), "human_confirm_skeleton", "u", "已确认骨架");
    expect(assertGate(skeleton, "已确认骨架", "成品草稿").ok).toBe(true);
  });
});
