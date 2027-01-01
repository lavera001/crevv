// cv134-memory-context.test.tsx — CV-134 second-brain layered memory wiring.
// Proves the frontend forwards Persona/Project ids + memory toggle to core
// draft.generate and surfaces core's memory_notes ack in the snapshot.
// (Core-side proof that note text reaches the prompt lives in
// crates/core dispatch tests + crates/store project_files tests.)
import { afterEach, describe, expect, it } from "vitest";
import { act, useEffect, useState } from "react";
import { cleanup, render } from "./render-utils";
import { SampleWorkbenchProvider, createSampleWorkbenchData } from "./sample-fixture";
import { useWorkbenchDispatch } from "../src/components/state/WorkbenchProvider";
import { ProjectView } from "../src/components/views/project";
import { createDraftSession, type DraftTransport } from "../src/lib/draftSession";
import { buildGenerationContext } from "../src/lib/generationContext";

afterEach(() => cleanup());

function Seed({
  children,
  mutate,
}: {
  children: React.ReactNode;
  mutate?: (d: ReturnType<typeof createSampleWorkbenchData>) => void;
}) {
  const dispatch = useWorkbenchDispatch();
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (ready) return;
    const d = createSampleWorkbenchData();
    mutate?.(d);
    dispatch({ type: "persist/hydrate", data: d });
    setReady(true);
  }, [dispatch, ready, mutate]);
  return ready ? <>{children}</> : null;
}

function harness(memoryNotes: number) {
  const calls: Array<Record<string, unknown>> = [];
  const transport: DraftTransport = {
    generate: async (params) => {
      calls.push(params as unknown as Record<string, unknown>);
      return {
        request_id: params.request_id,
        draft_id: "d-134",
        attempt_id: 1,
        memory_notes: memoryNotes,
        memory_layers: memoryNotes > 0 ? ["persona", "project"] : [],
      };
    },
    progress: async () => ({ frames: [], terminal: "succeeded" }),
    status: async () => ({
      request_id: 1,
      draft_id: "d-134",
      attempt_id: 1,
      status: "succeeded",
      text: "done",
      kept_chars: 4,
      queued_frames: 0,
      done: true,
    }),
    cancel: async () => ({ cancelled: true, kept_chars: 0, status: "cancelled" }),
  };
  return { transport, calls };
}

const settle = async (ms = 30) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("CV-134 layered memory forwarding", () => {
  it("forwards persona_id/project_id/memory_enabled and surfaces memoryNotes", async () => {
    const { transport, calls } = harness(2);
    const session = createDraftSession({
      engine: "cli",
      engineId: "cli1",
      oneLiner: "hello",
      personaId: "maya",
      projectId: "launch",
      memoryEnabled: true,
      transport,
      pollIntervalMs: 5,
      nextRequestId: () => 13401,
    });
    await session.start();
    await settle();
    expect(calls[0]).toMatchObject({
      persona_id: "maya",
      project_id: "launch",
      memory_enabled: true,
    });
    expect(session.snapshot().memoryNotes).toBe(2);
    session.dispose();
  });

  it("forwards memory_enabled=false so core injects nothing", async () => {
    const { transport, calls } = harness(0);
    const session = createDraftSession({
      engine: "cli",
      engineId: "cli1",
      oneLiner: "hello",
      personaId: "maya",
      projectId: "launch",
      memoryEnabled: false,
      transport,
      pollIntervalMs: 5,
      nextRequestId: () => 13402,
    });
    await session.start();
    await settle();
    expect(calls[0]).toMatchObject({ memory_enabled: false });
    expect(session.snapshot().memoryNotes).toBe(0);
    session.dispose();
  });

  it("omits memory params when caller provides none (back-compatible)", async () => {
    const { transport, calls } = harness(0);
    const session = createDraftSession({
      engine: "cli",
      engineId: "cli1",
      oneLiner: "hello",
      transport,
      pollIntervalMs: 5,
      nextRequestId: () => 13403,
    });
    await session.start();
    await settle();
    expect(calls[0]).not.toHaveProperty("persona_id");
    expect(calls[0]).not.toHaveProperty("memory_enabled");
    session.dispose();
  });

  it("omits memory params for media forms (text-form gate)", async () => {
    const { transport, calls } = harness(0);
    const session = createDraftSession({
      engine: "api",
      engineId: "media1",
      oneLiner: "a picture",
      personaId: "maya",
      projectId: "launch",
      memoryEnabled: true,
      form: "image",
      transport,
      pollIntervalMs: 5,
      nextRequestId: () => 13404,
    });
    await session.start();
    await settle();
    expect(calls[0]).not.toHaveProperty("persona_id");
    expect(calls[0]).not.toHaveProperty("project_id");
    expect(calls[0]).not.toHaveProperty("memory_enabled");
    session.dispose();
  });

  it("Project badge states memory notes load into generation, and off state", async () => {
    const view = render(
      <SampleWorkbenchProvider>
        <Seed>
          <ProjectView />
        </Seed>
      </SampleWorkbenchProvider>,
    );
    await act(async () => { await Promise.resolve(); });
    expect(view.getByTestId("prjSecondBrainNote").textContent).toContain(
      "load into every generation",
    );
    cleanup();

    const off = render(
      <SampleWorkbenchProvider>
        <Seed mutate={(d) => { d.settings.memoryEnabled = false; }}>
          <ProjectView />
        </Seed>
      </SampleWorkbenchProvider>,
    );
    await act(async () => { await Promise.resolve(); });
    expect(off.getByTestId("prjSecondBrainNote").textContent).toContain(
      "Memory is off in Settings",
    );
  });

  it("context without memory entries carries no Shared Memory section", () => {
    const ctx = buildGenerationContext({
      persona: { id: "maya", name: "Maya" } as never,
      memoryEntries: undefined,
      projectId: "launch",
    });
    expect(ctx).toContain("Persona: Maya");
    expect(ctx).not.toContain("Shared Memory:");
  });
});
