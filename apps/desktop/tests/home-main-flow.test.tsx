import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { setInvoke, type BridgeResult, type EngineListRow } from "../src/bridge";
import { createDraftSession } from "../src/lib/draftSession";
import { resetEnginesCacheForTests, selectActiveEngine } from "../src/lib/engines";
import { resetDraftSyncForTests } from "../src/lib/draftSync";
import { createInitialWorkbenchData } from "../src/components/state/initial";
import { WorkbenchProvider, useWorkbenchData } from "../src/components/state/WorkbenchProvider";
import { HomeView } from "../src/components/views/home";
import { ProjectView } from "../src/components/views/project";
import { cleanup, render } from "./render-utils";

const CLI_ROWS: EngineListRow[] = [
  { kind: "cli", engine_id: "cli-pi", cli_id: "pi", name: "Pi", installed: true, active: false },
  { kind: "cli", engine_id: "cli-antigravity", cli_id: "antigravity", name: "Antigravity", installed: true, active: false },
  { kind: "cli", engine_id: "cli-opencode", cli_id: "opencode", name: "OpenCode", installed: true, active: false },
];

const flush = () => act(async () => { await new Promise<void>((r) => setTimeout(r, 20)); });

function StoreInspector({ onData }: { onData: (d: ReturnType<typeof useWorkbenchData>) => void }) {
  onData(useWorkbenchData());
  return null;
}

function setTextarea(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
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

describe("Home main flow regression", () => {
  it("defaults homeEngineId to empty and never falls back to cli-crevv or first Pi", () => {
    const initial = createInitialWorkbenchData();
    expect(initial.homeEngineId).toBe("");
    expect(selectActiveEngine(CLI_ROWS, "cli-crevv")).toBeNull();
    expect(selectActiveEngine(CLI_ROWS, "")).toBeNull();
    expect(selectActiveEngine(CLI_ROWS, "cli-opencode")?.engine_id).toBe("cli-opencode");
  });

  it("Quick Post creates a project, sets activeProjectId, and navigates to project view", async () => {
    setInvoke(async (command) => {
      if (command === "bridge_engine_list") {
        return { ok: true, result: { engines: CLI_ROWS } } satisfies BridgeResult;
      }
      return { ok: true, result: {} } satisfies BridgeResult;
    });

    const data = createInitialWorkbenchData();
    let latest = data;
    const view = render(
      <WorkbenchProvider initialData={data}>
        <HomeView />
        <StoreInspector onData={(d) => { latest = d; }} />
      </WorkbenchProvider>,
    );
    await flush();

    await act(async () => {
      setTextarea(view.getByTestId("composer-input") as HTMLTextAreaElement, "Launch summer campaign");
    });
    await act(async () => {
      view.getByTestId("homeSendBtn").click();
    });
    await flush();

    expect(latest.activeNav).toBe("project");
    expect(latest.projects.length).toBe(1);
    expect(latest.projects[0]?.name).toBe("Launch summer campaign");
    expect(latest.activeProjectId).toBe(latest.projects[0]?.id);
  });

  it("Start New Project creates a project and navigates to project view", async () => {
    setInvoke(async (command) => {
      if (command === "bridge_engine_list") {
        return { ok: true, result: { engines: CLI_ROWS } } satisfies BridgeResult;
      }
      return { ok: true, result: {} } satisfies BridgeResult;
    });

    const data = createInitialWorkbenchData();
    let latest = data;
    const view = render(
      <WorkbenchProvider initialData={data}>
        <HomeView />
        <StoreInspector onData={(d) => { latest = d; }} />
      </WorkbenchProvider>,
    );
    await flush();

    await act(async () => {
      view.getByTestId("homeIntentProject").click();
    });
    await act(async () => {
      setTextarea(view.getByTestId("composer-input") as HTMLTextAreaElement, "Autumn series");
    });
    await act(async () => {
      view.getByTestId("homeSendBtn").click();
    });
    await flush();

    expect(latest.activeNav).toBe("project");
    expect(latest.projects.length).toBe(1);
    expect(latest.projects[0]?.name).toBe("Autumn series");
    expect(latest.activeProjectId).toBe(latest.projects[0]?.id);
  });

  it("lists all saved Local CLIs in Home popover and persists selection", async () => {
    const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
    let activeId: string | null = null;
    setInvoke(async (command, args) => {
      calls.push({ command, args });
      if (command === "bridge_engine_list") {
        return {
          ok: true,
          result: {
            engines: CLI_ROWS.map((row) => ({ ...row, active: row.engine_id === activeId })),
          },
        } satisfies BridgeResult;
      }
      if (command === "bridge_engine_set_active") {
        const params = (args as { params?: { engine_id?: string } } | undefined)?.params;
        activeId = params?.engine_id ?? null;
        return { ok: true, result: { active_engine_id: activeId } } satisfies BridgeResult;
      }
      return { ok: true, result: {} } satisfies BridgeResult;
    });

    const data = createInitialWorkbenchData();
    let latest = data;
    const view = render(
      <WorkbenchProvider initialData={data}>
        <HomeView />
        <StoreInspector onData={(d) => { latest = d; }} />
      </WorkbenchProvider>,
    );
    await flush();

    expect(view.getByTestId("homeEnginePickerBtn").textContent).toContain("Select engine");

    await act(async () => {
      view.getByTestId("homeEnginePickerBtn").click();
    });
    expect(view.getByTestId("homeEngineOption-cli-pi")).toBeTruthy();
    expect(view.getByTestId("homeEngineOption-cli-antigravity")).toBeTruthy();
    expect(view.getByTestId("homeEngineOption-cli-opencode")).toBeTruthy();

    await act(async () => {
      view.getByTestId("homeEngineOption-cli-antigravity").click();
    });
    await flush();

    expect(activeId).toBe("cli-antigravity");
    expect(latest.homeEngineId).toBe("cli-antigravity");
    expect(calls.some((c) => c.command === "bridge_engine_set_active")).toBe(true);
  });

  it("shows real CLI failure error without fake success fallback in Home and Project", async () => {
    const errText = "Pi exited with an error (code 1): Connection error.";
    setInvoke(async (command) => {
      if (command === "bridge_engine_list") {
        return {
          ok: true,
          result: { engines: [{ ...CLI_ROWS[0], active: true }] },
        } satisfies BridgeResult;
      }
      if (command === "bridge_draft_generate") {
        return { ok: true, result: { request_id: 77, draft_id: "d-77", attempt_id: 1 } } satisfies BridgeResult;
      }
      if (command === "bridge_draft_progress") {
        return { ok: true, result: { frames: [], terminal: "failed" } } satisfies BridgeResult;
      }
      if (command === "bridge_draft_status") {
        return {
          ok: true,
          result: {
            request_id: 77,
            attempt_id: 1,
            draft_id: "d-77",
            status: "failed",
            text: "",
            kept_chars: 0,
            queued_frames: 0,
            done: true,
            error: errText,
          },
        } satisfies BridgeResult;
      }
      return { ok: true, result: {} } satisfies BridgeResult;
    });

    const data = createInitialWorkbenchData();
    data.homeEngineId = "cli-pi";
    const view = render(
      <WorkbenchProvider initialData={data}>
        <HomeView />
        <ProjectView />
      </WorkbenchProvider>,
    );
    await flush();

    await act(async () => {
      setTextarea(view.getByTestId("composer-input") as HTMLTextAreaElement, "Test failure post");
    });
    await act(async () => {
      view.getByTestId("homeSendBtn").click();
    });
    await act(async () => { await new Promise<void>((r) => setTimeout(r, 220)); });

    expect(view.getByTestId("homeGenError").textContent).toContain(errText);
    expect(document.querySelector('[data-testid="homeGenFinal"]')).toBeNull();
    expect(view.getByTestId("project-copilot-stream").textContent).toContain(errText);
  });

  it("keeps phase in waiting and triggers onStall after CLI placeholder frame", async () => {
    let clock = 0;
    let stalls = 0;
    let calls = 0;
    const session = createDraftSession({
      engine: "cli",
      engineId: "cli-pi",
      oneLiner: "hello",
      pollIntervalMs: 5,
      stallMs: 3000,
      now: () => {
        clock += 1600;
        return clock;
      },
      onStall: () => {
        stalls += 1;
      },
      transport: {
        generate: async () => ({ request_id: 1, draft_id: "d-1", attempt_id: 1 }),
        progress: async () => {
          calls += 1;
          return calls === 1
            ? { frames: [{ kind: "progress", text: "Generating" }] }
            : { frames: [] };
        },
        status: async () => ({ request_id: 1, attempt_id: 1, draft_id: "d-1", status: "running", text: "", kept_chars: 0, queued_frames: 0, done: false }),
        cancel: async () => ({ cancelled: true, kept_chars: 0, status: "cancelled" }),
      },
    });
    await session.start();
    await new Promise<void>((r) => setTimeout(r, 40));
    const snap = session.snapshot();
    session.dispose();
    expect(snap.phase).toBe("waiting");
    expect(snap.progressHint).toBe("Generating");
    expect(snap.stalled).toBe(true);
    expect(stalls).toBe(1);
  });
});
