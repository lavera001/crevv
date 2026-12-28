// checkpoint / 内容哈希 / 幂等续跑 / 三段去重（规格 §3.4 / AC-TD-8 / AC-VT-9 / AC-PV-10）。
//
// 关键不变量：重跑从 checkpoint 起，上游已确认节点按内容哈希断言零改动；
// 同一输入重复执行不产生重复节点（去重键见 contract.ts）。
// 本批只落节点 metadata 的 resume_state，不接 localStorage（CV-52 热区，G1）。

import {
  type PremiumDedupKey,
  premiumDedupKey,
  teardownDedupKey,
  type TeardownDedupKey,
  topicDedupKey,
  type TopicDedupKey,
} from "./contract";

/** FNV-1a 32-bit：确定性内容哈希，无外部依赖、无随机性。 */
export function contentHash(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `fnv1a-${h.toString(16).padStart(8, "0")}`;
}

/** 稳定序列化：键排序，保证同一对象不同插入序得到同一 hash。 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(record[k])}`).join(",")}}`;
}

export function hashContent(value: unknown): string {
  return contentHash(stableStringify(value));
}

export interface CheckpointRecord {
  readonly key: string;
  readonly node_hash: string;
  readonly created_at: string;
}

/** 内存 checkpoint 存储；测试与单进程编排共用，不写盘（CV-52 热区）。 */
export class CheckpointStore {
  private readonly records = new Map<string, CheckpointRecord>();

  /** 已有相同 key 且内容哈希不变 → 返回既有记录，不新增节点。 */
  upsert(key: string, node: unknown, at = new Date().toISOString()): { record: CheckpointRecord; created: boolean } {
    const hash = hashContent(node);
    const existing = this.records.get(key);
    if (existing && existing.node_hash === hash) {
      return { record: existing, created: false };
    }
    if (existing && existing.node_hash !== hash) {
      // 内容变了：显式替换并记新 hash；上游已确认节点不该走到这里（编排层断言）。
      const record: CheckpointRecord = { key, node_hash: hash, created_at: at };
      this.records.set(key, record);
      return { record, created: true };
    }
    const record: CheckpointRecord = { key, node_hash: hash, created_at: at };
    this.records.set(key, record);
    return { record, created: true };
  }

  get(key: string): CheckpointRecord | undefined {
    return this.records.get(key);
  }

  has(key: string): boolean {
    return this.records.has(key);
  }

  size(): number {
    return this.records.size;
  }

  /** 上游已确认节点重跑零改动断言：内容 hash 必须与 checkpoint 记录一致。 */
  assertUnchanged(key: string, node: unknown): void {
    const record = this.records.get(key);
    if (!record) throw new Error(`[checkpoint] Checkpoint not found: ${key}`);
    const hash = hashContent(node);
    if (hash !== record.node_hash) {
      throw new Error(`[checkpoint] Confirmed upstream node was modified: ${key} (${record.node_hash} -> ${hash})`);
    }
  }

  /** 幂等续跑：只补未完成的 unit；已完成 unit 原样返回不改。 */
  resume(completedUnits: readonly string[], allUnits: readonly string[]): {
    completed: readonly string[];
    pending: readonly string[];
  } {
    const completedSet = new Set(completedUnits);
    return {
      completed: allUnits.filter((u) => completedSet.has(u)),
      pending: allUnits.filter((u) => !completedSet.has(u)),
    };
  }
}

// ── 三段去重键包装（类型安全，防拼错）───────────────────────────────────────
export function topicKey(k: TopicDedupKey): string { return topicDedupKey(k); }
export function teardownKey(k: TeardownDedupKey): string { return teardownDedupKey(k); }
export function premiumKey(k: PremiumDedupKey): string { return premiumDedupKey(k); }

/** 同一输入重复执行不产生重复节点：按去重键收集，重复返回 false。 */
export class DedupSet {
  private readonly seen = new Set<string>();

  add(key: string): boolean {
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    return true;
  }

  has(key: string): boolean {
    return this.seen.has(key);
  }

  size(): number {
    return this.seen.size;
  }
}
