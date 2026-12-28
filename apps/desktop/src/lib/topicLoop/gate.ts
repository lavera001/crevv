// 人工关卡状态机与门禁（规格 §3.5 / AC-G-9 / fix1 R8）。
//
// 五态：候选 → 已选中 → 已确认骨架 → 成品草稿 → 已发布。
// 每一条人工跃迁都要求人类动作签名（含 ts/action_type/operator_id）且
// human_gate_passed === true；缺一即拒绝、无下游产物、抛结构化错误并写审计日志。
// 集中实现是 AC-VT-10 对照构造 mutation 能被真红的前提（ADR-5）。
//
// 本批不实现发布链：成品草稿→已发布 的跃迁定义在此，但发布入口由下游卡接；
// 本批只保证 C 段产物停在成品草稿、发布闸未过（AC-PV-7）。

import {
  type GateState,
  type GatedNode,
  isHumanActionSignature,
  type HumanActionSignature,
} from "./contract";

export type HumanActionType = "human_pick" | "human_confirm_skeleton" | "human_confirm_publish";

export interface GateTransition {
  readonly from: GateState;
  readonly to: GateState;
  /** 机器执行（已确认骨架→成品草稿）无人类动作，但仍须验上游签名。 */
  readonly requiresHumanAction: boolean;
  readonly actionType?: HumanActionType;
}

/** 跃迁表（规格 §3.5 机器可执行状态机，逐条对齐）。 */
export const GATE_TRANSITIONS: readonly GateTransition[] = [
  { from: "候选", to: "已选中", requiresHumanAction: true, actionType: "human_pick" },
  { from: "已选中", to: "已确认骨架", requiresHumanAction: true, actionType: "human_confirm_skeleton" },
  // 机器执行：C 段入口仍须验上游已确认骨架签名。
  { from: "已确认骨架", to: "成品草稿", requiresHumanAction: false },
  { from: "成品草稿", to: "已发布", requiresHumanAction: true, actionType: "human_confirm_publish" },
];

export function transitionFor(from: GateState, to: GateState): GateTransition | undefined {
  return GATE_TRANSITIONS.find((t) => t.from === from && t.to === to);
}

// ── 审计日志 ────────────────────────────────────────────────────────────────
export interface GateAuditEntry {
  readonly at: string;
  readonly nodeId: string;
  readonly from: GateState;
  readonly to: GateState;
  readonly decision: "allow" | "deny";
  readonly reason: string;
  readonly actionType?: string;
  readonly operatorId?: string;
}

const auditLog: GateAuditEntry[] = [];

/** 只读快照；返回副本防外部改写审计记录。 */
export function gateAuditLog(): readonly GateAuditEntry[] {
  return auditLog.slice();
}

/** 仅供测试隔离，生产不调用。 */
export function resetGateAuditLog(): void {
  auditLog.length = 0;
}

function record(entry: GateAuditEntry): void {
  auditLog.push(entry);
}

// ── 结构化错误 ──────────────────────────────────────────────────────────────
export type GateDenyReason =
  | "unknown_transition"
  | "wrong_status"
  | "gate_not_passed"
  | "missing_signature"
  | "wrong_action_type";

export class GateError extends Error {
  readonly reason: GateDenyReason;
  readonly from: GateState;
  readonly to: GateState;
  readonly nodeId: string;

  constructor(reason: GateDenyReason, from: GateState, to: GateState, nodeId: string, detail: string) {
    super(`[gate] ${from} -> ${to} denied (node=${nodeId}, reason=${reason}): ${detail}`);
    this.name = "GateError";
    this.reason = reason;
    this.from = from;
    this.to = to;
    this.nodeId = nodeId;
  }
}

function deny(
  reason: GateDenyReason,
  upstream: GatedNode,
  to: GateState,
  detail: string,
  signature?: HumanActionSignature,
): never {
  const from = upstream.status;
  record({
    at: new Date().toISOString(),
    nodeId: upstream.id,
    from,
    to,
    decision: "deny",
    reason: `${reason}: ${detail}`,
    actionType: signature?.action_type,
    operatorId: signature?.operator_id,
  });
  throw new GateError(reason, from, to, upstream.id, detail);
}

/**
 * 下游入口统一门禁（AC-G-9）。
 * 校验顺序：跃迁存在 → 上游状态匹配 → human_gate_passed===true → 签名非空且三字段齐 →
 * 人工跃迁的动作类型匹配。任一不满足：拒绝 + 无下游产物（抛错）+ 审计日志。
 * 机器跃迁（已确认骨架→成品草稿）不要求本次动作签名，但仍要求上游签名齐备。
 */
export function assertGate(
  upstream: GatedNode,
  from: GateState,
  to: GateState,
): { ok: true; signature: HumanActionSignature } {
  const transition = transitionFor(from, to);
  if (!transition) {
    deny("unknown_transition", upstream, to, `Unknown transition ${from} -> ${to}`);
  }
  if (upstream.status !== from) {
    deny("wrong_status", upstream, to, `Upstream status=${upstream.status}, expected ${from}`);
  }
  if (upstream.human_gate_passed !== true) {
    deny("gate_not_passed", upstream, to, "human_gate_passed must be true");
  }
  const signature = upstream.human_action_signature;
  if (!isHumanActionSignature(signature)) {
    deny("missing_signature", upstream, to, "human_action_signature is missing or incomplete (ts/action_type/operator_id required)");
  }
  if (transition.requiresHumanAction && transition.actionType && signature.action_type !== transition.actionType) {
    deny(
      "wrong_action_type",
      upstream,
      to,
      `action_type=${signature.action_type}, expected ${transition.actionType}`,
      signature,
    );
  }
  record({
    at: new Date().toISOString(),
    nodeId: upstream.id,
    from,
    to,
    decision: "allow",
    reason: "gate passed",
    actionType: signature.action_type,
    operatorId: signature.operator_id,
  });
  return { ok: true, signature };
}

/** 构造带人工签名的新状态节点（宿主验签后调用；测试与编排共用）。 */
export function applyHumanGate<T extends GatedNode>(
  node: T,
  actionType: HumanActionType,
  operatorId: string,
  to: GateState,
  ts = new Date().toISOString(),
): T & { status: GateState; human_gate_passed: true; human_action_signature: HumanActionSignature } {
  const signature: HumanActionSignature = { ts, action_type: actionType, operator_id: operatorId };
  return {
    ...node,
    status: to,
    human_gate_passed: true,
    human_action_signature: signature,
  };
}
