// A 段热点选题编排（规格 §4.1 / 锚 #47）。
// 三段宿主脚本：fetch_trends（抓取）→ attach_candidate（品牌包映射落节点）→
// mark_data_gap（缺口确定性标注）。模型只做理解与 rationale 生成。
//
// 硬约束：
//   - BYOK：无 key 直接拒绝、零外部网络请求、明确提示（AC-G-2）；凭证只来自用户注入点。
//   - 缺口不编造：读不到的指标是标记对象 {gap:true,field,reason} 而非数值 0（AC-G-4 / M1）。
//   - 品牌包映射：rationale 非空但 brand_package_ref 缺失/路径不存在/字段为空一律 FAIL（AC-TD-3）。
//   - 人工把关：产出 status=候选，不自动发布/采纳/流入 B 段（AC-TD-4）。
//   - A 段结构化节点一律 rendered:false（AC-TD-7 / 不变量 I3）。

import {
  type BrandPackage,
  type BrandPackageResolver,
  type DataGap,
  createCandidateNode,
  createMaterialNode,
  dataGap,
  isDataGap,
  makeManifest,
  platformPreset,
  type TopicCandidateNode,
  type TopicMaterialNode,
} from "./contract";

// ── 宿主执行调用记录（执行器侧，可查，非节点 stamp）─────────────────────────
export interface HostScriptCall {
  readonly script_name: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly params: Readonly<Record<string, unknown>>;
}

/** 注入式宿主执行器：测试 spy 记录调用/出网次数，生产由 bridge 注入。 */
export type TopicScriptRunner = (call: HostScriptCall) => Promise<Record<string, unknown>>;

export function createCallRecorder(): {
  runner: TopicScriptRunner;
  calls: () => readonly HostScriptCall[];
} {
  const calls: HostScriptCall[] = [];
  return {
    calls: () => calls.slice(),
    runner: async (call) => {
      calls.push(call);
      return {};
    },
  };
}

// ── 抓取输入（凭证来自用户注入点，绝不读平台真实凭据）───────────────────────
export interface TrendFetchInput {
  readonly platform: string;
  readonly timeWindow: string;
  /** 用户自带 key；本批只接受注入值，不读环境变量/凭据库。 */
  readonly userKey: string;
}

export interface TrendItem {
  readonly source_url: string;
  readonly captured_at: string;
  readonly raw_metrics: Readonly<Record<string, unknown>>;
  readonly promotion_claim?: boolean;
}

export type TrendFetcher = (input: TrendFetchInput) => Promise<readonly TrendItem[]>;

export class TopicScriptError extends Error {
  readonly code: "no_key" | "no_session" | "unknown_platform" | "no_brand_mapping" | "invalid_brand_ref";
  constructor(code: TopicScriptError["code"], detail: string) {
    super(`[${code}] ${detail}`);
    this.name = "TopicScriptError";
    this.code = code;
  }
}

// ── 缺口指标解析（M1 mutation 目标）──────────────────────────────────────────
/**
 * 读不到的指标 → 返回缺口标记对象；可读 → 原值。
 * **mutation M1**：把 `return dataGap(...)` 改成 `return 0` 后，AC-TD-9 的值类型断言必须真红。
 */
export function resolveMetricValue(
  metrics: Readonly<Record<string, unknown>>,
  field: string,
  reason: string,
): number | string | DataGap {
  const raw = metrics[field];
  if (raw === undefined || raw === null || raw === "") {
    return dataGap(field, reason);
  }
  return raw as number | string;
}

/** 把一条抓取素材转成标准化素材节点（缺失字段显式标缺口，推广口径标 unverified）。 */
export function toMaterialNode(
  item: TrendItem,
  input: TrendFetchInput,
  index: number,
  missingMetricFields: readonly string[] = [],
): TopicMaterialNode {
  let raw: Readonly<Record<string, number | string | DataGap>> = {};
  const fields = new Set([...Object.keys(item.raw_metrics), ...missingMetricFields]);
  for (const field of fields) {
    // resolveMetricValue 决定缺字段是对象还是值（M1 真红锚点）。
    const value = resolveMetricValue(item.raw_metrics, field, `Failed to read metric ${field}`);
    raw = { ...raw, [field]: value };
  }
  const gaps: DataGap[] = [];
  for (const value of Object.values(raw)) {
    if (isDataGap(value)) gaps.push(value);
  }
  return createMaterialNode({
    id: `material-${input.platform}-${index}`,
    source_node_id: `root-${input.platform}`,
    platform: input.platform,
    source_url: item.source_url,
    captured_at: item.captured_at,
    time_window: input.timeWindow,
    raw_metrics: raw,
    data_gap: gaps,
    ...(item.promotion_claim ? { unverified: true as const } : {}),
  });
}

/** fetch_trends：BYOK 门禁 + 平台声明 + 无会话标缺口，绝不触发真实网络。 */
export async function fetchTrends(
  input: TrendFetchInput,
  fetcher: TrendFetcher,
  runner: TopicScriptRunner,
  networkSpy: { requests: () => number },
): Promise<readonly TopicMaterialNode[]> {
  const preset = platformPreset(input.platform);
  if (!preset) {
    throw new TopicScriptError("unknown_platform", `Platform ${input.platform} is not supported for collection`);
  }
  // 无 key：明确提示 + 零网络请求 + 不调 fetcher（AC-G-2）。
  if (!input.userKey.trim()) {
    await runner({
      script_name: "fetch_trends",
      input: { platform: input.platform, time_window: input.timeWindow },
      params: { key: preset.key, key_channel: "user_direct", network_requests: 0 },
    });
    if (networkSpy.requests() !== 0) {
      throw new TopicScriptError("no_key", "Cannot send network request without a key");
    }
    throw new TopicScriptError("no_key", `Configure a ${preset.key} key: no valid user key found for ${input.platform}; no network request sent`);
  }
  // 需登录态平台：本批不碰真实会话；无注入会话标记则标缺口，不出网（AC-G-6）。
  if (preset.requires_session) {
    await runner({
      script_name: "fetch_trends",
      input: { platform: input.platform, time_window: input.timeWindow },
      params: { key: preset.key, session_available: false, network_requests: 0 },
    });
    throw new TopicScriptError("no_session", `${input.platform} requires sign-in; no active session found, marked as gap without bypass, no network request sent`);
  }

  await runner({
    script_name: "fetch_trends",
    input: { platform: input.platform, time_window: input.timeWindow },
    params: { key: preset.key, key_channel: "user_direct", time_window: input.timeWindow },
  });
  const items = await fetcher(input);
  return items.map((item, index) => toMaterialNode(item, input, index));
}

/** attach_candidate：品牌包 ref 必须存在且引用字段非空；模型 rationale 不算映射（AC-TD-3）。 */
export function attachCandidate(input: {
  material: TopicMaterialNode;
  rationale: string;
  modelId: string;
  brandPackageRef: string;
  resolveBrand: BrandPackageResolver;
  unverified?: boolean;
}): TopicCandidateNode {
  if (!input.rationale.trim()) {
    throw new TopicScriptError("no_brand_mapping", "rationale is empty; no valid brand mapping");
  }
  if (!input.brandPackageRef.trim()) {
    throw new TopicScriptError("no_brand_mapping", "Model rationale without brand_package_ref is not a valid mapping");
  }
  const brand = input.resolveBrand(input.brandPackageRef);
  if (!brand) {
    throw new TopicScriptError("invalid_brand_ref", `File referenced by brand_package_ref does not exist: ${input.brandPackageRef}`);
  }
  const fieldsUsed = brandFieldNames(brand);
  if (fieldsUsed.length === 0) {
    throw new TopicScriptError("invalid_brand_ref", `All fields referenced by brand_package_ref are empty: ${input.brandPackageRef}`);
  }
  return createCandidateNode({
    id: `candidate-${input.material.id}`,
    source_node_id: input.material.id,
    status: "候选",
    platforms: [input.material.platform],
    rationale: input.rationale,
    brand_package_ref: input.brandPackageRef,
    brand_fields_used: fieldsUsed,
    data_gap: input.material.data_gap,
    ...(input.unverified || input.material.unverified ? { unverified: true as const } : {}),
    model_id: input.modelId,
    prompt_source_node_id: input.material.id,
  });
}

function brandFieldNames(brand: BrandPackage): readonly string[] {
  const present: string[] = [];
  for (const [key, value] of Object.entries(brand)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value) ? value.length > 0 : String(value).trim().length > 0) present.push(key);
  }
  return present;
}

/** mark_data_gap：确定性标注；无缺失返回空数组，不调模型。 */
export function markDataGap(missing: readonly string[]): readonly DataGap[] {
  return missing.map((field) => dataGap(field, `${field} not returned by data source`));
}

/** manifest 声明：热点抓取只用 hotspot/account，image/video 用于抓取判 FAIL（AC-TD-2）。 */
export function topicManifest(platform: string) {
  const preset = platformPreset(platform);
  if (!preset) throw new TopicScriptError("unknown_platform", `Undeclared platform: ${platform}`);
  return makeManifest({ id: `fetch_trends:${platform}`, key: preset.key, requires_session: preset.requires_session });
}
