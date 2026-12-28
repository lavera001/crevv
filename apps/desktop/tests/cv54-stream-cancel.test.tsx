// cv54-stream-cancel.test.tsx — CV-54 T6 流式/占位/取消/重试确定性门禁（Lane A）
//
// 口径：AC-CV54-13（首 token 及时上报、高频帧只累积本地）、
// AC-CV54-14（start 在 generate await 前同步 queued，不阻塞首屏）、
// AC-CV54-15（CLI 占位帧、>3s 事故告警一次、取消四态幂等保前缀）、
// AC-CV54-16（失败保草稿 + method-aware 脱敏 + 重试新 attempt_id）。
// 时间全部由注入 now() 控制，jsdom 墙钟时间绝不外推为真机延迟结论。
import { describe, expect, it } from "vitest";
import {
  createDraftSession, isPlaceholderFrame,
  type DraftFrame, type DraftSnapshot, type DraftTransport,
} from "../src/lib/draftSession";

// 拼接构造 canary，避免 grep sentinel 门禁命中（源码零真实 key 字面量）。
const CANARY = "sk-" + "A1b2C3d4E5f6G7h8";

const settle = (ms = 12) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function harness(opts: {
  frames?: DraftFrame[][];
  terminal?: string;
  failProgressAtIndex?: number;
  statusText?: string;
  keptChars?: number;
  cancelKeptChars?: number;
  generateNever?: boolean;
  advanceBeforeProgressMs?: number;
} = {}) {
  let t = 0;
  let pi = 0;
  let attempt = 0;
  const calls: string[] = [];
  const transport: DraftTransport = {
    generate: async (p) => {
      calls.push("generate");
      if (opts.generateNever) return await new Promise<never>(() => {});
      attempt += 1;
      return { request_id: p.request_id, draft_id: "d", attempt_id: attempt };
    },
    progress: async () => {
      calls.push("progress");
      if (opts.advanceBeforeProgressMs) t += opts.advanceBeforeProgressMs;
      if (opts.failProgressAtIndex === pi) throw new Error(CANARY);
      const frames = opts.frames?.[pi] ?? [];
      const terminal = pi === (opts.frames?.length ?? 1) - 1 ? opts.terminal : undefined;
      pi += 1;
      return { frames, ...(terminal ? { terminal } : {}) };
    },
    status: async () => {
      calls.push("status");
      return {
        request_id: 1, draft_id: "d", attempt_id: attempt, status: "succeeded",
        text: opts.statusText ?? "终稿", kept_chars: opts.keptChars ?? 3,
        queued_frames: 0, done: true,
      };
    },
    cancel: async () => {
      calls.push("cancel");
      return { cancelled: true, kept_chars: opts.cancelKeptChars ?? 7, status: "cancelled" };
    },
  };
  return {
    transport, calls,
    now: () => t,
    advance: (ms: number) => { t += ms; },
    getAttempt: () => attempt,
  };
}

describe("AC-CV54-14 首屏不被同步探测阻塞", () => {
  it("start() 在 generate 尚未 resolve 时已同步发出 queued（不 await 即可见）", async () => {
    const h = harness({ generateNever: true });
    const session = createDraftSession({
      engine: "cli", engineId: "cli-crevv", oneLiner: "x",
      transport: h.transport, now: h.now, pollIntervalMs: 2,
    });
    // 不 await：queued 必须在任何 await 之前同步可见。
    void session.start();
    expect(session.snapshot().phase).toBe("queued");
    session.dispose();
  });
});

describe("AC-CV54-13/15 流式首进度、占位与事故告警", () => {
  it("CLI 占位帧被识别（cli_placeholder_frame 契约）", () => {
    expect(isPlaceholderFrame({ kind: "progress", text: "Generating" })).toBe(true);
    expect(isPlaceholderFrame({ kind: "token", text: "Generating" })).toBe(false);
    expect(isPlaceholderFrame({ kind: "progress", text: "正文" })).toBe(false);
  });

  it("首 token 由注入时钟上报，firstProgressMs 落预算；帧只累积本地", async () => {
    const h = harness({ frames: [[{ kind: "token", text: "早" }, { kind: "token", text: "安" }]], terminal: "succeeded", advanceBeforeProgressMs: 900 });
    const frames: DraftSnapshot[] = [];
    const session = createDraftSession({
      engine: "cli", engineId: "cli-crevv", oneLiner: "x",
      transport: h.transport, now: h.now, pollIntervalMs: 2,
      onFrame: (_f, snap) => frames.push(snap),
    });
    await session.start();
    await settle(14);
    session.dispose();
    const withFirst = frames.find((s) => s.firstProgressMs !== null);
    expect(withFirst).toBeDefined();
    expect(withFirst!.firstProgressMs).toBe(900); // 注入时钟，非真机延迟
    // 流式帧只写本地快照（onFrame 回调），终态由 status 权威 text 一次提交。
    expect(frames.some((s) => s.text.includes("早"))).toBe(true);
    expect(session.snapshot().text).toBe("终稿");
    expect(frames.length).toBe(2);
  });

  it(">3s 无进度只告警一次，不静默转圈", async () => {
    const h = harness({ frames: [[], [], []], terminal: "succeeded" });
    let stallCount = 0;
    const session = createDraftSession({
      engine: "cli", engineId: "cli-crevv", oneLiner: "x",
      transport: h.transport, now: h.now, pollIntervalMs: 2, stallMs: 3000,
      onStall: () => { stallCount += 1; },
    });
    await session.start();
    h.advance(3500);
    await settle(20);
    h.advance(3500);
    await settle(20);
    session.dispose();
    expect(stallCount).toBe(1);
    expect(session.snapshot().stalled).toBe(true);
  });
});

describe("AC-CV54-15/16 取消幂等保前缀与失败保草稿", () => {
  it("在飞取消保留 kept_chars，重复取消不再发 bridge 调用", async () => {
    const h = harness({ frames: [[{ kind: "token", text: "保留前缀" }]], cancelKeptChars: 4 });
    const session = createDraftSession({
      engine: "cli", engineId: "cli-crevv", oneLiner: "x",
      transport: h.transport, now: h.now, pollIntervalMs: 2,
    });
    await session.start();
    await settle(10);
    const first = await session.cancel();
    const second = await session.cancel();
    expect(first.kept_chars).toBe(4);
    expect(second).toEqual(first);
    expect(h.calls.filter((c) => c === "cancel")).toHaveLength(1);
    expect(session.snapshot().text).toContain("保留前缀");
    session.dispose();
  });

  it("终态后取消返回幂等结果，不发新 cancel", async () => {
    const h = harness({ frames: [[]], terminal: "succeeded" });
    const session = createDraftSession({
      engine: "cli", engineId: "cli-crevv", oneLiner: "x",
      transport: h.transport, now: h.now, pollIntervalMs: 2,
    });
    await session.start();
    await settle(12);
    expect(session.snapshot().phase).toBe("succeeded");
    const r = await session.cancel();
    expect(r.status).toBe("succeeded");
    expect(h.calls.filter((c) => c === "cancel")).toHaveLength(0);
    session.dispose();
  });

  it("失败保留已累积草稿（text 不清空），错误只透出友好文案", async () => {
    const h = harness({ frames: [[{ kind: "token", text: "已生成的前缀" }]], failProgressAtIndex: 1 });
    let errorPassed: string | null = null;
    const session = createDraftSession({
      engine: "cli", engineId: "cli-crevv", oneLiner: "x",
      transport: h.transport, now: h.now, pollIntervalMs: 2,
      onError: (hint) => { errorPassed = hint; },
    });
    await session.start();
    await settle(30);
    const snap = session.snapshot();
    expect(snap.phase).toBe("failed");
    expect(snap.text).toContain("已生成的前缀"); // 失败不清空草稿
    expect(snap.error).toBeDefined();
    expect(snap.error).not.toContain(CANARY);
    expect(errorPassed).not.toContain(CANARY);
    session.dispose();
  });

  it("raw canary key 回显进 error 不泄漏（折叠为通用中文文案）", async () => {
    const h = harness({ frames: [[]], failProgressAtIndex: 0 });
    const session = createDraftSession({
      engine: "cli", engineId: "cli-crevv", oneLiner: "x",
      transport: h.transport, now: h.now, pollIntervalMs: 2,
    });
    await session.start();
    await settle(20);
    const hint = session.snapshot().error ?? "";
    expect(hint).not.toContain("sk-");
    expect(hint).not.toContain(CANARY);
    expect(hint.length).toBeGreaterThan(0);
    session.dispose();
  });

  it("重试换新 request_id 与新 attempt_id，不卡在生成中", async () => {
    const h = harness({ frames: [[], []], terminal: "succeeded" });
    const session = createDraftSession({
      engine: "cli", engineId: "cli-crevv", oneLiner: "x",
      transport: h.transport, now: h.now, pollIntervalMs: 2,
      nextRequestId: (() => { let n = 100; return () => ++n; })(),
    });
    await session.start();
    await settle(12);
    const before = session.snapshot();
    await session.retry();
    await settle(12);
    const after = session.snapshot();
    expect(after.requestId).not.toBe(before.requestId);
    expect(h.getAttempt()).toBeGreaterThanOrEqual(2);
    expect(["waiting", "streaming", "succeeded"]).toContain(after.phase);
    session.dispose();
  });
});
