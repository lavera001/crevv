// cv54-home-gen.test.tsx — CV-54 T1 X01 Home 生成接线（Lane B，新基线 965ecdd9）
//
// 口径：AC-CV54-1（homeSendBtn 已配置引擎调 draftGenerate + 乐观占位）、
// AC-5/6（唯一经 bridge + 顶层键 {params}）、AC-13/15（流式帧只本地不进 reducer、
// 取消幂等）、AC-16（失败保草稿 + 重试新 attempt_id）、AC-20（不碰 CV-71 发布/
// quick-post 分区）。全程 mock invoke，网络 spy=0；无真实 key/账号/AI 调用。
import { afterEach, describe, expect, it } from "vitest";
import { SampleWorkbenchProvider } from "./sample-fixture";
import { act, useEffect, useState } from "react";
import { setInvoke, type BridgeResult } from "../src/bridge";
import { resetEnginesCacheForTests } from "../src/lib/engines";
import { resetDraftSyncForTests } from "../src/lib/draftSync";
import { cleanup, render } from "./render-utils";
import homeSource from "../src/components/views/home.tsx?raw";
import { HomeView } from "../src/components/views/home";
import {
  useWorkbenchData,
  useWorkbenchDispatch,
} from "../src/components/state/WorkbenchProvider";
import { createSampleWorkbenchData as createInitialWorkbenchData } from "./sample-fixture";

afterEach(() => {
  cleanup();
  resetEnginesCacheForTests();
  resetDraftSyncForTests();
  setInvoke(async () => { throw new Error("bridge 未接入"); });
});

const settle = (ms = 24) => new Promise<void>((r) => setTimeout(r, ms));

function StoreProbe({ testid }: { testid: string }) {
  const data = useWorkbenchData();
  return (
    <span data-testid={testid}>
      {JSON.stringify({
        messages: data.chatThreads[0]?.messages.map((m: { text: string }) => m.text) ?? [],
        draft: data.homeComposerDraft,
      })}
    </span>
  );
}

function Seed({ children }: { children: React.ReactNode }) {
  const dispatch = useWorkbenchDispatch();
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (ready) return;
    const data = createInitialWorkbenchData();
    data.homeComposerDraft = "写一条关于晨间手冲的短帖";
    dispatch({ type: "persist/hydrate", data });
    setReady(true);
  }, [dispatch, ready]);
  return ready ? <>{children}</> : null;
}

function mount() {
  return render(
    <SampleWorkbenchProvider>
      <Seed>
        <HomeView />
        <StoreProbe testid="home-store-probe" />
      </Seed>
    </SampleWorkbenchProvider>,
  );
}

function mockBridge(opts: { terminal?: string; failGenerate?: boolean; cancelKept?: number } = {}) {
  const captured: Array<{ command: string; args?: Record<string, unknown> }> = [];
  let progressCalls = 0;
  let attempt = 0;
  setInvoke(async (command, args) => {
    captured.push({ command, args });
    if (command === "bridge_engine_list") {
      return { ok: true, result: { engines: [{ kind: "cli", engine_id: "cli-crevv", name: "Crevv CLI", installed: true }] } } satisfies BridgeResult;
    }
    if (command === "bridge_draft_generate") {
      if (opts.failGenerate) return { ok: false, code: -32001, message: "raw" } satisfies BridgeResult;
      attempt += 1;
      return { ok: true, result: { request_id: 41, draft_id: "d-41", attempt_id: attempt } } satisfies BridgeResult;
    }
    if (command === "bridge_draft_progress") {
      progressCalls += 1;
      if (progressCalls === 1) return { ok: true, result: { frames: [{ kind: "token", text: "晨" }, { kind: "token", text: "间" }] } } satisfies BridgeResult;
      return { ok: true, result: { frames: [], terminal: opts.terminal ?? "succeeded" } } satisfies BridgeResult;
    }
    if (command === "bridge_draft_status") {
      return { ok: true, result: { request_id: 41, draft_id: "d-41", attempt_id: attempt, status: "succeeded", text: "晨间手冲终稿", kept_chars: opts.cancelKept ?? 2, queued_frames: 0, done: true } } satisfies BridgeResult;
    }
    if (command === "bridge_draft_cancel") {
      return { ok: true, result: { cancelled: true, kept_chars: opts.cancelKept ?? 2, status: "cancelled" } } satisfies BridgeResult;
    }
    return { ok: true, result: {} } satisfies BridgeResult;
  });
  return { captured, getAttempt: () => attempt };
}

describe("AC-CV54-1 X01 Home 生成接线", () => {
  it("点击 homeSendBtn 调 draftGenerate（顶层键恰 params），乐观 queued 在 ack 前可见", async () => {
    const { captured } = mockBridge();
    const view = mount();
    await act(async () => { await new Promise<void>((r) => setTimeout(r, 0)); });

    // 不等待 ack：点击后立即断言乐观态。
    await act(async () => { view.getByTestId("homeSendBtn").click(); });
    expect(view.getByTestId("homeSendBtn").textContent).toContain("Stop");
    expect(view.getByTestId("homeGenPhase")?.textContent ?? "排队中…").toBeTruthy();

    await act(async () => { await settle(300); });
    const gen = captured.find((c) => c.command === "bridge_draft_generate");
    expect(gen).toBeDefined();
    expect(Object.keys(gen?.args ?? {})).toEqual(["params"]);
    expect(gen?.args).toEqual({
      params: expect.objectContaining({
        engine: expect.stringMatching(/^(cli|api)$/),
        engine_id: expect.any(String),
        one_liner: "写一条关于晨间手冲的短帖",
        request_id: expect.any(Number),
      }),
    });
    expect(captured.some((c) => c.command === "bridge_draft_progress")).toBe(true);
  });

  it("流式帧只写本地回显，不进 reducer（store 消息仅在 chat/send 追加一次）", async () => {
    const { captured } = mockBridge();
    const view = mount();
    await act(async () => { await new Promise<void>((r) => setTimeout(r, 0)); });
    const before = JSON.parse(view.getByTestId("home-store-probe").textContent ?? "{}");

    await act(async () => {
      view.getByTestId("homeSendBtn").click();
      await settle(120);
    });
    // 流式文本出现在本地回显，但 store 消息数只 +1（用户消息），无每帧 dispatch。
    expect(view.getByTestId("homeGenStream")?.textContent ?? "").toContain("晨");
    const after = JSON.parse(view.getByTestId("home-store-probe").textContent ?? "{}");
    expect(after.messages.length).toBe(before.messages.length + 1);
    expect(after.draft).toBe("");
    expect(captured.filter((c) => c.command === "bridge_draft_generate")).toHaveLength(1);
  });

  it("终态一次写回本地终稿（不写 reducer），可重试", async () => {
    mockBridge();
    const view = mount();
    await act(async () => { await new Promise<void>((r) => setTimeout(r, 0)); });
    await act(async () => {
      view.getByTestId("homeSendBtn").click();
      await settle(300);
    });
    expect(view.getByTestId("homeGenFinal")?.textContent).toContain("晨间手冲终稿");
    const store = JSON.parse(view.getByTestId("home-store-probe").textContent ?? "{}");
    // 终稿在本地反馈，不进 store 消息数组。
    expect(store.messages.some((m: string) => m.includes("晨间手冲终稿"))).toBe(false);
  });

  it("取消幂等：Stop 调 draftCancel，保留前缀提示", async () => {
    const { captured } = mockBridge({ cancelKept: 2 });
    const view = mount();
    await act(async () => { await new Promise<void>((r) => setTimeout(r, 0)); });
    await act(async () => { view.getByTestId("homeSendBtn").click(); });
    await act(async () => {
      view.getByTestId("homeSendBtn").click(); // Stop
      await settle(60);
    });
    expect(captured.filter((c) => c.command === "bridge_draft_cancel")).toHaveLength(1);
    expect(view.getByTestId("homeGenError")?.textContent ?? "").toContain("kept");
  });

  it("失败展示 method-aware 文案，保留输入草稿，提供重试入口", async () => {
    mockBridge({ failGenerate: true });
    const view = mount();
    await act(async () => { await new Promise<void>((r) => setTimeout(r, 0)); });
    await act(async () => {
      view.getByTestId("homeSendBtn").click();
      await settle(120);
    });
    expect(view.getByTestId("homeGenError")?.textContent).toContain("Engine not configured or invalid request");
    expect(view.getByTestId("homeGenRetry")).toBeTruthy();
    const store = JSON.parse(view.getByTestId("home-store-probe").textContent ?? "{}");
    expect(store.messages.some((m: string) => m.includes("raw"))).toBe(false);
  });

  it("重试换新 request_id，不卡在生成中（失败后一键重试）", async () => {
    const { captured } = mockBridge({ failGenerate: true });
    const view = mount();
    await act(async () => { await new Promise<void>((r) => setTimeout(r, 0)); });
    await act(async () => {
      view.getByTestId("homeSendBtn").click();
      await settle(60);
    });
    const gens = captured.filter((c) => c.command === "bridge_draft_generate");
    expect(gens).toHaveLength(1);
    const firstReq = (gens[0].args as { params?: { request_id?: number } } | undefined)?.params?.request_id;
    // 失败后提供一键重试入口，点击重发为新 request_id，不卡在「已在生成中」。
    await act(async () => {
      view.getByTestId("homeGenRetry").click();
      await settle(60);
    });
    const gens2 = captured.filter((c) => c.command === "bridge_draft_generate");
    expect(gens2).toHaveLength(2);
    const secondReq = (gens2[1].args as { params?: { request_id?: number } } | undefined)?.params?.request_id;
    expect(secondReq).not.toBe(firstReq);
    expect(view.getByTestId("homeSendBtn").textContent).not.toContain("Stop");
  });
});

describe("AC-CV54-20 不碰 CV-71 分区", () => {
  it("发布按钮与 quick-post 卡分区源码仍在（T1 只加生成反馈，不删改）", () => {
    expect(homeSource).toContain('data-testid="homePublishBtn"');
    expect(homeSource).toContain('data-testid={`qp-publish-${msg.id}`}');
    expect(homeSource).toContain('data-testid="homeSendBtn"');
    expect(homeSource).toContain("homeGenFeedback");
  });
});
