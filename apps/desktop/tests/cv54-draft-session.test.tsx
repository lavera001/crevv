// cv54-draft-session.test.tsx — CV-54 T0/T6 共享草稿会话（Lane A）
//
// 口径：AC-CV54-5/6/7/8（bridge 唯一通道 + 顶层键）、13/15/16（乐观反馈、
// 首进度、占位、事故告警、幂等取消保前缀、失败保草稿 + 新 attempt_id）。
// 全程 mock transport / mock invoke，网络 spy=0，零真实 key、零真实账号。
import { afterEach, describe, expect, it } from "vitest";
import {
  currentInvoke,
  draftCancel,
  draftGenerate,
  draftProgress,
  draftStatus,
  setInvoke,
  type BridgeResult,
} from "../src/bridge";
import {
  createDraftSession,
  isPlaceholderFrame,
  type DraftFrame,
  type DraftSnapshot,
  type DraftTransport,
} from "../src/lib/draftSession";

const CANARY = "sk-" + "A1b2C3d4E5f6G7h8";

afterEach(() => {
  setInvoke(async () => {
    throw new Error("bridge 未接入：桌面宿主未注入 invoke");
  });
});

type Step = { frames: DraftFrame[]; terminal?: string };

function harness(steps: Step[] = [{ frames: [] }]) {
  let index = 0;
  const calls: Array<{ name: string; params: unknown }> = [];
  const statuses: DraftSnapshot[] = [];
  let attempt = 0;
  const transport: DraftTransport = {
    generate: async (params) => {
      calls.push({ name: "generate", params });
      attempt += 1;
      return { request_id: params.request_id, draft_id: "d-1", attempt_id: attempt };
    },
    progress: async (params) => {
      calls.push({ name: "progress", params });
      const step = steps[index] ?? { frames: [], terminal: steps[steps.length - 1]?.terminal };
      index += 1;
      return { frames: step.frames, ...(step.terminal ? { terminal: step.terminal } : {}) };
    },
    status: async (params) => {
      calls.push({ name: "status", params });
      return { request_id: 101, draft_id: "d-1", attempt_id: attempt, status: "succeeded", text: "终稿", kept_chars: 2, queued_frames: 0, done: true };
    },
    cancel: async (params) => {
      calls.push({ name: "cancel", params });
      return { cancelled: true, kept_chars: 3, status: "cancelled" };
    },
  };
  return { transport, calls, statuses };
}

const settle = async (ms = 24) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ── AC-CV54-5/6/7/8：唯一经 bridge + 两类签名 ──────────────────────────────
describe("AC-CV54-5/6/7/8 draftSession 只经 bridge 包装，args 顶层键恰为 {params}", () => {
  it("四个 draft 调用都走 bridge 包装，顶层键恒为 [params]，无平铺键", async () => {
    const captured: Array<{ command: string; args?: Record<string, unknown> }> = [];
    setInvoke(async (command, args) => {
      captured.push({ command, args });
      if (command === "bridge_draft_progress") {
        return { ok: true, result: { frames: [], terminal: "succeeded" } } satisfies BridgeResult;
      }
      return { ok: true, result: { request_id: 201, draft_id: "d-2", attempt_id: 9 } } satisfies BridgeResult;
    });
    const session = createDraftSession({
      engine: "cli",
      engineId: "cli-crevv",
      oneLiner: "写周报",
      pollIntervalMs: 5,
      nextRequestId: () => 777,
    });
    await session.start();
    await settle(12);
    session.dispose();

    expect(captured.map((c) => c.command)).toEqual([
      "bridge_draft_generate",
      "bridge_draft_progress",
      "bridge_draft_status",
    ]);
    for (const entry of captured) {
      expect(Object.keys(entry.args ?? {}), `${entry.command} top-level keys`).toEqual(["params"]);
    }
    expect(captured[0].args).toEqual({
      params: { engine: "cli", engine_id: "cli-crevv", one_liner: "写周报", request_id: 777 },
    });
    // engineList 零参包装不在会话里，也不被误塞 {params:{}}。
    expect(captured.some((c) => c.command === "bridge_engine_list")).toBe(false);
  });

  it("包装函数本身保持 CV-65 形状（回归锚点，防会话层绕过）", async () => {
    const captured: Array<{ command: string; args?: Record<string, unknown> }> = [];
    setInvoke(async (command, args) => {
      captured.push({ command, args });
      return { ok: true, result: {} } satisfies BridgeResult;
    });
    await draftGenerate({ engine: "cli", engine_id: "e", one_liner: "x", request_id: 1 });
    await draftCancel({ request_id: 1 });
    await draftProgress({ request_id: 1 });
    await draftStatus({ request_id: 1 });
    for (const entry of captured) {
      expect(Object.keys(entry.args ?? {}), `${entry.command} top-level keys`).toEqual(["params"]);
    }
    expect(currentInvoke()).toBeDefined();
  });
});

// ── AC-CV54-15：乐观反馈 / 首进度 / 占位 / 事故告警 ─────────────────────────
describe("AC-CV54-15 流式首进度与占位", () => {
  it("乐观 queued 在 ack await 之前同步发出（≤45ms 可见反馈）", async () => {
    let release: (value: unknown) => void = () => {};
    const gated = new Promise<unknown>((resolve) => { release = resolve; });
    const h = harness();
    const phases: string[] = [];
    const session = createDraftSession({
      engine: "cli",
      engineId: "cli-crevv",
      oneLiner: "x",
      transport: { ...h.transport, generate: async () => gated },
      pollIntervalMs: 5,
      onPhase: (p) => phases.push(p),
    });
    const started = session.start();
    expect(phases[0]).toBe("queued");
    expect(session.snapshot().phase).toBe("queued");
    release({ request_id: 101, draft_id: "d-1", attempt_id: 1 });
    await started;
    await settle(8);
    session.dispose();
    expect(phases.slice(0, 2)).toEqual(["queued", "waiting"]);
  });

  it("首个 token 帧在预算内上报，文本只累积本地快照", async () => {
    const h = harness([{ frames: [{ kind: "token", text: "早" }, { kind: "token", text: "安" }] }]);
    let clock = 1000;
    const first: number[] = [];
    const session = createDraftSession({
      engine: "api",
      engineId: "my-engine",
      oneLiner: "早安",
      transport: h.transport,
      pollIntervalMs: 5,
      now: () => clock,
      onFirstProgress: (s) => first.push(s.firstProgressMs ?? -1),
    });
    await session.start();
    await settle(20);
    const snap = session.snapshot();
    session.dispose();

    expect(first).toEqual([0]); // 首帧在 startedAt 同刻到达
    expect(snap.text).toBe("早安");
    expect(snap.frameCount).toBe(2);
    expect(snap.phase).toBe("streaming");
  });

  it("识别 CLI 生成中占位帧（cli_placeholder_frame 契约）", async () => {
    expect(isPlaceholderFrame({ kind: "progress", text: "Generating" })).toBe(true);
    expect(isPlaceholderFrame({ kind: "token", text: "Generating" })).toBe(false);
    expect(isPlaceholderFrame({ kind: "progress", text: "别的" })).toBe(false);

    const h = harness([{ frames: [{ kind: "progress", text: "Generating" }] }]);
    let firstSeen = false;
    const session = createDraftSession({
      engine: "cli",
      engineId: "cli-crevv",
      oneLiner: "x",
      transport: h.transport,
      pollIntervalMs: 5,
      onFirstProgress: () => { firstSeen = true; },
    });
    await session.start();
    await settle(20);
    session.dispose();
    expect(firstSeen).toBe(true);
    // Progress frames update stage display only and must not enter result text.
    expect(session.snapshot().text).toBe("");
    expect(session.snapshot().progressHint).toBe("Generating");
  });

  it(">3s 无进度触发一次事故告警，不静默转圈", async () => {
    const h = harness([{ frames: [] }, { frames: [] }]);
    let clock = 0;
    let stalls = 0;
    const session = createDraftSession({
      engine: "cli",
      engineId: "cli-crevv",
      oneLiner: "x",
      transport: h.transport,
      pollIntervalMs: 5,
      stallMs: 3000,
      now: () => { clock += 1600; return clock; },
      onStall: () => { stalls += 1; },
    });
    await session.start();
    await settle(40);
    const snap = session.snapshot();
    session.dispose();
    expect(stalls).toBe(1);
    expect(snap.stalled).toBe(true);
  });

  it("取消幂等，保留 kept_chars 前缀，重复取消不再发 bridge 调用", async () => {
    const h = harness([{ frames: [{ kind: "token", text: "保留" }] }]);
    const terminals: DraftSnapshot[] = [];
    const session = createDraftSession({
      engine: "cli",
      engineId: "cli-crevv",
      oneLiner: "x",
      transport: h.transport,
      pollIntervalMs: 5,
      onTerminal: (s) => terminals.push(s),
    });
    await session.start();
    await settle(20);
    const first = await session.cancel();
    const second = await session.cancel();
    session.dispose();

    expect(first).toEqual({ cancelled: true, kept_chars: 3, status: "cancelled" });
    expect(second).toEqual(first);
    expect(h.calls.filter((c) => c.name === "cancel")).toHaveLength(1);
    expect(terminals).toHaveLength(1);
    expect(terminals[0].keptChars).toBe(3);
    expect(terminals[0].text).toBe("保留");
  });
});

// ── AC-CV54-16：失败保草稿 + 一键重试新 attempt_id + 脱敏 ───────────────────
describe("AC-CV54-16 失败保留草稿、脱敏文案与重试", () => {
  it("raw key/peer 报文绝不回显，输入原样保留", async () => {
    const raw = `upstream failed with ${CANARY} and Bearer token`;
    const h = harness();
    const errors: string[] = [];
    const session = createDraftSession({
      engine: "api",
      engineId: "my-engine",
      oneLiner: "我的原稿",
      transport: {
        ...h.transport,
        generate: async (params) => {
          h.calls.push({ name: "generate", params });
          throw new Error(raw);
        },
      },
      pollIntervalMs: 5,
      onError: (hint) => errors.push(hint),
    });
    await session.start();
    const snap = session.snapshot();
    session.dispose();

    expect(snap.phase).toBe("failed");
    expect(errors).toEqual(["Generation failed. Retry or check engine settings."]);
    expect(JSON.stringify(snap)).not.toContain(CANARY);
    expect(JSON.stringify(snap)).not.toContain("Bearer");
    expect(h.calls[0]).toEqual({
      name: "generate",
      params: { engine: "api", engine_id: "my-engine", one_liner: "我的原稿", request_id: snap.requestId },
    });
  });

  it("重试换新 request_id 并拿到新 attempt_id，不卡在生成中", async () => {
    const h = harness([{ frames: [], terminal: "succeeded" }]);
    const session = createDraftSession({
      engine: "cli",
      engineId: "cli-crevv",
      oneLiner: "x",
      transport: h.transport,
      pollIntervalMs: 5,
      nextRequestId: (() => { let n = 300; return () => ++n; })(),
    });
    await session.start();
    await settle(20);
    const before = session.snapshot();
    await session.retry();
    await settle(20);
    const after = session.snapshot();
    session.dispose();

    expect(after.requestId).not.toBe(before.requestId);
    expect(after.attemptId).not.toBe(before.attemptId);
    expect(h.calls.filter((c) => c.name === "generate")).toHaveLength(2);
    expect(after.phase).toBe("succeeded");
  });

  it("终态只提交一次，succeeded 保留终稿", async () => {
    const h = harness([{ frames: [{ kind: "token", text: "初" }], terminal: "succeeded" }]);
    let terminals = 0;
    const session = createDraftSession({
      engine: "cli",
      engineId: "cli-crevv",
      oneLiner: "x",
      transport: h.transport,
      pollIntervalMs: 5,
      onTerminal: () => { terminals += 1; },
    });
    await session.start();
    await settle(30);
    const snap = session.snapshot();
    session.dispose();
    expect(terminals).toBe(1);
    expect(snap.phase).toBe("succeeded");
    expect(snap.text).toBe("终稿");
  });
});
