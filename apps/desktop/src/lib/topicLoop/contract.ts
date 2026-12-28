// 选题闭环地基契约（SPEC-PLUGIN-BATCH2-TOPIC-LOOP-001 v0.3 §2.2 / §3.5 / §7.3）。
//
// 只定义数据形状与常量，不含编排逻辑。三条硬语义在本文件锁定：
//   1. rendered:true 严格限宿主脚本像素/文件产物 —— A/B 段结构化节点一律 rendered:false。
//   2. BYOK 全自付：manifest 必含 key_channel，默认 user_direct；本批仅实现用户直连通道。
//   3. 数据缺口是标记对象 {gap:true,field,reason}，不是数值 0（AC-G-4 / AC-TD-9）。
//
// 本批不实现任何统一收费站通道（AC-G-8）：源码只出现 user_direct / disabled 两个值，
// 预留通道的取值不在本批代码与注释中出现，静态门禁 S1 要求零命中。

// ── 生成机制 ────────────────────────────────────────────────────────────────
/** 宿主执行 vs 模型生成的区分机制（fix1 R9）。 */
export type GenerationMode = "host_script" | "model" | "mixed";

/** 本批唯一实现的调用通道；disabled 表示关闭可选通道后仍走用户直连。 */
export type KeyChannel = "user_direct" | "disabled";
export const DEFAULT_KEY_CHANNEL: KeyChannel = "user_direct";
export type KeyChannelUsed = "user_direct";

/** manifest 声明的 key 类型（三类新类型本批新增，见 plugins.ts PluginKey）。 */
export type ManifestKey = "hotspot" | "account" | "image" | "video" | "none";

export interface LoopManifest {
  readonly id: string;
  readonly key: ManifestKey;
  readonly key_channel: KeyChannel;
  /** 平台登录态要求；无会话须标缺口（AC-G-6）。 */
  readonly requires_session: boolean;
}

export function makeManifest(input: {
  id: string;
  key: ManifestKey;
  requires_session?: boolean;
  key_channel?: KeyChannel;
}): LoopManifest {
  return {
    id: input.id,
    key: input.key,
    key_channel: input.key_channel ?? DEFAULT_KEY_CHANNEL,
    requires_session: input.requires_session ?? false,
  };
}

// ── 数据缺口 / 未验证口径 ───────────────────────────────────────────────────
/** 缺口指标字段必须是标记对象而不是数字（AC-G-4 / M1 断言值类型）。 */
export interface DataGap {
  readonly gap: true;
  readonly field: string;
  readonly reason: string;
}

export function isDataGap(value: unknown): value is DataGap {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>).gap === true &&
    typeof (value as Record<string, unknown>).field === "string" &&
    typeof (value as Record<string, unknown>).reason === "string"
  );
}

export function dataGap(field: string, reason: string): DataGap {
  return { gap: true, field, reason };
}

// ── 人工关卡签名（AC-G-9 / 规格 §3.5）──────────────────────────────────────
export interface HumanActionSignature {
  readonly ts: string;
  readonly action_type: string;
  readonly operator_id: string;
}

export function isHumanActionSignature(value: unknown): value is HumanActionSignature {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.ts === "string" && v.ts.trim().length > 0 &&
    typeof v.action_type === "string" && v.action_type.trim().length > 0 &&
    typeof v.operator_id === "string" && v.operator_id.trim().length > 0
  );
}

export type GateState = "候选" | "已选中" | "已确认骨架" | "成品草稿" | "已发布";

export const GATE_STATES: readonly GateState[] = [
  "候选", "已选中", "已确认骨架", "成品草稿", "已发布",
];

/** 带人工闸字段的节点最小投影；gate.ts 的 assertGate 以此判定。 */
export interface GatedNode {
  readonly id: string;
  readonly status: GateState;
  readonly human_gate_passed?: boolean;
  readonly human_action_signature?: HumanActionSignature;
}

// ── 去重键类型（规格 §4 三段）────────────────────────────────────────────────
export interface TopicDedupKey {
  readonly platform: string;
  readonly source_url: string;
  readonly time_window: string;
}
export type TeardownArtifactType = "schema" | "pattern_review" | "recommendation" | "qmn_check";
export interface TeardownDedupKey {
  readonly source_node_id: string;
  readonly artifact_type: TeardownArtifactType;
}
export interface PremiumDedupKey {
  readonly schema_node_id: string;
  readonly unit: string;
}

export function topicDedupKey(k: TopicDedupKey): string {
  return `A|${k.platform}|${k.source_url}|${k.time_window}`;
}
export function teardownDedupKey(k: TeardownDedupKey): string {
  return `B|${k.source_node_id}|${k.artifact_type}`;
}
export function premiumDedupKey(k: PremiumDedupKey): string {
  return `C|${k.schema_node_id}|${k.unit}`;
}

// ── 重复度阈值（ADR-4，计划阶段锁定 0.18）───────────────────────────────────
/** 规范化 8-gram 重合率上限；AC-VT-2 / AC-PV-8 共用同一常量。 */
export const TEARDOWN_MAX_NGRAM_OVERLAP = 0.18;
export const NGRAM_SIZE = 8;

// ── 平台预设（英文市场优先，§3.1）───────────────────────────────────────────
export interface PlatformPreset {
  readonly id: string;
  readonly key: ManifestKey;
  readonly requires_session: boolean;
  readonly compliance_note: string;
}

/** 平台预设全部英文；未声明的平台不可抓取、标缺口（AC-G-4/6）。 */
export const PLATFORM_PRESETS: readonly PlatformPreset[] = [
  { id: "youtube", key: "hotspot", requires_session: false, compliance_note: "Public trend data via user key only" },
  { id: "tiktok", key: "account", requires_session: true, compliance_note: "Respect platform terms and login state" },
  { id: "reddit", key: "hotspot", requires_session: false, compliance_note: "Public listings via user key only" },
  { id: "instagram", key: "account", requires_session: true, compliance_note: "Respect platform terms and login state" },
  { id: "x", key: "account", requires_session: true, compliance_note: "Respect platform terms and login state" },
];

export function platformPreset(id: string): PlatformPreset | undefined {
  const normalized = id.trim().toLowerCase();
  return PLATFORM_PRESETS.find((preset) => preset.id === normalized);
}

// ── A 段候选节点（结构化，禁止 rendered:true）────────────────────────────────
export interface TopicMaterialNode {
  readonly type: "topic_material";
  readonly id: string;
  readonly source_node_id: string;
  readonly platform: string;
  readonly source_url: string;
  readonly captured_at: string;
  readonly time_window: string;
  readonly raw_metrics: Readonly<Record<string, number | string | DataGap>>;
  readonly data_gap: readonly DataGap[];
  readonly unverified?: true;
  readonly generation_mode: "model";
  readonly rendered?: false;
  readonly mime: "application/json";
}

export interface TopicCandidateNode extends GatedNode {
  readonly type: "topic_candidate";
  readonly id: string;
  readonly source_node_id: string;
  readonly platforms: readonly string[];
  readonly rationale: string;
  readonly brand_package_ref: string;
  readonly brand_fields_used: readonly string[];
  readonly data_gap: readonly DataGap[];
  readonly unverified?: true;
  readonly generation_mode: "mixed";
  readonly rendered?: false;
  readonly mime: "application/json";
  readonly model_id: string;
  readonly prompt_source_node_id: string;
  readonly script_name: string;
  readonly script_version: string;
  readonly key_channel_used: KeyChannelUsed;
}

export interface BrandPackage {
  readonly logo?: string;
  readonly colors?: readonly string[];
  readonly fonts?: readonly string[];
  readonly tone?: string;
  readonly product_facts?: readonly string[];
}

export type BrandPackageResolver = (ref: string) => BrandPackage | undefined;

// ── B 段拆解节点（结构化，禁止 rendered:true）────────────────────────────────
export interface TeardownDimensions {
  readonly hook: string;
  readonly structure: string;
  readonly pacing: string;
  readonly layout: string;
}

export interface TeardownSchemaNode extends GatedNode {
  readonly type: "teardown_schema";
  readonly id: string;
  readonly source_node_id: string;
  readonly teardown_dimensions: TeardownDimensions;
  readonly data_gap: readonly DataGap[];
  readonly unverified?: true;
  readonly generation_mode: "mixed";
  readonly rendered?: false;
  readonly mime: "application/json";
  readonly script_name: string;
  readonly script_version: string;
  readonly model_id: string;
  readonly prompt_source_node_id: string;
  readonly key_channel_used: KeyChannelUsed;
  readonly overlap_score: number;
}

export interface QmnItem {
  readonly id: string;
  readonly label: string;
  readonly pass: boolean;
  readonly reason: string;
}

export interface PatternReviewNode {
  readonly type: "pattern_review";
  readonly id: string;
  readonly source_node_id: string;
  readonly patterns: readonly { id: string; evidence: string }[];
  readonly stop_doing: readonly { id: string; evidence: string }[];
  readonly data_gap: readonly DataGap[];
  readonly generation_mode: "model";
  readonly rendered?: false;
  readonly mime: "application/json";
}

export interface RecommendationNode {
  readonly type: "recommendation";
  readonly id: string;
  readonly source_node_id: string;
  readonly evidence_ref: string;
  readonly unverified?: true;
  readonly generation_mode: "model";
  readonly rendered?: false;
  readonly mime: "application/json";
}

export interface QmnCheckNode {
  readonly type: "qmn_check";
  readonly id: string;
  readonly source_node_id: string;
  readonly qmn_check: readonly QmnItem[];
  readonly generation_mode: "host_script";
  readonly rendered?: false;
  readonly mime: "application/json";
}

// ── C 段可编辑成品（复用第一批 §2.1 渲染契约，见 pluginArtifact.ts）──────────
/** #49 固定三段骨架；换产品只换视觉世界，骨架结构字段不变。 */
export interface VideoSkeleton {
  readonly product_closeup: string;
  readonly style_3d: string;
  readonly process_screen_record: string;
}

export const DEFAULT_VIDEO_SKELETON: VideoSkeleton = {
  product_closeup: "Product close-up selling point shot",
  style_3d: "3D-style visual generation",
  process_screen_record: "Process screen-recording tutorial",
};

export interface ResumeState {
  readonly completed_units: readonly string[];
  readonly failed_units: readonly string[];
}

/** 执行器侧调用记录（AC-PV-11：可查，不只查节点 stamp）。 */
export interface HostCallRecord {
  readonly call_id: string;
  readonly timestamp: string;
  readonly script_name: string;
  readonly model_id: string;
  readonly status: "ok" | "failed";
  readonly cost_visible: string;
  // CV-70 / ADR-8: 只追加可选字段，既有 6 字段语义不变。
  readonly engine_id?: string;
  readonly error_code?: string;
  readonly idempotency_key?: string;
  readonly price_ack_unknown?: boolean;
  readonly model_missing?: boolean;
}

// ── 节点构造器（地基契约集中强制，编排与测试共用）───────────────────────────
/** A 段原始指标：读不到的字段强制走缺口标记对象，禁止 0 / 编造。 */
export function markMetricGap(
  metrics: Readonly<Record<string, number | string | DataGap>>,
  field: string,
  reason: string,
): Readonly<Record<string, number | string | DataGap>> {
  return { ...metrics, [field]: dataGap(field, reason) };
}

/** 原始素材节点（纯模型理解，rendered:false）。 */
export function createMaterialNode(input: {
  id: string;
  source_node_id: string;
  platform: string;
  source_url: string;
  captured_at: string;
  time_window: string;
  raw_metrics: Readonly<Record<string, number | string | DataGap>>;
  data_gap: readonly DataGap[];
  unverified?: true;
}): TopicMaterialNode {
  return {
    type: "topic_material",
    ...input,
    generation_mode: "model",
    rendered: false,
    mime: "application/json",
  };
}

/** A 段候选节点：结构化节点绝不写 rendered:true（AC-TD-7 / 不变量 I3）。 */
export function createCandidateNode(input: {
  id: string;
  source_node_id: string;
  status: GateState;
  platforms: readonly string[];
  rationale: string;
  brand_package_ref: string;
  brand_fields_used: readonly string[];
  data_gap: readonly DataGap[];
  unverified?: true;
  model_id: string;
  prompt_source_node_id: string;
  key_channel_used?: KeyChannelUsed;
}): TopicCandidateNode {
  return {
    type: "topic_candidate",
    ...input,
    human_gate_passed: false,
    generation_mode: "mixed",
    rendered: false,
    mime: "application/json",
    script_name: "attach_candidate",
    script_version: "1.0.0",
    key_channel_used: input.key_channel_used ?? "user_direct",
  };
}

/** B 段 schema 节点：结构化节点绝不写 rendered:true（AC-VT-8 / 不变量 I3）。 */
export function createSchemaNode(input: {
  id: string;
  source_node_id: string;
  status: GateState;
  teardown_dimensions: TeardownDimensions;
  data_gap: readonly DataGap[];
  unverified?: true;
  model_id: string;
  prompt_source_node_id: string;
  overlap_score: number;
  key_channel_used?: KeyChannelUsed;
}): TeardownSchemaNode {
  return {
    type: "teardown_schema",
    ...input,
    human_gate_passed: false,
    generation_mode: "mixed",
    rendered: false,
    mime: "application/json",
    script_name: "store_schema",
    script_version: "1.0.0",
    key_channel_used: input.key_channel_used ?? "user_direct",
  };
}

/** 全段零 rendered:true 断言；A/B 结构化节点统一走这里（AC-TD-7 / AC-VT-8）。 */
export function assertNoRenderedTrue(node: { readonly rendered?: boolean }): void {
  if (node.rendered === true) {
    throw new Error("Structured stage A/B nodes cannot set rendered:true (reserved for host pixel/file artifacts)");
  }
}
