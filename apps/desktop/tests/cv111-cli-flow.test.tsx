import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { setInvoke, type BridgeResult, type EngineListRow } from "../src/bridge";
import { resetEnginesCacheForTests } from "../src/lib/engines";
import { resetDraftSyncForTests } from "../src/lib/draftSync";
import { createInitialWorkbenchData } from "../src/components/state/initial";
import { WorkbenchProvider, useWorkbenchData, useWorkbenchDispatch } from "../src/components/state/WorkbenchProvider";
import { HomeView } from "../src/components/views/home";
import { ProjectView } from "../src/components/views/project";
import { StudioView } from "../src/components/views/studio";
import { SettingsView } from "../src/components/views/settings";
import { cleanup, render } from "./render-utils";

const CLI_ROWS: EngineListRow[] = [
  { kind: "cli", engine_id: "cli-pi", cli_id: "pi", name: "Pi", installed: true, active: true },
  { kind: "cli", engine_id: "cli-opencode", cli_id: "opencode", name: "OpenCode", installed: true, active: false },
  { kind: "api", engine_id: "byok-openai", name: "OpenAI", model: "gpt-5", key_configured: true, active: false },
];

const flush = (ms = 40) => act(async () => { await new Promise<void>((r) => setTimeout(r, ms)); });

function StoreProbe({
  onData,
  onDispatch,
}: {
  onData: (d: ReturnType<typeof useWorkbenchData>) => void;
  onDispatch?: (fn: ReturnType<typeof useWorkbenchDispatch>) => void;
}) {
  onData(useWorkbenchData());
  const dispatch = useWorkbenchDispatch();
  onDispatch?.(dispatch);
  return null;
}

function setTextarea(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

function setInput(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

afterEach(() => {
  cleanup();
  resetEnginesCacheForTests();
  resetDraftSyncForTests();
  setInvoke(async () => { throw new Error("bridge not mocked"); });
  vi.useRealTimers();
});

describe("CV-111 CLI end-to-end flow fixes", () => {
  it("Quick Post binds succeeded draft to created project and appends AI reply message", async () => {
    let generateCalls = 0;
    let progressCalls = 0;
    let releaseDone: (() => void) | null = null;
    const doneGate = new Promise<void>((resolve) => { releaseDone = resolve; });

    setInvoke(async (command) => {
      if (command === "bridge_engine_list") {
        return { ok: true, result: { engines: CLI_ROWS } } satisfies BridgeResult;
      }
      if (command === "bridge_draft_generate") {
        generateCalls += 1;
        return { ok: true, result: { request_id: 1, draft_id: "d-cv111-quick", attempt_id: 1 } } satisfies BridgeResult;
      }
      if (command === "bridge_draft_progress") {
        progressCalls += 1;
        if (progressCalls === 1) {
          await doneGate;
        }
        return { ok: true, result: { frames: [], terminal: "succeeded" } } satisfies BridgeResult;
      }
      if (command === "bridge_draft_status") {
        return {
          ok: true,
          result: {
            request_id: 1,
            draft_id: "d-cv111-quick",
            attempt_id: 1,
            status: "succeeded",
            text: "Generated draft body from Pi",
            kept_chars: 28,
            queued_frames: 0,
            done: true,
          },
        } satisfies BridgeResult;
      }
      if (command === "bridge_draft_read") {
        return {
          ok: true,
          result: {
            draft_id: "d-cv111-quick",
            text: "Generated draft body from Pi",
            one_liner: "Write a quick launch note",
            status: "succeeded",
            form: "text",
            artifacts: [],
          },
        } satisfies BridgeResult;
      }
      return { ok: true, result: {} } satisfies BridgeResult;
    });

    const data = createInitialWorkbenchData();
    data.homeEngineId = "cli-pi";
    let latest = data;
    let dispatch!: ReturnType<typeof useWorkbenchDispatch>;
    const view = render(
      <WorkbenchProvider initialData={data}>
        <HomeView />
        <StoreProbe onData={(d) => { latest = d; }} onDispatch={(fn) => { dispatch = fn; }} />
      </WorkbenchProvider>,
    );
    await flush();

    await act(async () => {
      setTextarea(view.getByTestId("composer-input") as HTMLTextAreaElement, "Write a quick launch note");
    });
    await act(async () => {
      view.getByTestId("homeSendBtn").click();
    });
    await flush();

    expect(generateCalls).toBe(1);
    const createdPrj = latest.projects[0];
    expect(createdPrj).toBeTruthy();

    // Switch active project before generation completes to verify no cross-project mis-binding.
    await act(async () => {
      dispatch({ type: "project/switch", projectId: "prj-other" });
    });

    await act(async () => {
      releaseDone?.();
    });
    await flush(180);

    const bound = latest.studioByProject[createdPrj.id];
    expect(bound?.draftId).toBe("d-cv111-quick");
    expect(bound?.body).toBe("Generated draft body from Pi");
    expect(latest.studioByProject["prj-other"]?.draftId).not.toBe("d-cv111-quick");

    const prjThread = latest.chatThreads.find((t) => t.id === createdPrj.threadId);
    const aiReply = prjThread?.messages.find((m) => m.role === "ai" && m.draftId === "d-cv111-quick");
    expect(aiReply?.text).toBe("Generated draft body from Pi");
  });

  it("Start New Project also invokes draft.generate and writes the result to the project", async () => {
    let generateCalls = 0;
    setInvoke(async (command) => {
      if (command === "bridge_engine_list") {
        return { ok: true, result: { engines: CLI_ROWS } } satisfies BridgeResult;
      }
      if (command === "bridge_draft_generate") {
        generateCalls += 1;
        return { ok: true, result: { request_id: 2, draft_id: "d-cv111-prj", attempt_id: 1 } } satisfies BridgeResult;
      }
      if (command === "bridge_draft_progress") {
        return { ok: true, result: { frames: [], terminal: "succeeded" } } satisfies BridgeResult;
      }
      if (command === "bridge_draft_status") {
        return {
          ok: true,
          result: {
            request_id: 2,
            draft_id: "d-cv111-prj",
            attempt_id: 1,
            status: "succeeded",
            text: "Project draft generated by Pi",
            kept_chars: 29,
            queued_frames: 0,
            done: true,
          },
        } satisfies BridgeResult;
      }
      if (command === "bridge_draft_read") {
        return {
          ok: true,
          result: {
            draft_id: "d-cv111-prj",
            text: "Project draft generated by Pi",
            one_liner: "Autumn campaign kickoff",
            status: "succeeded",
            form: "text",
            artifacts: [],
          },
        } satisfies BridgeResult;
      }
      return { ok: true, result: {} } satisfies BridgeResult;
    });

    const data = createInitialWorkbenchData();
    data.homeEngineId = "cli-pi";
    let latest = data;
    const view = render(
      <WorkbenchProvider initialData={data}>
        <HomeView />
        <StoreProbe onData={(d) => { latest = d; }} />
      </WorkbenchProvider>,
    );
    await flush();

    await act(async () => {
      view.getByTestId("homeIntentProject").click();
    });
    await act(async () => {
      setTextarea(view.getByTestId("composer-input") as HTMLTextAreaElement, "Autumn campaign kickoff");
    });
    await act(async () => {
      view.getByTestId("homeSendBtn").click();
    });
    await flush(180);

    expect(generateCalls).toBe(1);
    const createdPrj = latest.projects[0];
    expect(latest.studioByProject[createdPrj.id]?.draftId).toBe("d-cv111-prj");
    expect(latest.studioByProject[createdPrj.id]?.body).toBe("Project draft generated by Pi");
    const prjThread = latest.chatThreads.find((t) => t.id === createdPrj.threadId);
    expect(prjThread?.messages.some((m) => m.role === "ai" && m.text === "Project draft generated by Pi")).toBe(true);
  });

  it("ProjectView shows Retry, Open execution settings, and cancelled status", async () => {
    let generateCalls = 0;
    setInvoke(async (command) => {
      if (command === "bridge_engine_list") {
        return { ok: true, result: { engines: CLI_ROWS } } satisfies BridgeResult;
      }
      if (command === "bridge_draft_generate") {
        generateCalls += 1;
        return { ok: true, result: { request_id: 3, draft_id: "d-retry-1", attempt_id: 1 } } satisfies BridgeResult;
      }
      if (command === "bridge_draft_progress") {
        return { ok: true, result: { frames: [], terminal: "succeeded" } } satisfies BridgeResult;
      }
      if (command === "bridge_draft_status") {
        return {
          ok: true,
          result: {
            request_id: 3,
            draft_id: "d-retry-1",
            attempt_id: 1,
            status: "succeeded",
            text: "Recovered after retry",
            kept_chars: 21,
            queued_frames: 0,
            done: true,
          },
        } satisfies BridgeResult;
      }
      if (command === "bridge_draft_read") {
        return {
          ok: true,
          result: {
            draft_id: "d-retry-1",
            text: "Recovered after retry",
            one_liner: "Write outline",
            status: "succeeded",
            form: "text",
            artifacts: [],
          },
        } satisfies BridgeResult;
      }
      return { ok: true, result: {} } satisfies BridgeResult;
    });

    const data = createInitialWorkbenchData();
    data.homeEngineId = "cli-pi";
    data.activeProjectId = "prj-test";
    data.projects = [
      {
        id: "prj-test",
        name: "Retry Test",
        threadId: "th-retry",
        workspaceId: data.activeWorkspaceId,
        personaId: data.activePersonaId,
        brief: "Test brief",
        icon: "folder",
        updated: "Just now",
        boardId: data.canvas.boards[0]?.id ?? "brd-1",
        habit: "write",
      },
    ];
    data.chatThreads = [
      {
        id: "th-retry",
        workspaceId: data.activeWorkspaceId,
        title: "Retry Test",
        updated: "Just now",
        messages: [
          {
            id: "m-fail",
            role: "user",
            text: "Write outline",
            genStatus: "failed",
            genError: "Antigravity is not signed in.",
          },
          {
            id: "m-cancel",
            role: "user",
            text: "Draft intro",
            genStatus: "cancelled",
          },
        ],
      },
    ];

    let latest = data;
    const view = render(
      <WorkbenchProvider initialData={data}>
        <ProjectView />
        <StoreProbe onData={(d) => { latest = d; }} />
      </WorkbenchProvider>,
    );
    await flush();

    expect(view.getByTestId("copilot-msg-error-m-fail").textContent).toContain("Antigravity is not signed in.");
    expect(view.getByTestId("copilot-msg-retry-m-fail")).toBeTruthy();
    expect(view.getByTestId("copilot-msg-settings-m-fail")).toBeTruthy();
    expect(view.getByTestId("copilot-msg-cancelled-m-cancel").textContent).toContain("Generation stopped.");

    await act(async () => {
      view.getByTestId("copilot-msg-retry-m-fail").click();
    });
    await flush(180);

    expect(generateCalls).toBe(1);
    const updatedThread = latest.chatThreads.find((t) => t.id === "th-retry");
    expect(updatedThread?.messages.find((m) => m.id === "m-fail")?.genStatus).toBe("succeeded");
    expect(updatedThread?.messages.find((m) => m.id === "m-fail")?.genError).toBeUndefined();
    expect(updatedThread?.messages.some((m) => m.role === "ai" && m.text === "Recovered after retry")).toBe(true);
  });

  it("StudioView persists engine.set_active only when switching to a Local CLI", async () => {
    const setActiveCalls: string[] = [];
    setInvoke(async (command, args) => {
      if (command === "bridge_engine_list") {
        return { ok: true, result: { engines: CLI_ROWS } } satisfies BridgeResult;
      }
      if (command === "bridge_engine_set_active") {
        const params = (args as { params?: { engine_id?: string }; engine_id?: string } | undefined)?.params ?? (args as { engine_id?: string } | undefined);
        const id = String(params?.engine_id ?? "");
        setActiveCalls.push(id);
        return { ok: true, result: { active: id } } satisfies BridgeResult;
      }
      return { ok: true, result: {} } satisfies BridgeResult;
    });

    const data = createInitialWorkbenchData();
    data.homeEngineId = "cli-pi";
    const view = render(
      <WorkbenchProvider initialData={data}>
        <StudioView />
      </WorkbenchProvider>,
    );
    await flush();

    const select = view.getByTestId("studioEngineSelect") as HTMLSelectElement;
    await act(async () => {
      select.value = "cli-opencode";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    expect(setActiveCalls).toEqual(["cli-opencode"]);

    await act(async () => {
      select.value = "byok-openai";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    expect(setActiveCalls).toEqual(["cli-opencode"]);
  });

  it("SettingsView labels CLI console as preview-only and shows rescanMessage in log", async () => {
    setInvoke(async (command) => {
      if (command === "bridge_engine_list") {
        return { ok: true, result: { engines: CLI_ROWS } } satisfies BridgeResult;
      }
      return { ok: true, result: {} } satisfies BridgeResult;
    });

    const data = createInitialWorkbenchData();
    const view = render(
      <WorkbenchProvider initialData={data}>
        <SettingsView />
      </WorkbenchProvider>,
    );
    await flush();

    expect(view.getByTestId("setCliConsoleNote").textContent).toContain("does not execute shell commands");
    const input = view.getByTestId("setCliCmdInput") as HTMLInputElement;
    await act(async () => {
      setInput(input, "crevv status");
    });
    await act(async () => {
      view.getByTestId("setCliRunBtn").click();
    });
    await flush();
    expect(view.getByTestId("setCliConsoleStatus").textContent).toContain("ran: crevv status");
  });
});
