// cv133-output-contract.test.ts — CV-133 core output contract, frontend half.
//
// Core (Rust) owns the contract + single-point settle clean; the frontend
// only passes the target platform/limit through draftSession -> bridge.
// Mock transport only; no real account/key/network.
import { describe, expect, it } from "vitest";
import {
  createDraftSession,
  tightestPlatformTarget,
  type DraftTransport,
} from "../src/lib/draftSession";

function harness() {
  const generateParams: Array<Record<string, unknown>> = [];
  let attempt = 0;
  const transport: DraftTransport = {
    generate: async (params) => {
      generateParams.push(params as Record<string, unknown>);
      attempt += 1;
      return { request_id: params.request_id, draft_id: "d-133", attempt_id: attempt };
    },
    progress: async () => ({ frames: [], terminal: "succeeded" }),
    status: async () => ({
      request_id: 1,
      draft_id: "d-133",
      attempt_id: attempt,
      status: "succeeded",
      text: "Clean copy only.",
      kept_chars: 16,
      queued_frames: 0,
      done: true,
    }),
    cancel: async () => ({ cancelled: true, kept_chars: 0, status: "cancelled" }),
  };
  return { transport, generateParams };
}

const settle = async (ms = 30) => new Promise<void>((r) => setTimeout(r, ms));

describe("CV-133 platform/limit pass-through", () => {
  it("tightest known limit wins across selected platforms", () => {
    expect(tightestPlatformTarget(["linkedin", "bluesky", "x"])).toEqual({
      platform: "x",
      charLimit: 280,
    });
    expect(tightestPlatformTarget(["bluesky"])).toEqual({ platform: "bluesky", charLimit: 300 });
    expect(tightestPlatformTarget(["somewhere-new"])).toEqual({ platform: "somewhere-new" });
    expect(tightestPlatformTarget([])).toEqual({});
    expect(tightestPlatformTarget(undefined)).toEqual({});
  });

  it("session forwards platform + char_limit to draft.generate", async () => {
    const { transport, generateParams } = harness();
    const session = createDraftSession({
      engine: "cli",
      engineId: "cli-1",
      oneLiner: "Day 1 building in public",
      ...tightestPlatformTarget(["linkedin", "bluesky"]),
      transport,
      pollIntervalMs: 5,
      nextRequestId: () => 13301,
    });
    await session.start();
    await settle();
    session.dispose();
    expect(generateParams).toHaveLength(1);
    expect(generateParams[0].platform).toBe("bluesky");
    expect(generateParams[0].char_limit).toBe(300);
    expect(session.snapshot().text).toBe("Clean copy only.");
  });

  it("workflow-shaped call (no persona, no frontend strip) still carries target", async () => {
    const { transport, generateParams } = harness();
    const session = createDraftSession({
      engine: "api",
      engineId: "api-1",
      oneLiner: "Workflow craft step",
      platform: "x",
      charLimit: 280,
      transport,
      pollIntervalMs: 5,
      nextRequestId: () => 13302,
    });
    await session.start();
    await settle();
    session.dispose();
    expect(generateParams[0]).not.toHaveProperty("persona");
    expect(generateParams[0].platform).toBe("x");
    expect(generateParams[0].char_limit).toBe(280);
  });

  it("no target selected: params stay byte-identical to pre-CV-133 shape", async () => {
    const { transport, generateParams } = harness();
    const session = createDraftSession({
      engine: "cli",
      engineId: "cli-1",
      oneLiner: "Plain post",
      transport,
      pollIntervalMs: 5,
      nextRequestId: () => 13303,
    });
    await session.start();
    await settle();
    session.dispose();
    expect(generateParams[0]).toEqual({
      engine: "cli",
      engine_id: "cli-1",
      one_liner: "Plain post",
      request_id: 13303,
    });
  });
});

describe("CV-133 random-click UX order (seeded)", () => {
  it("seeded random generate/cancel/retry clicks never crash and keep phase order sane", async () => {
    // Deterministic LCG so the click sequence is reproducible.
    let seed = 133_2027;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const { transport, generateParams } = harness();
    const phases: string[] = [];
    let req = 13400;
    const session = createDraftSession({
      engine: "cli",
      engineId: "cli-1",
      oneLiner: "Random click post",
      platform: "bluesky",
      charLimit: 300,
      transport,
      pollIntervalMs: 2,
      nextRequestId: () => ++req,
      onPhase: (phase) => phases.push(phase),
    });
    const actions = ["start", "cancel", "retry", "snapshot"] as const;
    for (let i = 0; i < 60; i++) {
      const action = actions[Math.floor(rand() * actions.length)];
      if (action === "start") await session.start();
      else if (action === "cancel") await session.cancel();
      else if (action === "retry") await session.retry();
      else session.snapshot();
      await settle(3);
    }
    await settle(40);
    session.dispose();
    // Every generate call carried the contract target, whatever the order.
    expect(generateParams.length).toBeGreaterThan(0);
    for (const params of generateParams) {
      expect(params.platform).toBe("bluesky");
      expect(params.char_limit).toBe(300);
    }
    // Phase order: a terminal phase is never followed by queued/waiting
    // without an intervening user action — recorded phases only move
    // forward within one attempt (queued -> waiting -> terminal).
    const rank: Record<string, number> = {
      idle: 0,
      queued: 1,
      waiting: 2,
      streaming: 3,
      succeeded: 4,
      cancelled: 4,
      failed: 4,
    };
    let lastRank = 0;
    for (const phase of phases) {
      const r = rank[phase] ?? 0;
      if (r < lastRank) {
        // Only a fresh attempt (queued) may reset the rank.
        expect(phase).toBe("queued");
      }
      lastRank = r;
    }
  });
});
