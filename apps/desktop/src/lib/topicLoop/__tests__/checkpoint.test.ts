// T3 checkpoint / 去重逐条可失败断言（AC-TD-8 / AC-VT-9 / AC-PV-10）。
import { describe, expect, it } from "vitest";
import {
  CheckpointStore,
  DedupSet,
  contentHash,
  hashContent,
  premiumKey,
  stableStringify,
  teardownKey,
  topicKey,
} from "../checkpoint";

describe("T3 checkpoint 与幂等去重", () => {
  it("AC-TD-8 A 段去重键 platform+source_url+时间窗：二次执行节点数不变、哈希不变", () => {
    const store = new CheckpointStore();
    const dedup = new DedupSet();
    const material = {
      platform: "youtube", source_url: "mock://example.test/v/1", time_window: "24h",
      raw_metrics: { views: 100 }, captured_at: "2026-12-20T00:00:00Z",
    };
    const key = topicKey({ platform: material.platform, source_url: material.source_url, time_window: material.time_window });
    const first = store.upsert(key, material, "t1");
    const firstAdded = dedup.add(key);
    // 二次抓取：同一输入。
    const second = store.upsert(key, material, "t2");
    const secondAdded = dedup.add(key);
    expect(first.created).toBe(true);
    expect(firstAdded).toBe(true);
    expect(second.created).toBe(false);
    expect(secondAdded).toBe(false);
    expect(second.record.node_hash).toBe(first.record.node_hash);
    expect(second.record.created_at).toBe("t1"); // 未覆盖原 checkpoint
    expect(dedup.size()).toBe(1);
    expect(store.size()).toBe(1);
    // 上游已确认节点重跑零改动断言。
    expect(() => store.assertUnchanged(key, material)).not.toThrow();
    expect(() => store.assertUnchanged(key, { ...material, raw_metrics: { views: 999 } })).toThrow(/was modified/);
    // 不同平台是不同节点。
    const otherKey = topicKey({ platform: "reddit", source_url: material.source_url, time_window: "24h" });
    expect(dedup.add(otherKey)).toBe(true);
    expect(dedup.size()).toBe(2);
  });

  it("AC-VT-9 B 段去重键 source_node_id+artifact_type 覆盖四类产物", () => {
    const dedup = new DedupSet();
    const types = ["schema", "pattern_review", "recommendation", "qmn_check"] as const;
    const keys = types.map((artifact_type) => teardownKey({ source_node_id: "n1", artifact_type }));
    expect(new Set(keys).size).toBe(4);
    keys.forEach((k) => expect(dedup.add(k)).toBe(true));
    keys.forEach((k) => expect(dedup.add(k)).toBe(false));
    expect(dedup.size()).toBe(4);
    // 同类型不同原帖是新节点。
    expect(dedup.add(teardownKey({ source_node_id: "n2", artifact_type: "schema" }))).toBe(true);
    // 二次拆解 schema 哈希不变、pattern_review 零改动。
    const store = new CheckpointStore();
    const schema = { source_node_id: "n1", hook: "h", structure: "s", pacing: "p", layout: "l" };
    const patternReview = { source_node_id: "n1", patterns: ["p1"], stop_doing: ["s1"] };
    const s1 = store.upsert(keys[0], schema, "t1");
    const p1 = store.upsert(keys[1], patternReview, "t1");
    const s2 = store.upsert(keys[0], schema, "t2");
    expect(s2.record.node_hash).toBe(s1.record.node_hash);
    expect(store.upsert(keys[1], patternReview, "t2").created).toBe(false);
    expect(store.get(keys[1])?.node_hash).toBe(p1.record.node_hash);
  });

  it("AC-PV-10 C 段去重键 schema_node_id+页/镜号：只补失败页、已完成 PNG 哈希不变", () => {
    const store = new CheckpointStore();
    const dedup = new DedupSet();
    const units = ["page-1", "page-2", "shot-1"];
    const pngFor = (unit: string) => ({ schema_node_id: "s1", unit, bytes: `png-${unit}` });
    const keys = units.map((unit) => premiumKey({ schema_node_id: "s1", unit }));
    // 首轮：page-1/shot-1 成功，page-2 失败。
    const done = new Set(["page-1", "shot-1"]);
    for (const unit of done) {
      const k = premiumKey({ schema_node_id: "s1", unit });
      store.upsert(k, pngFor(unit), "t1");
      dedup.add(k);
    }
    const before = units.filter((u) => done.has(u)).map((u) => ({ u, hash: store.get(premiumKey({ schema_node_id: "s1", unit: u }))?.node_hash }));
    // 续跑：只补失败页。
    const resume = store.resume([...done], units);
    expect(resume.completed).toEqual(["page-1", "shot-1"]);
    expect(resume.pending).toEqual(["page-2"]);
    for (const unit of resume.pending) {
      const k = premiumKey({ schema_node_id: "s1", unit });
      store.upsert(k, pngFor(unit), "t2");
      dedup.add(k);
    }
    // 已完成页哈希不变、节点数 = 3（无重复）。
    for (const item of before) {
      expect(store.get(premiumKey({ schema_node_id: "s1", unit: item.u }))?.node_hash).toBe(item.hash);
    }
    expect(dedup.size()).toBe(3);
    // 二次同 schema 渲染字节一致：稳定 hash。
    expect(hashContent(pngFor("page-1"))).toBe(before[0].hash);
    expect(keys[0]).toBe("C|s1|page-1");
    expect(new Set(keys).size).toBe(3);
  });

  it("内容哈希确定性：键顺序无关、内容变更敏感", () => {
    expect(stableStringify({ b: 2, a: 1 })).toBe(stableStringify({ a: 1, b: 2 }));
    expect(hashContent({ b: 2, a: 1 })).toBe(hashContent({ a: 1, b: 2 }));
    expect(hashContent({ a: 1 })).not.toBe(hashContent({ a: 2 }));
    expect(contentHash("abc")).toMatch(/^fnv1a-[0-9a-f]{8}$/);
    expect(contentHash("abc")).toBe(contentHash("abc"));
  });
});
