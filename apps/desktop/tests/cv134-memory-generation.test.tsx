// CV-134: layered memory identity pass-through + provenance visibility.
// Core reads the files (Rust dispatch test proves prompt contents); here we
// prove every session carries persona/project ids and surfaces sources.
import { afterEach, describe, expect, it } from "vitest";
import { act, useEffect, useState } from "react";
import { cleanup, render } from "./render-utils";
import { SampleWorkbenchProvider, createSampleWorkbenchData } from "./sample-fixture";
import { useWorkbenchDispatch } from "../src/components/state/WorkbenchProvider";
import { ProjectView } from "../src/components/views/project";
import { createDraftSession, type DraftTransport } from "../src/lib/draftSession";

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

function harness(memorySources: string[]) {
  const calls: Array<Record<string, unknown>> = [];
  const transport: DraftTransport = {
    generate: async (params) => {
      calls.push(params as Record<string, unknown>);
      return { request_id: params.request_id, draft_id: "d-1", attempt_id: 1, memory_sources: memorySources };
    },
    progress: async () => ({ frames: [{ kind: "token", text: "hi" }], terminal: "succeeded" }),
    status: async () => ({ request_id: 1, draft_id: "d-1", attempt_id: 1, status: "succeeded", text: "hi", kept_chars: 2, queued_frames: 0, done: true }),
    cancel: async () => ({ cancelled: true, kept_chars: 0, status: "cancelled" }),
  };
  return { transport, calls };
}

describe("CV-134 layered memory generation wiring", () => {
  it("passes persona_id/project_id and exposes memory provenance", async () => {
    const { transport, calls } = harness(["personas/maya/memory/locked-voice.md"]);
    const phases: string[] = [];
    const session = createDraftSession({
      engine: "cli", engineId: "cli1", oneLiner: "post", persona: "Persona: Maya",
      personaId: "maya", projectId: "launch", transport, pollIntervalMs: 1,
      onPhase: (p) => phases.push(p),
    });
    await session.start();
    await new Promise((r) => setTimeout(r, 30));
    expect(calls[0]?.persona_id).toBe("maya");
    expect(calls[0]?.project_id).toBe("launch");
    const snap = session.snapshot();
    expect(snap.memorySources).toEqual(["personas/maya/memory/locked-voice.md"]);
    expect(snap.progressHint).toContain("personas/maya/memory/locked-voice.md");
    expect(phases[0]).toBe("queued");
    session.dispose();
  });

  it("no memory files: no provenance, generation still succeeds (fallback)", async () => {
    const { transport, calls } = harness([]);
    const session = createDraftSession({
      engine: "cli", engineId: "cli1", oneLiner: "post", transport, pollIntervalMs: 1,
    });
    await session.start();
    await new Promise((r) => setTimeout(r, 30));
    expect(calls[0]?.persona_id).toBeUndefined();
    expect(session.snapshot().memorySources).toBeUndefined();
    expect(session.snapshot().phase).toBe("succeeded");
    session.dispose();
  });

  it("memoryEnabled=false forwards memory_enabled=false (toggle is honest)", async () => {
    const { transport, calls } = harness([]);
    const session = createDraftSession({
      engine: "cli", engineId: "cli1", oneLiner: "post", personaId: "maya",
      memoryEnabled: false, transport, pollIntervalMs: 1,
    });
    await session.start();
    expect(calls[0]?.memory_enabled).toBe(false);
    session.dispose();
  });

  it("random-click UX order: seeded start/cancel/retry never crashes, order sane", async () => {
    const { transport } = harness(["personas/maya/memory/voice.md"]);
    let seed = 134;
    const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const session = createDraftSession({
      engine: "cli", engineId: "cli1", oneLiner: "post", personaId: "maya",
      transport, pollIntervalMs: 1,
    });
    const order = ["idle", "queued", "waiting", "streaming", "succeeded", "failed", "cancelled"];
    for (let i = 0; i < 40; i++) {
      const pick = rnd();
      if (pick < 0.4) await session.start();
      else if (pick < 0.7) await session.cancel();
      else await session.retry();
      expect(order).toContain(session.snapshot().phase);
    }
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
      "load into generation",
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
});
