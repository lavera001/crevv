// CV-70 · AC-LR-9 sentinel scanner + self-check (automatable part only).
//
// 真跑 A1–A7 未授权 → 本文件只做「哨兵扫描器 + 自检」，不冒充真跑记录
// （AC-LR-10）。真跑阶段按 §5.4 #7 把这些哨兵串注入 ledger/日志副本，
// 本扫描器负责判红。测试名以 AC-LR-9 开头，故不进 `-t 'AC-[VM]-[0-9]'`
// 元门禁，可独立跑：`npm test -- tests/cv70-lr-sentinel.test.ts`。

import { describe, expect, it } from "vitest";

/** Sentinel values are fake on purpose — never real credentials (AC-LR-9). */
export const SENTINEL_MODEL_ID = "sentinel-cv70-model-x";
export const SENTINEL_KEY = "sk-sentinelcv70xxxxxxxx";

export interface SentinelHit {
  file: string;
  line: number;
  token: "model_id" | "key" | "key_shape";
}

/** Scan labelled text copies (ledger.jsonl, app.log) for injected sentinels.
 * Also catches any sk-/AIza key-shaped value so a renamed sentinel cannot slip
 * through. Zero hits on clean copies; >0 hits means the acceptance run must FAIL. */
export function scanSentinelCopies(
  copies: Readonly<Record<string, string>>,
): SentinelHit[] {
  const hits: SentinelHit[] = [];
  for (const [file, text] of Object.entries(copies)) {
    text.split("\n").forEach((line: string, i: number) => {
      if (line.includes(SENTINEL_MODEL_ID)) {
        hits.push({ file, line: i + 1, token: "model_id" });
      }
      if (line.includes(SENTINEL_KEY)) {
        hits.push({ file, line: i + 1, token: "key" });
      }
      // Key-shaped values must never appear in a ledger/log copy.
      if (/sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{8,}/.test(line)) {
        hits.push({ file, line: i + 1, token: "key_shape" });
      }
    });
  }
  return hits;
}

const cleanCopies = {
  "ledger.copy.jsonl": [
    JSON.stringify({ call_id: "c1", model_id: "engine-model-a", status: "ok" }),
    JSON.stringify({ call_id: "c2", model_id: "engine-model-b", status: "failed" }),
  ].join("\n"),
  "app.copy.log": "[info] video_gen accepted call_id=c1\n[info] card_audit ok",
};

describe("CV-70 / AC-LR-9 · sentinel scanner + self-check", () => {
  it("AC-LR-9 scanner is clean on non-sentinel copies", () => {
    expect(scanSentinelCopies(cleanCopies)).toEqual([]);
  });

  it("AC-LR-9 scanner self-check rejects an injected sentinel key", () => {
    const copies = {
      ...cleanCopies,
      "app.copy.log": `leaked credential ${SENTINEL_KEY} here`,
    };
    const hits = scanSentinelCopies(copies);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.some((h) => h.token === "key")).toBe(true);
  });

  it("AC-LR-9 scanner rejects an injected sentinel model id in a ledger copy", () => {
    const copies = {
      ...cleanCopies,
      "ledger.copy.jsonl": JSON.stringify({ call_id: "c3", model_id: SENTINEL_MODEL_ID }),
    };
    const hits = scanSentinelCopies(copies);
    expect(hits.some((h) => h.token === "model_id")).toBe(true);
  });

  it("AC-LR-9 scanner catches a renamed key by shape, not just literal", () => {
    const copies = { "app.copy.log": "leaked sk-renamedbutstillvalid1234567" };
    expect(scanSentinelCopies(copies).some((h) => h.token === "key_shape")).toBe(true);
  });
});
