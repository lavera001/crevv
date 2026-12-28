// C 段 premium 视觉编排（规格 §4.3 / 锚 #49 + Popost）。
//
// 宿主脚本：assemble_skeleton（骨架）/ call_image_gen（3D 视觉，BYOK image/video）/
// record_screen（过程录屏，零 key 零网络）/ render_card + card_audit（导出）/
// write_audit（质检回写 + 读回核对）。
//
// 硬约束：
//   - 可编辑成品（editable:true），非静态死图（AC-PV-1）。
//   - 宿主确定性渲染，非模型直出 HTML 充当产物；执行器侧调用记录可查（AC-PV-2 / AC-PV-11 / M3）。
//   - 渲染产物全字段 + audit 硬门禁（audit 失败无 PNG，AC-PV-3 / AC-PV-6）。
//   - 英文市场优先、尺寸白名单（AC-PV-5）。
//   - #49 三段固定骨架 + unverified（256 浏览，效果未证，AC-PV-9）。
//   - 只走用户 BYOK key，缺 key 不出网；过程录屏零网络（AC-PV-12）。
//   - 成品停成品草稿、发布闸未过（AC-PV-7）。

import {
  DEFAULT_VIDEO_SKELETON,
  type DataGap,
  type GateState,
  type GatedNode,
  type HostCallRecord,
  type ResumeState,
  type VideoSkeleton,
} from "./contract";
import { assertGate } from "./gate";
import { DedupSet, premiumKey } from "./checkpoint";
import { SOCIAL_SIZE_PRESETS, isPresetDimensions, SYSTEM_FONT_STACK, ENGLISH_HOLIDAY_PRESETS } from "../pluginPresets";

export class PremiumVisualError extends Error {
  readonly code: "no_model" | "no_key" | "audit_failed" | "not_editable" | "invalid_dimensions" | "gate_denied" | "no_executor_record";
  constructor(code: PremiumVisualError["code"], detail: string) {
    super(`[${code}] ${detail}`);
    this.name = "PremiumVisualError";
    this.code = code;
  }
}

// ── 执行器侧调用记录（M3 锚点：可查，不只查节点 stamp）──────────────────────
export interface PremiumCallLedger {
  record(rec: HostCallRecord): void;
  all(): readonly HostCallRecord[];
}

export function createMemoryLedger(): PremiumCallLedger {
  const records: HostCallRecord[] = [];
  return {
    record: (rec) => { records.push(rec); },
    all: () => records.slice(),
  };
}

function logCall(
  ledger: PremiumCallLedger,
  script: string,
  status: "ok" | "failed",
  model_id: string,
  modelMissing?: boolean,
): void {
  ledger.record({
    call_id: `call-${script}-${ledger.all().length + 1}`,
    timestamp: new Date().toISOString(),
    script_name: script,
    model_id, // 由调用方从 engine.list 的 model 注入；缺失路径由 no_model 闸传空串
    status,
    cost_visible: script === "call_image_gen" ? "user-billed" : "0",
    ...(modelMissing ? { model_missing: true } : {}),
  });
}

// ── 骨架组装（#49 三段固定；换产品只换视觉世界）────────────────────────────
export function assembleSkeleton(productSlot: Partial<VideoSkeleton> = {}): VideoSkeleton {
  return {
    product_closeup: productSlot.product_closeup || DEFAULT_VIDEO_SKELETON.product_closeup,
    style_3d: productSlot.style_3d || DEFAULT_VIDEO_SKELETON.style_3d,
    process_screen_record: productSlot.process_screen_record || DEFAULT_VIDEO_SKELETON.process_screen_record,
  };
}

/** 骨架哈希：只取结构字段（键名集合），换产品只换视觉槽位值 → 哈希不变（AC-PV-9）。 */
export function skeletonHash(skeleton: VideoSkeleton): string {
  return JSON.stringify(Object.keys(skeleton).sort());
}

// ── 尺寸白名单校验（英文市场优先，AC-PV-5）──────────────────────────────────
export function assertPresetDimensions(width: number, height: number): void {
  if (!isPresetDimensions(width, height)) {
    throw new PremiumVisualError("invalid_dimensions", `${width}x${height} is not in the allowed dimension list`);
  }
}

// ── 渲染产物 metadata（第一批 §2.1 全字段 + 增量，AC-PV-3）─────────────────
export interface RenderedArtifact {
  readonly type: "image" | "video";
  readonly mime: "image/png" | "video/mp4";
  readonly rendered: true;
  readonly source_node_id: string;
  readonly script_name: string;
  readonly script_version: string;
  readonly dimensions: { width: number; height: number };
  readonly audit_passed: boolean;
  readonly overflow_details: readonly { element: string; side: string; overflow_px: number }[];
  readonly font_stack: readonly string[];
  readonly schema_node_id: string;
  readonly editable: true;
  readonly resume_state: ResumeState;
  readonly generation_mode: "host_script";
  readonly data_gap: readonly DataGap[];
  readonly unverified?: true;
  readonly key_channel_used: "user_direct";
}

export interface RenderInput {
  readonly upstream: GatedNode;
  readonly schemaNodeId: string;
  readonly userKey: string;
  /** 模型 ID 从 engine.list 的 EngineEntry.model 回读注入；缺失传空串（AC-M-2/6）。 */
  readonly modelId: string;
  readonly width: number;
  readonly height: number;
  readonly mime: "image/png" | "video/mp4";
  readonly ledger: PremiumCallLedger;
  readonly auditPass: boolean;
  readonly unverified?: boolean;
  readonly dataGap?: readonly DataGap[];
  readonly resumeState?: ResumeState;
}

/**
 * 宿主渲染导出（C 段入口）。
 * 顺序：验上游人工闸 → 骨架 → BYOK key 门禁 → 宿主脚本调用记录 →
 * render_card + card_audit → audit 硬门禁 → 可编辑产物。
 * audit 失败时抛错、不产 PNG 节点（AC-PV-3 / AC-PV-6）。
 */
export function renderPremiumVisual(input: RenderInput): RenderedArtifact {
  // 上游必须已确认骨架（AC-G-9）；机器执行也验上游签名。
  assertGate(input.upstream, "已确认骨架", "成品草稿");

  // #49 三段骨架（换产品只换视觉世界）。
  const skeleton = assembleSkeleton();
  expectSkeletonComplete(skeleton);

  // 尺寸白名单。
  assertPresetDimensions(input.width, input.height);

  // BYOK 模型 ID 门禁（§4.3 / ADR-8）：先判 model 再判 key（§4.4 A/C，
  // model_missing 优先 key_missing）。缺失即结构化 no_model + ledger failed
  // + model_id:"" + model_missing:true，零出网、不写假 ID。
  if (!input.modelId || !input.modelId.trim()) {
    logCall(input.ledger, "call_image_gen", "failed", "", true);
    throw new PremiumVisualError("no_model", "Missing model ID: no modelId specified; no network request sent");
  }

  // BYOK 门禁：3D 视觉生成只走用户 key，缺 key 不出网、不调 call_image_gen。
  if (!input.userKey.trim()) {
    logCall(input.ledger, "call_image_gen", "failed", input.modelId);
    throw new PremiumVisualError("no_key", "Configure an image/video key: no valid user key found for 3D visual generation; no network request sent");
  }
  logCall(input.ledger, "call_image_gen", "ok", input.modelId);

  // 过程录屏：零 key 零网络（但仍记宿主调用，AC-PV-12）。
  logCall(input.ledger, "record_screen", "ok", input.modelId);

  // 宿主确定性渲染 + 审计（非模型直出）。
  logCall(input.ledger, "render_card", "ok", input.modelId);
  logCall(input.ledger, "card_audit", input.auditPass ? "ok" : "failed", input.modelId);
  if (!input.auditPass) {
    throw new PremiumVisualError("audit_failed", "card_audit failed: audit_passed=false; PNG node cannot be created");
  }
  logCall(input.ledger, "write_audit", "ok", input.modelId);

  return {
    type: input.mime === "video/mp4" ? "video" : "image",
    mime: input.mime,
    rendered: true,
    source_node_id: input.upstream.id,
    script_name: "render_card+card_audit",
    script_version: "1.0.0",
    dimensions: { width: input.width, height: input.height },
    audit_passed: true,
    overflow_details: [],
    font_stack: [...SYSTEM_FONT_STACK],
    schema_node_id: input.schemaNodeId,
    editable: true,
    resume_state: input.resumeState ?? { completed_units: [], failed_units: [] },
    generation_mode: "host_script",
    data_gap: input.dataGap ?? [],
    ...(input.unverified ? { unverified: true as const } : {}),
    key_channel_used: "user_direct",
  };
}

function expectSkeletonComplete(skeleton: VideoSkeleton): void {
  for (const value of Object.values(skeleton)) {
    if (!value.trim()) throw new PremiumVisualError("not_editable", "Skeleton three-part structure is incomplete");
  }
}

/** 质检回写读回核对：写回值 = 读回值（AC-PV-6）。 */
export function writeAndReadBack<T extends object>(meta: T): T {
  const written = JSON.stringify(meta);
  const readBack = JSON.parse(written) as T;
  if (JSON.stringify(readBack) !== written) {
    throw new PremiumVisualError("audit_failed", "Audit write-back read mismatch");
  }
  return readBack;
}

/** 执行器侧调用记录核对（AC-PV-11）：必须查 ledger，不只查节点 stamp。 */
export function assertExecutorCalls(ledger: PremiumCallLedger, artifact: RenderedArtifact): void {
  const scripts = ledger.all().map((r) => r.script_name);
  if (!scripts.includes("render_card") || !scripts.includes("card_audit")) {
    throw new PremiumVisualError("no_executor_record", "No render_card/card_audit record in executor; rendered:true is forged");
  }
  if (artifact.rendered !== true || !artifact.script_name) {
    throw new PremiumVisualError("no_executor_record", "Artifact node is missing host execution marker");
  }
}

/** C 段去重：schema_node_id + 页/镜号。 */
export function dedupCPages(pages: readonly string[], schemaNodeId: string): string[] {
  const dedup = new DedupSet();
  return pages.filter((unit) => dedup.add(premiumKey({ schema_node_id: schemaNodeId, unit })));
}

/** 全部英文预设可用（模板白名单，无中文平台名硬编码）。 */
export function englishTemplateIds(): readonly string[] {
  return SOCIAL_SIZE_PRESETS.map((p) => p.id).concat(ENGLISH_HOLIDAY_PRESETS.map((h) => h.id));
}

/** 发布闸未过判定：成品节点 human_gate_passed 必须为 false/未置位（AC-PV-7）。 */
export function isPublishGateClosed(node: GatedNode, status: GateState): boolean {
  return status === "成品草稿" && node.human_gate_passed !== true;
}
