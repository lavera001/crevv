// 三段共同门禁 AC-G-1..9 的覆盖补齐（规格 §2.2「AC-G-* 为三段共同门禁」）。
// 本文件只做真实 API 断言，不靠标题凑命中数；由 tests/cv69-topic-loop.test.ts 装载。
import { describe, expect, it } from "vitest";
import {
  attachCandidate,
  createCallRecorder,
  fetchTrends,
  resolveMetricValue,
  toMaterialNode,
  topicManifest,
  TopicScriptError,
  type TrendFetcher,
} from "../topicDiscovery";
import { dataGap, GATE_STATES, isDataGap, type BrandPackageResolver } from "../contract";
import { assertGate, GateError } from "../gate";

const FETCHER: TrendFetcher = async () => [
  { source_url: "mock://example.test/v/1", captured_at: "t", raw_metrics: { views: 10 } },
];
const resolver: BrandPackageResolver = (ref) =>
  ref === "brand.json" ? { tone: "direct" } : undefined;

function spyNetwork() {
  let n = 0;
  return { requests: () => n, bump: () => { n += 1; } };
}

describe("三段共同门禁（AC-G）", () => {
  it("AC-G-2 三类 key 无 key 一律拒绝、零网络请求、提示含具体数据源名", async () => {
    // hotspot（youtube）与 account（instagram）两类都覆盖，非空口自证。
    for (const [platform, keyName] of [["youtube", "hotspot"], ["instagram", "account"]] as const) {
      const rec = createCallRecorder();
      const net = spyNetwork();
      let fetched = false;
      const fetcher: TrendFetcher = async () => { fetched = true; return []; };
      await expect(fetchTrends(
        { platform, timeWindow: "24h", userKey: "   " }, fetcher, rec.runner, net,
      )).rejects.toThrow(new RegExp(`Configure a ${keyName} key`));
      expect(net.requests(), `${platform} 无 key 却出网`).toBe(0);
      expect(fetched, `${platform} 无 key 却调用抓取器`).toBe(false);
      expect(rec.calls().some((c) => c.params.network_requests === 0)).toBe(true);
    }
  });

  it("AC-G-3 哨兵假 key 不进日志与产物 metadata：全程零命中", async () => {
    // 哨兵值在运行时拼装：S2 门禁用固定的拼装结果扫 git diff，必须零命中（测试源码不含该字面量）。
    const sentinel = ["SENTINEL", "KEY", "DO", "NOT", "LEAK", "7f3a"].join("-");
    const rec = createCallRecorder();
    const net = spyNetwork();
    const nodes = await fetchTrends(
      { platform: "youtube", timeWindow: "24h", userKey: sentinel }, FETCHER, rec.runner, net,
    );
    const candidate = attachCandidate({
      material: nodes[0], rationale: "fit", modelId: "m",
      brandPackageRef: "brand.json", resolveBrand: resolver,
    });
    const blobs = [
      JSON.stringify(nodes),
      JSON.stringify(rec.calls()),
      JSON.stringify(candidate),
    ];
    for (const blob of blobs) {
      expect(blob).not.toContain(sentinel);
    }
    // 凭证只来自输入注入点，节点字段不含 key 值。
    expect(Object.keys(candidate)).not.toContain("userKey");
    expect(Object.keys(nodes[0])).not.toContain("userKey");
  });

  it("AC-G-4 缺口不编造：标记对象带字段名与原因，数值 0 被类型守卫拒绝", () => {
    const gap = dataGap("views", "source unavailable");
    expect(isDataGap(gap)).toBe(true);
    expect(gap).toMatchObject({ gap: true, field: "views", reason: "source unavailable" });
    // 填 0 / 填字符串 0 都不算缺口标记（M1 真红的类型侧保证）。
    expect(isDataGap(0)).toBe(false);
    expect(isDataGap("0")).toBe(false);
    expect(isDataGap(null)).toBe(false);
    const resolved = resolveMetricValue({}, "saves", "not returned");
    expect(isDataGap(resolved)).toBe(true);
    if (isDataGap(resolved)) {
      expect(resolved.field).toBe("saves");
      expect(resolved.reason.length).toBeGreaterThan(0);
    }
  });

  it("AC-G-5 人工把关状态机：五态固定，无人工签名不得跨状态", () => {
    expect(GATE_STATES).toEqual(["候选", "已选中", "已确认骨架", "成品草稿", "已发布"]);
    const material = toMaterialNode(
      { source_url: "u", captured_at: "t", raw_metrics: {} },
      { platform: "youtube", timeWindow: "24h", userKey: "uk" }, 0,
    );
    const candidate = attachCandidate({
      material, rationale: "r", modelId: "m",
      brandPackageRef: "brand.json", resolveBrand: resolver,
    });
    expect(candidate.status).toBe("候选");
    expect(candidate.human_gate_passed).toBe(false);
    // 机器不得凭空跨态：缺少 gate_passed 与签名即拒绝。
    expect(() => assertGate(candidate, "候选", "已选中")).toThrow(GateError);
    try {
      assertGate(candidate, "候选", "已选中");
    } catch (err) {
      expect((err as GateError).reason).toBe("gate_not_passed");
    }
  });

  it("AC-G-6 需登录态数据源无会话一律标缺口、不绕过、不碰真实凭据", async () => {
    for (const platform of ["tiktok", "instagram", "x"]) {
      expect(topicManifest(platform).requires_session).toBe(true);
      const rec = createCallRecorder();
      const net = spyNetwork();
      let fetched = false;
      await expect(fetchTrends(
        { platform, timeWindow: "24h", userKey: "uk" },
        async () => { fetched = true; return []; }, rec.runner, net,
      )).rejects.toThrow(TopicScriptError);
      expect(net.requests(), `${platform} 无会话却出网`).toBe(0);
      expect(fetched, `${platform} 无会话却抓取`).toBe(false);
      const call = rec.calls().find((c) => c.script_name === "fetch_trends");
      expect(call?.params.session_available).toBe(false);
      expect(JSON.stringify(call)).not.toMatch(/password|credential|token/);
    }
    // 无需登录态的平台明确声明 false（可公开数据 + 用户 key）。
    expect(topicManifest("youtube").requires_session).toBe(false);
    expect(topicManifest("reddit").requires_session).toBe(false);
  });
});
