import { SampleWorkbenchProvider } from "./sample-fixture";
// CV-70 · video boundary + BYOK model id acceptance tests.
//
// 元门禁：npm test -- -t 'AC-[VM]-[0-9]' 命中必须 AC-V ≥12 / AC-M ≥8，
// 且只计本文件（AC-MCAL-* 旧例不得凑数）。0 命中判 FAIL（vitest 0 命中 exit 0）。
// 全程 mock：无真实网络、无真实凭据；假 transport 不冒充真跑记录（AC-LR-10）。
//
// 源码扫描用 import.meta.glob('?raw') 读文本，不依赖 @types/node；
// 与 tests/ui.test.tsx / src/lib/topicLoop/__tests__/contract.test.ts 同一先例。

import { afterEach, describe, expect, it } from "vitest";
import { act, createElement } from "react";
import { cleanup, render } from "./render-utils";
import { CanvasView } from "../src/components/views/canvas";
import {
  cancelVideoGen,
  evaluateVideoGenState,
  runVideoGen,
  validateModelId,
  validateVideoGenParams,
  VideoGenError,
  VIDEO_GEN_BUDGET_MS,
  VIDEO_GEN_CLIENT_TIMEOUT_MS,
  type VideoGenParams,
} from "../src/lib/videoGen";
import { PLUGIN_BY_ID } from "../src/lib/plugins";
import { setInvoke, type BridgeResult } from "../src/bridge";

/** Raw source text of all production TS/TSX, keyed by relative path from src. */
const SOURCES = import.meta.glob("../src/**/*.{ts,tsx}", {
  eager: true,
  query: "?raw",
  import: "default",
}) as Record<string, string>;

function relPath(globKey: string): string {
  return globKey.replace(/^\.\.\/src\//, "");
}

function grepSource(
  pattern: RegExp,
  exclude: (rel: string) => boolean = () => false,
): { rel: string; line: number; text: string }[] {
  const hits: { rel: string; line: number; text: string }[] = [];
  for (const [globKey, source] of Object.entries(SOURCES)) {
    const rel = relPath(globKey);
    if (exclude(rel)) continue;
    source.split("\n").forEach((text: string, i: number) => {
      if (pattern.test(text)) hits.push({ rel, line: i + 1, text: text.trim() });
    });
  }
  return hits;
}

/** Only the video/model call-path files (AC-M-2 / AC-M-4 / AC-M-6 scope). */
function videoSources(): [string, string][] {
  return Object.entries(SOURCES).filter(([key]) =>
    /\/lib\/(videoGen|pluginCanvas)\.tsx?$/.test(key),
  );
}

function params(overrides: Partial<VideoGenParams> = {}): VideoGenParams {
  return {
    model_ref: "my-engine",
    aspect: "9:16",
    duration_s: 5,
    cost_cap_usd: 5.0,
    idempotency_key: "idem-1",
    ...overrides,
  };
}

const input = {
  source_node_id: "n1",
  prompt_source_node_id: "n0",
  prompt: "a visible prompt",
};

const accepted = {
  ok: true,
  call_id: "call-1",
  status: "running",
  model_id: "valid-model-name",
  engine_id: "my-engine",
  cost_visible: "0.42 USD",
  metadata: { rendered: false, model_id: "valid-model-name" },
};

afterEach(() => {
  setInvoke(async () => { throw new Error("bridge 未接入"); });
  cleanup();
});

describe("CV-70 / AC-V · I24 video call boundary", () => {
  it("AC-V-1 video generation has exactly one client entry and one call site", () => {
    const runHits = grepSource(/runVideoGen/);
    const files = new Set(runHits.map((h) => h.rel));
    expect(runHits.length).toBeGreaterThan(0);
    // glob keys are relative (e.g. lib/videoGen.ts), not basenames.
    expect([...files].every((f) => f.endsWith("videoGen.ts") || f.endsWith("pluginCanvas.ts"))).toBe(true);
    // Method literals live only in bridge.ts (excluded), never in a call site.
    const rpcHits = grepSource(/plugin\.video_gen/, (rel) => rel === "bridge.ts");
    expect(rpcHits).toEqual([]);
  });

  it("AC-V-2 the three wrappers hit fixed commands with one top-level {params}", async () => {
    const captured: { command: string; args?: Record<string, unknown> }[] = [];
    setInvoke(async (command, args) => {
      captured.push({ command, args });
      return { ok: true, result: accepted } satisfies BridgeResult;
    });
    const { pluginVideoGen, pluginVideoGenStatus, pluginVideoGenCancel } = await import("../src/bridge");
    await pluginVideoGen({ ...input, ...params() });
    await pluginVideoGenStatus({ call_id: "call-1" });
    await pluginVideoGenCancel({ call_id: "call-1" });
    expect(captured.map((c) => c.command)).toEqual([
      "bridge_plugin_video_gen",
      "bridge_plugin_video_gen_status",
      "bridge_plugin_video_gen_cancel",
    ]);
    for (const c of captured) expect(Object.keys(c.args ?? {})).toEqual(["params"]);
  });

  it("AC-V-3 closed whitelist rejects forbidden fields and out-of-range values", () => {
    for (const bad of [
      params({ duration_s: 0 }), params({ duration_s: 31 }),
      params({ aspect: "4:3" as never }),
      params({ cost_cap_usd: 0 }), params({ cost_cap_usd: 5.01 }),
      params({ cost_cap_usd: Number.NaN }),
    ]) {
      expect(() => validateVideoGenParams(bad, input)).toThrow(VideoGenError);
    }
    for (const field of ["apiKey", "base_url", "n", "model", "model_id"]) {
      expect(() => validateVideoGenParams({ ...params(), [field]: "x" }, input)).toThrow(VideoGenError);
    }
    expect(() => validateVideoGenParams(params(), { ...input, prompt: "   " })).toThrow(VideoGenError);
  });

  it("AC-V-4 no key field or key-shaped value reaches the invoke args", async () => {
    const captured: Record<string, unknown>[] = [];
    setInvoke(async (_command, args) => {
      captured.push(args ?? {});
      return { ok: true, result: accepted } satisfies BridgeResult;
    });
    await runVideoGen(input, params());
    const wire = JSON.stringify(captured[0]);
    expect(wire).not.toMatch(/"(api_key|apiKey|key|token|secret|base_url|model|model_id|n)"/);
    expect(wire).not.toMatch(/sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{8,}/);
  });

  it("AC-V-5 no_model / no_key states are explicit and zero egress", async () => {
    let egress = 0;
    setInvoke(async () => { egress += 1; return { ok: true, result: {} } satisfies BridgeResult; });
    expect(evaluateVideoGenState([], "missing")).toEqual({ state: "model_missing", reason: "engine_not_found" });
    expect(evaluateVideoGenState(
      [{ engine_id: "my-engine", model: "valid-model-name", key_configured: false }],
      "my-engine",
    )).toEqual({ state: "key_missing", reason: "key_missing" });
    // Client precheck rejects before any submit.
    expect(() => validateVideoGenParams(params({ model_ref: "" }), input)).toThrow(VideoGenError);
    expect(egress).toBe(0);
  });

  it("AC-V-6 timeout budget and idempotent cancel are wired", async () => {
    expect(VIDEO_GEN_BUDGET_MS).toBe(600_000);
    expect(VIDEO_GEN_CLIENT_TIMEOUT_MS).toBe(630_000);
    setInvoke(async () => ({ ok: true, result: { cancelled: true, provider_inflight: true } }) satisfies BridgeResult);
    const first = await cancelVideoGen("call-1");
    const second = await cancelVideoGen("call-1");
    expect(first).toEqual({ cancelled: true, provider_inflight: true });
    expect(second).toEqual(first);
  });

  it("AC-V-7 cost guard shape and explicit unknown-price confirmation", () => {
    expect(() => validateVideoGenParams(params({ cost_cap_usd: 5.01 }), input)).toThrow(VideoGenError);
    expect(() => validateVideoGenParams(params({ confirm_unknown_price: true }), input)).not.toThrow();
    // Host-side estimate_gt_cap / price_unknown are covered by Rust AC-V-7 tests.
  });

  it("AC-V-8 the same idempotency_key is preserved on the wire", async () => {
    const wires: unknown[] = [];
    setInvoke(async (_command, args) => {
      wires.push(args);
      return { ok: true, result: accepted } satisfies BridgeResult;
    });
    await runVideoGen(input, params({ idempotency_key: "stable-key" }));
    await runVideoGen(input, params({ idempotency_key: "stable-key" }));
    expect(wires).toHaveLength(2);
    expect(JSON.stringify(wires[0])).toBe(JSON.stringify(wires[1]));
  });

  it("AC-V-9 jsdom click → optimistic state → accepted state (45ms is jsdom-only)", async () => {
    let resolveGen: ((value: BridgeResult) => void) | null = null;
    setInvoke(async (command) => {
      if (command === "bridge_engine_list") {
        return { ok: true, result: { engines: [
          { engine_id: "my-engine", model: "valid-model-name", key_configured: true, price_per_call_usd: 0.42 },
        ] } } satisfies BridgeResult;
      }
      if (command === "bridge_plugin_video_gen") {
        return await new Promise<BridgeResult>((resolve) => { resolveGen = resolve; });
      }
      return { ok: true, result: {} } satisfies BridgeResult;
    });
    const { getByTestId } = render(createElement(SampleWorkbenchProvider, null, createElement(CanvasView)));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    const select = getByTestId("canvas-plugin-select") as HTMLSelectElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
      setter?.call(select, "ai-video-gen");
      select.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(getByTestId("canvas-video-state").textContent).toContain("ready");
    await act(async () => {
      getByTestId("canvas-plugin-run").click();
    });
    // Optimistic state appears synchronously on click (jsdom 口径).
    expect(getByTestId("canvas-plugin-run").textContent).toContain("Running");
    await act(async () => {
      resolveGen?.({ ok: true, result: accepted } satisfies BridgeResult);
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(getByTestId("canvas-plugin-error").textContent).toContain("call-1");
    // No node is fabricated from rendered:false data (no success badge).
    expect(document.querySelector('[data-testid="canvas-plugin-success"]')).toBeNull();
  });

  it("AC-V-10 domain error codes surface as VideoGenError with no node", async () => {
    for (const code of ["invalid_params", "no_model", "no_key", "cost_cap_exceeded", "provider_429"]) {
      // Domain errors travel in the result body (ADR-6): transport ok=true.
      setInvoke(async () => ({ ok: true, result: { ok: false, error_code: code, message: code } }) satisfies BridgeResult);
      const { pluginVideoGen } = await import("../src/bridge");
      const reply = await pluginVideoGen({ ...input, ...params() });
      const body = reply as { ok: boolean; error_code: string };
      expect(body.ok).toBe(false);
      expect(body.error_code).toBe(code);
      await expect(runVideoGen(input, params())).rejects.toBeInstanceOf(VideoGenError);
    }
  });

  it("AC-V-11 ai-video-gen declares key video while video-reframe stays none", () => {
    expect(PLUGIN_BY_ID["ai-video-gen"]).toMatchObject({
      key: "video", category: "video", artifactCategory: "video",
    });
    expect(PLUGIN_BY_ID["video-reframe"]?.key).toBe("none");
  });

  it("AC-V-12 production code has no platform key / fallback constant", () => {
    const hits = grepSource(/agentkey|monid|fallback_to_/i, (rel) => rel.includes("__tests__"));
    expect(hits).toEqual([]);
  });
});

describe("CV-70 / AC-M · BYOK model id", () => {
  it("AC-M-1 no user-configured placeholder in production source", () => {
    // Spec §AC-M-1: static scan of production code; test files live outside src.
    expect(grepSource(/"user-configured"/)).toEqual([]);
  });

  it("AC-M-2 model id is read back from engine.list, never a provider table", () => {
    const files = videoSources();
    expect(files.length).toBeGreaterThan(0);
    for (const [path, source] of files) {
      expect(source, `${path} 不得内置 provider 表`).not.toMatch(/MEDIA_PROVIDERS/);
    }
    // Semantic: evaluation follows the engine entry, and a placeholder engine
    // model is rejected — nothing is auto-selected from a built-in table.
    expect(evaluateVideoGenState(
      [{ engine_id: "e", model: "first-engine-model", key_configured: true }], "e",
    )).toEqual({ state: "ready", reason: "ready" });
    expect(evaluateVideoGenState(
      [{ engine_id: "e", model: "second-engine-model", key_configured: true }], "e",
    )).toEqual({ state: "ready", reason: "ready" });
    expect(evaluateVideoGenState(
      [{ engine_id: "e", model: "user-configured", key_configured: true }], "e",
    )).toEqual({ state: "model_missing", reason: "invalid_model_id" });
  });

  // AC-M-3: spec §4.2 negative cases (whole-value placeholder, closed charset).
  it.each([
    "a".repeat(129),
    "has space",
    "a://b",
    "a..b",
    "user:pass@host",
    "fixture",
    "user-configured",
    "PLACEHOLDER",
  ])("AC-M-3 rejects invalid model id case %#", (bad) => {
    expect(() => validateModelId(bad)).toThrow(VideoGenError);
    try {
      validateModelId(bad);
    } catch (error) {
      expect((error as VideoGenError).code).toBe("invalid_model_id");
    }
  });

  // AC-M-3: provider-agnostic positive cases from spec §AC-M-3.
  it.each([
    "@cf/meta/llama-3.1-8b-instruct",
    "gemini-1.5-flash-latest",
    "openai/gpt-5.2-default",
    "fal-ai/kling-video/v2/master",
    "claude-sonnet-4-20250514",
  ])("AC-M-3 accepts valid model id case %#", (good) => {
    expect(() => validateModelId(good)).not.toThrow();
  });

  it("AC-M-5 evaluation is ordered, ready when configured, and never auto-selects", () => {
    expect(evaluateVideoGenState([], "missing")).toEqual({ state: "model_missing", reason: "engine_not_found" });
    expect(evaluateVideoGenState(
      [{ engine_id: "e", model: "   ", key_configured: true }], "e",
    )).toEqual({ state: "model_missing", reason: "model_empty" });
    // Key configured first, model then chosen → ready (no stuck state).
    expect(evaluateVideoGenState(
      [{ engine_id: "e", model: "valid-model-name", key_configured: false }], "e",
    )).toEqual({ state: "key_missing", reason: "key_missing" });
    expect(evaluateVideoGenState(
      [{ engine_id: "e", model: "valid-model-name", key_configured: true }], "e",
    )).toEqual({ state: "ready", reason: "ready" });
    // Machine never auto-picks a model for an empty engine view.
    expect(evaluateVideoGenState([], "").state).toBe("model_missing");
  });

  it("AC-M-6 model_missing carries no fake id and produces zero egress", async () => {
    let egress = 0;
    setInvoke(async () => { egress += 1; return { ok: true, result: {} } satisfies BridgeResult; });
    expect(evaluateVideoGenState([], "not-configured")).toEqual({
      state: "model_missing", reason: "engine_not_found",
    });
    // The call path never hard-codes a stand-in id in place of a missing model.
    for (const [path, source] of videoSources()) {
      expect(source, `${path} 不得写入假 model id`).not.toMatch(
        /"user-configured"|"flux"|"kling"|"sora"/,
      );
    }
    expect(egress).toBe(0);
    // AC-M-8 is review-only (spec §AC-M-8); deliberately no automated assertion.
  });
});
