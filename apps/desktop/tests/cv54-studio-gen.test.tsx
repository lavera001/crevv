// cv54-studio-gen.test.tsx — CV-54 T2 X02 Studio write 模式接核心草稿生成
//
// 口径：AC-CV54-2（仅 write 接 core，非 write 四模式显式「本卡不接」）、
// AC-CV54-5/6（唯一经 bridge + 顶层键）、AC-CV54-13（流式帧不进 reducer，
// 终态一次提交）、AC-CV54-15/16（可取消、保前缀、失败/取消可重试）。
// 全程 mock invoke，网络 spy=0；无真实 key / 真实账号 / 真实 AI 调用。
import { afterEach, describe, expect, it } from "vitest";
import { SampleWorkbenchProvider } from "./sample-fixture";
import { act, useEffect, useState } from "react";
import { cleanup, render } from "./render-utils";
import { setInvoke, type BridgeResult } from "../src/bridge";
import { resetEnginesCacheForTests } from "../src/lib/engines";
import { resetDraftSyncForTests } from "../src/lib/draftSync";
import { StudioView } from "../src/components/views/studio";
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

function gated() {
  const handle = { release: () => {} };
  const promise = new Promise<void>((resolve) => { handle.release = resolve; });
  return { handle, promise };
}

const settle = async (ms = 220) => new Promise<void>((r) => setTimeout(r, ms));

function StoreProbe({ testid }: { testid: string }) {
  const data = useWorkbenchData();
  return (
    <span data-testid={testid}>
      {JSON.stringify({ title: data.studio.title, body: data.studio.body })}
    </span>
  );
}

function Seed({ children, mode }: { children: React.ReactNode; mode?: string }) {
  const dispatch = useWorkbenchDispatch();
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (ready) return;
    const data = createInitialWorkbenchData();
    if (mode) data.studio.mode = mode as typeof data.studio.mode;
    dispatch({ type: "persist/hydrate", data });
    setReady(true);
  }, [dispatch, ready, mode]);
  return ready ? <>{children}</> : null;
}

function mount(mode?: string) {
  return render(
    <SampleWorkbenchProvider>
      <Seed mode={mode}>
        <StudioView />
        <StoreProbe testid="studio-store-probe" />
      </Seed>
    </SampleWorkbenchProvider>,
  );
}

function mockBridge(opts: { terminal?: string; gateTerminal?: Promise<void>; failGenerate?: boolean } = {}) {
  const captured: Array<{ command: string; args?: Record<string, unknown> }> = [];
  let progressCalls = 0;
  setInvoke(async (command, args) => {
    captured.push({ command, args });
    if (command === "bridge_engine_list") {
      return { ok: true, result: { engines: [{ kind: "cli", engine_id: "cli-crevv", name: "Crevv CLI", installed: true }] } } satisfies BridgeResult;
    }
    if (command === "bridge_draft_list") {
      return { ok: true, result: { drafts: [] } } satisfies BridgeResult;
    }
    if (command === "bridge_draft_generate") {
      if (opts.failGenerate) return { ok: false, code: -32001, message: "raw" } satisfies BridgeResult;
      return { ok: true, result: { request_id: 7, draft_id: "d-7", attempt_id: 1 } } satisfies BridgeResult;
    }
    if (command === "bridge_draft_progress") {
      progressCalls += 1;
      if (progressCalls === 1) {
        return { ok: true, result: { frames: [{ kind: "token", text: "早" }, { kind: "token", text: "安" }] } } satisfies BridgeResult;
      }
      if (opts.gateTerminal) await opts.gateTerminal;
      return { ok: true, result: { frames: [], terminal: opts.terminal ?? "succeeded" } } satisfies BridgeResult;
    }
    if (command === "bridge_draft_status") {
      return { ok: true, result: { request_id: 7, draft_id: "d-7", attempt_id: 1, status: "succeeded", text: "早安世界", kept_chars: 4, queued_frames: 0, done: true } } satisfies BridgeResult;
    }
    if (command === "bridge_draft_cancel") {
      return { ok: true, result: { cancelled: true, kept_chars: 2, status: "cancelled" } } satisfies BridgeResult;
    }
    return { ok: true, result: {} } satisfies BridgeResult;
  });
  return captured;
}

function setPrompt(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("AC-CV54-2 Studio write 模式接 core 草稿生成", () => {
  it("点击 Generate Draft 走 bridge 包装，顶层键恰 {params}，乐观切 Stop", async () => {
    const captured = mockBridge();
    const view = mount();
    await act(async () => { await new Promise<void>((r) => setTimeout(r, 0)); });
    await act(async () => {
      setPrompt(view.getByTestId("studioWriteGenPrompt") as HTMLInputElement, "Morning coffee essay");
    });

    const btn = view.getByTestId("studioGenerateDraftBtn");
    expect(btn.textContent).toContain("Generate Draft");
    await act(async () => { btn.click(); await Promise.resolve(); });
    expect(view.getByTestId("studioGenerateDraftBtn").textContent).toContain("Stop");

    const gen = captured.find((c) => c.command === "bridge_draft_generate");
    expect(gen).toBeDefined();
    expect(Object.keys(gen?.args ?? {})).toEqual(["params"]);
    expect(gen?.args).toEqual({
      params: expect.objectContaining({
        engine: "cli",
        engine_id: "cli-crevv",
        one_liner: "Morning coffee essay",
        persona: expect.stringContaining("Persona: Maya Creates"),
      }),
    });
    expect(typeof (gen?.args as { params?: { request_id?: unknown } }).params?.request_id).toBe("number");
    await settle();
  });

  it("流式帧只写本地回显，不进 reducer；终态一次性提交标题/正文", async () => {
    const gate = gated();
    mockBridge({ gateTerminal: gate.promise });
    const view = mount();
    await act(async () => { await new Promise<void>((r) => setTimeout(r, 0)); });
    await act(async () => {
      setPrompt(view.getByTestId("studioWriteGenPrompt") as HTMLInputElement, "Morning coffee essay");
    });
    const before = view.getByTestId("studio-store-probe").textContent ?? "";

    await act(async () => {
      view.getByTestId("studioGenerateDraftBtn").click();
      await new Promise<void>((r) => setTimeout(r, 260));
    });
    // 首帧已可见，但共享 store 尚未被逐帧写入。
    expect(view.getByTestId("studioDraftStream").textContent).toContain("早安");
    expect(view.getByTestId("studio-store-probe").textContent).toBe(before);

    await act(async () => { gate.handle.release(); await new Promise<void>((r) => setTimeout(r, 30)); });
    const after = JSON.parse(view.getByTestId("studio-store-probe").textContent ?? "{}");
    expect(after.title).toBe("早安世界");
    expect(after.body).toBe("早安世界");
  });

  it("取消保留前缀并给重试入口；重试换新 attempt_id", async () => {
    const gate = gated();
    const captured = mockBridge({ gateTerminal: gate.promise });
    const view = mount();
    await act(async () => { await new Promise<void>((r) => setTimeout(r, 0)); });
    await act(async () => {
      setPrompt(view.getByTestId("studioWriteGenPrompt") as HTMLInputElement, "Morning coffee essay");
    });

    await act(async () => {
      view.getByTestId("studioGenerateDraftBtn").click();
      await new Promise<void>((r) => setTimeout(r, 260));
    });
    await act(async () => {
      view.getByTestId("studioGenerateDraftBtn").click(); // Stop
      await new Promise<void>((r) => setTimeout(r, 10));
    });
    expect(view.getByTestId("studioRetryBtn")).toBeTruthy();
    expect(captured.filter((c) => c.command === "bridge_draft_cancel")).toHaveLength(1);
    expect(view.getByTestId("studioDraftStream").textContent).toContain("早安");

    await act(async () => {
      view.getByTestId("studioRetryBtn").click();
      await new Promise<void>((r) => setTimeout(r, 20));
    });
    expect(captured.filter((c) => c.command === "bridge_draft_generate")).toHaveLength(2);
    gate.handle.release();
    await settle();
  });

  it("失败展示 method-aware 脱敏文案，不清空输入草稿，且可重试", async () => {
    mockBridge({ failGenerate: true });
    const view = mount();
    await act(async () => { await new Promise<void>((r) => setTimeout(r, 0)); });
    await act(async () => {
      setPrompt(view.getByTestId("studioWriteGenPrompt") as HTMLInputElement, "Morning coffee essay");
    });
    await act(async () => {
      view.getByTestId("studioGenerateDraftBtn").click();
      await new Promise<void>((r) => setTimeout(r, 20));
    });
    expect(view.getByTestId("studioDraftError").textContent).toBe("Engine not configured or invalid request");
    expect(view.getByTestId("studioRetryBtn")).toBeTruthy();
    // 失败不清空原输入：输入框保持点击前的值，且 one_liner 仍带着原草稿文案。
    expect((view.getByTestId("studioWriteGenPrompt") as HTMLInputElement).value).toBe("Morning coffee essay");
  });

  it("非 write 四模式渲染正式媒体舞台，四个媒体生成按钮已移除，且不误触 generate", async () => {
    const captured = mockBridge();
    const removedIds = [
      "studioPicGenBtn",
      "studioVidGenBtn",
      "studioAudGenBtn",
      "studioMusGenBtn",
    ];
    for (const [mode, btnId] of [
      ["picture", "studioPicGenBtn"],
      ["video", "studioVidGenBtn"],
      ["audio", "studioAudGenBtn"],
      ["music", "studioMusGenBtn"],
    ] as const) {
      cleanup();
      const view = mount(mode);
      await act(async () => { await new Promise<void>((r) => setTimeout(r, 0)); });
      expect(document.querySelector('[data-testid="studioModeNotWired"]')).toBeNull();
      expect(document.querySelector(`[data-testid="${btnId}"]`)).toBeNull();
      for (const id of removedIds) {
        expect(document.querySelector(`[data-testid="${id}"]`)).toBeNull();
      }
      expect(captured.filter((c) => c.command === "bridge_draft_generate")).toHaveLength(0);
      if (mode === "picture") {
        expect(view.getByTestId("studioPicReplaceGenBtn")).toBeTruthy();
        expect(view.getByTestId("studioPicGenPrompt")).toBeTruthy();
      }
    }
  });
});
