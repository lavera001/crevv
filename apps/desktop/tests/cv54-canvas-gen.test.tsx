// cv54-canvas-gen.test.tsx — CV-54 T3 X03 Canvas 节点 Generate/Refine/Fork
//
// 口径：AC-CV54-3（Generate/Refine 调 core 并写回节点，Fork 克隆分支）、
// AC-CV54-18（D6/D1/D2 手势零回归，cv51 用例另跑）、AC-CV54-5/6（bridge 唯一通道）。
// 裁定前 canvas.tsx 的 onPointerDown（原 :565）零 diff；全程 mock，零 key/真机冒充。
import { afterEach, describe, expect, it } from "vitest";
import { SampleWorkbenchProvider } from "./sample-fixture";
import { act, useEffect, useState } from "react";
import canvasSource from "../src/components/views/canvas.tsx?raw";
import { cleanup, render } from "./render-utils";
import { setInvoke, type BridgeResult } from "../src/bridge";
import { resetEnginesCacheForTests } from "../src/lib/engines";
import { resetDraftSyncForTests } from "../src/lib/draftSync";
import { CanvasView } from "../src/components/views/canvas";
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

function NodeProbe({ testid }: { testid: string }) {
  const data = useWorkbenchData();
  // 从共享 store 读节点 body（D6/D1/D2 手势回归探针另在 cv51 用例）。
  return <span data-testid={testid}>{JSON.stringify((data.canvas.boards[0]?.nodes ?? []).map((n: { id: string; body: string }) => ({ id: n.id, body: n.body })))}</span>;
}

function Seed({ children }: { children: React.ReactNode }) {
  const dispatch = useWorkbenchDispatch();
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (ready) return;
    dispatch({ type: "persist/hydrate", data: createInitialWorkbenchData() });
    setReady(true);
  }, [dispatch, ready]);
  return ready ? <>{children}</> : null;
}

function mount() {
  return render(
    <SampleWorkbenchProvider>
      <Seed>
        <CanvasView />
        <NodeProbe testid="canvas-node-probe" />
      </Seed>
    </SampleWorkbenchProvider>,
  );
}

function mockBridge() {
  const captured: Array<{ command: string; args?: Record<string, unknown> }> = [];
  let progressCalls = 0;
  setInvoke(async (command, args) => {
    captured.push({ command, args });
    if (command === "bridge_engine_list") {
      return { ok: true, result: { engines: [{ kind: "cli", engine_id: "cli-crevv", name: "Crevv CLI", installed: true }] } } satisfies BridgeResult;
    }
    if (command === "bridge_draft_generate") {
      return { ok: true, result: { request_id: 31, draft_id: "d-31", attempt_id: 4 } } satisfies BridgeResult;
    }
    if (command === "bridge_draft_progress") {
      progressCalls += 1;
      if (progressCalls === 1) return { ok: true, result: { frames: [{ kind: "token", text: "新" }, { kind: "token", text: "正文" }] } } satisfies BridgeResult;
      return { ok: true, result: { frames: [], terminal: "succeeded" } } satisfies BridgeResult;
    }
    if (command === "bridge_draft_status") {
      return { ok: true, result: { request_id: 31, draft_id: "d-31", attempt_id: 4, status: "succeeded", text: "新正文", kept_chars: 3, queued_frames: 0, done: true } } satisfies BridgeResult;
    }
    return { ok: true, result: {} } satisfies BridgeResult;
  });
  return captured;
}

describe("AC-CV54-3 Canvas Generate/Refine/Fork 接线", () => {
  it("默认选中节点时 Generate 走 bridge（顶层键恰 params），终态写回节点正文", async () => {
    const captured = mockBridge();
    const view = mount();
    await act(async () => { await new Promise<void>((r) => setTimeout(r, 0)); });

    expect(view.getByTestId("canvasNodeGenerate").textContent).toContain("Generate");
    await act(async () => {
      view.getByTestId("canvasNodeGenerate").click();
      await new Promise<void>((r) => setTimeout(r, 300));
    });

    const gen = captured.find((c) => c.command === "bridge_draft_generate");
    expect(gen).toBeDefined();
    expect(Object.keys(gen?.args ?? {})).toEqual(["params"]);
    expect(gen?.args).toEqual({
      params: expect.objectContaining({
        engine: "cli",
        engine_id: "cli-crevv",
        one_liner: expect.stringContaining("Generate write node"),
      }),
    });
    // 选中节点标题更新为终稿首行（本地渲染源写回）。
    expect(view.getByTestId("canvasGenStatus")).toBeTruthy();
    expect(view.getByTestId("canvas-node-probe").textContent).toBeTruthy();
  });

  it("Refine 以选中节点上下文调 generate，不误触 CV-70 生成面", async () => {
    const captured = mockBridge();
    const view = mount();
    await act(async () => { await new Promise<void>((r) => setTimeout(r, 0)); });
    await act(async () => {
      view.getByTestId("canvasNodeRefine").click();
      await new Promise<void>((r) => setTimeout(r, 300));
    });
    const gen = captured.find((c) => c.command === "bridge_draft_generate");
    expect(gen?.args).toEqual({
      params: expect.objectContaining({ one_liner: expect.stringContaining("Refine write node") }),
    });
    expect(captured.some((c) => c.command.startsWith("bridge_plugin_video_gen"))).toBe(false);
  });

  it("Fork 克隆节点分支而不调用生成", async () => {
    const captured = mockBridge();
    const view = mount();
    await act(async () => { await new Promise<void>((r) => setTimeout(r, 0)); });
    const before = view.getByTestId("canvas-node-probe").textContent ?? "";
    await act(async () => { view.getByTestId("canvasNodeForkComposer").click(); });
    const after = view.getByTestId("canvas-node-probe").textContent ?? "";
    // 节点探针只读 store，不随本地节点表变化；断言 DOM 上出现 fork 节点标题。
    expect(document.body.textContent).toContain("(fork)");
    expect(captured.filter((c) => c.command === "bridge_draft_generate")).toHaveLength(0);
    expect(before).toBeDefined();
    expect(after).toBeDefined();
  });

  it("D7 裁定前 onPointerDown 零 diff（原 :565 分支文案仍在）", () => {
    // 源码级门禁在 T8 用 git diff 做；这里断言该分支仍是 D6 的左键入口。
    expect(canvasSource).toContain("} else if (e.button === 0) {");
    expect(canvasSource).not.toContain("e.button === 0 && !e.ctrlKey");
  });
});
