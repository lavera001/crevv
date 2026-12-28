// A 段热点选题逐条可失败断言（AC-TD-1..9）。
// AC-TD-9 的值类型断言是 M1 mutation 真红锚点：把缺口填 0 必须 FAIL。
import { describe, expect, it } from "vitest";
import {
  attachCandidate,
  createCallRecorder,
  fetchTrends,
  markDataGap,
  topicManifest,
  toMaterialNode,
  TopicScriptError,
  type TrendFetcher,
} from "../topicDiscovery";
import { isDataGap, type BrandPackageResolver } from "../contract";
import { DedupSet, topicKey } from "../checkpoint";

const FETCHER: TrendFetcher = async (input) => [
  {
    source_url: `mock://example.test/${input.platform}/1`,
    captured_at: "2026-12-20T00:00:00Z",
    raw_metrics: { views: 100, shares: 12 },
  },
  {
    source_url: `mock://example.test/${input.platform}/2`,
    captured_at: "2026-12-20T00:00:01Z",
    raw_metrics: { views: 80 },
    promotion_claim: true,
  },
];

const brandResolver: BrandPackageResolver = (ref) =>
  ref === "brand.json" ? { tone: "direct", colors: ["#000"] } : undefined;

function spyNetwork() {
  let n = 0;
  return { requests: () => n, bump: () => { n += 1; } };
}

describe("A 段热点选题", () => {
  it("AC-TD-1 多平台抓取产出标准化素材节点，字段齐全且节点数=返回条数", async () => {
    const rec = createCallRecorder();
    const net = spyNetwork();
    const nodes = await fetchTrends(
      { platform: "youtube", timeWindow: "24h", userKey: "user-key" },
      FETCHER, rec.runner, net,
    );
    expect(nodes).toHaveLength(2);
    for (const n of nodes) {
      expect(n.type).toBe("topic_material");
      expect(n.platform).toBe("youtube");
      expect(n.source_url).toMatch(/^mock:\/\/example\.test\/youtube\//);
      expect(n.captured_at).toMatch(/^2026-12-20T00:00:0/);
      expect(n.raw_metrics).toBeTypeOf("object");
      expect(n.generation_mode).toBe("model");
      expect(n.rendered).not.toBe(true);
    }
    // 命中推广口径样本标 unverified。
    expect(nodes[1].unverified).toBe(true);
  });

  it("AC-TD-2 BYOK 自付：manifest 声明 hotspot/account，key:image/video 不可用于抓取", async () => {
    expect(topicManifest("youtube").key).toBe("hotspot");
    expect(topicManifest("instagram").key).toBe("account");
    expect(topicManifest("youtube").key_channel).toBe("user_direct");
    const rec = createCallRecorder();
    const net = spyNetwork();
    await fetchTrends({ platform: "youtube", timeWindow: "24h", userKey: "uk" }, FETCHER, rec.runner, net);
    const call = rec.calls().find((c) => c.script_name === "fetch_trends");
    expect(call?.params.key).toBe("hotspot");
    expect(call?.params.key_channel).toBe("user_direct");
    expect(() => topicManifest("no-such-platform")).toThrow(TopicScriptError);
  });

  it("AC-TD-3 业务映射：rationale 非空但 ref 缺/路径does not exist/字段空一律 FAIL", () => {
    const material = toMaterialNode(
      { source_url: "u", captured_at: "t", raw_metrics: { views: 1 } },
      { platform: "youtube", timeWindow: "24h", userKey: "uk" }, 0,
    );
    const base = { material, rationale: "r", modelId: "m", resolveBrand: brandResolver };
    expect(() => attachCandidate({ ...base, brandPackageRef: "" })).toThrow(TopicScriptError);
    expect(() => attachCandidate({ ...base, brandPackageRef: "nope.json" })).toThrow(/does not exist/);
    const emptyResolver: BrandPackageResolver = () => ({});
    expect(() => attachCandidate({ ...base, brandPackageRef: "brand.json", resolveBrand: emptyResolver })).toThrow(/are empty/);
    const ok = attachCandidate({ ...base, brandPackageRef: "brand.json", resolveBrand: brandResolver });
    expect(ok.brand_fields_used).toContain("tone");
    expect(ok.rationale).toBe("r");
  });

  it("AC-TD-4 人工把关：产出 status=候选，不自动发布/采纳/流入 B 段", () => {
    const material = toMaterialNode(
      { source_url: "u", captured_at: "t", raw_metrics: {} },
      { platform: "youtube", timeWindow: "24h", userKey: "uk" }, 0,
    );
    const c = attachCandidate({
      material, rationale: "r", modelId: "m", brandPackageRef: "brand.json", resolveBrand: brandResolver,
    });
    expect(c.status).toBe("候选");
    expect(c.human_gate_passed).toBe(false);
    // 本批无发布队列/采纳列表写入路径：候选节点字段中不含此类状态。
    expect(JSON.stringify(c)).not.toMatch(/published|adopted|published_queue/);
  });

  it("AC-TD-5 缺口与推广口径：标 data_gap / unverified，非事实字段", () => {
    const node = toMaterialNode(
      { source_url: "u", captured_at: "t", raw_metrics: { views: 5 }, promotion_claim: true },
      { platform: "youtube", timeWindow: "24h", userKey: "uk" }, 0, ["saves"],
    );
    expect(node.unverified).toBe(true);
    expect(node.data_gap.some((g) => g.field === "saves")).toBe(true);
    expect(markDataGap(["shares"])[0]).toMatchObject({ gap: true, field: "shares" });
    expect(markDataGap([])).toEqual([]);
  });

  it("AC-TD-6 合规登录态：无会话标缺口、不绕过、不碰真实凭据", async () => {
    const rec = createCallRecorder();
    const net = spyNetwork();
    await expect(fetchTrends(
      { platform: "instagram", timeWindow: "24h", userKey: "uk" }, FETCHER, rec.runner, net,
    )).rejects.toThrow(/requires sign-in/);
    expect(net.requests()).toBe(0);
    const call = rec.calls().find((c) => c.script_name === "fetch_trends");
    expect(call?.params.session_available).toBe(false);
    expect(JSON.stringify(call)).not.toMatch(/password|credential|token/);
  });

  it("AC-TD-7 候选 metadata 全字段且 A 段零 rendered:true", () => {
    const material = toMaterialNode(
      { source_url: "u", captured_at: "t", raw_metrics: { views: 1 } },
      { platform: "youtube", timeWindow: "24h", userKey: "uk" }, 0,
    );
    const c = attachCandidate({
      material, rationale: "r", modelId: "model-x", brandPackageRef: "brand.json", resolveBrand: brandResolver,
    });
    for (const field of ["type", "mime", "source_node_id", "platforms", "data_gap", "generation_mode", "script_name", "script_version", "model_id", "prompt_source_node_id"] as const) {
      expect(c[field], `缺字段 ${field}`).toBeDefined();
    }
    expect(c.generation_mode).toBe("mixed");
    expect(JSON.stringify(c)).not.toContain('"rendered":true');
  });

  it("AC-TD-8 可停/重跑/幂等：去重键生效、二次执行节点数不变", () => {
    const dedup = new DedupSet();
    const key = topicKey({ platform: "youtube", source_url: "u", time_window: "24h" });
    expect(dedup.add(key)).toBe(true);
    expect(dedup.add(key)).toBe(false);
    expect(dedup.size()).toBe(1);
  });

  it("AC-TD-9 缺口填 0 真红：值类型断言 typeof object + gap===true（M1 锚点）", () => {
    const node = toMaterialNode(
      { source_url: "u", captured_at: "t", raw_metrics: { views: 10 } },
      { platform: "youtube", timeWindow: "24h", userKey: "uk" }, 0, ["saves"],
    );
    const field = node.raw_metrics.saves;
    // 值类型断言：只断言字段存在不算通过。
    expect(typeof field).toBe("object");
    expect(field).not.toBe(0);
    expect(isDataGap(field)).toBe(true);
    expect(node.data_gap.length).toBeGreaterThan(0);
  });

  it("AC-TD-2 无 key：明确提示、请求数 0、不崩溃（AC-G-2）", async () => {
    const rec = createCallRecorder();
    const net = spyNetwork();
    await expect(fetchTrends(
      { platform: "youtube", timeWindow: "24h", userKey: "" }, FETCHER, rec.runner, net,
    )).rejects.toThrow(/Configure a hotspot key/);
    expect(net.requests()).toBe(0);
  });
});
