import { afterEach, describe, expect, it } from "vitest";
import { act, useEffect, useState } from "react";
import { cleanup, render } from "./render-utils";
import { SampleWorkbenchProvider, createSampleWorkbenchData } from "./sample-fixture";
import { useWorkbenchData, useWorkbenchDispatch } from "../src/components/state/WorkbenchProvider";
import {
  filterMemoryForContext,
  secondBrainPersonaPath,
  secondBrainProjectPath,
} from "../src/lib/generationContext";
import { ProjectView } from "../src/components/views/project";
import { PersonaView } from "../src/components/views/persona";
import { Sidebar } from "../src/components/Sidebar";
import { CampaignsView } from "../src/components/views/campaigns";
import { StudioView } from "../src/components/views/studio";
import { WorkflowsView } from "../src/components/views/workflows";
import { LibraryView } from "../src/components/views/library";
import { setInvoke } from "../src/bridge";
import { resetDraftSyncForTests } from "../src/lib/draftSync";

afterEach(() => {
  cleanup();
  resetDraftSyncForTests();
  setInvoke(async () => {
    throw new Error("bridge未接入");
  });
});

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

function MemProbe() {
  const wb = useWorkbenchData();
  return <span data-testid="mem-probe">{JSON.stringify((wb.settings.memoryEntries ?? []).map((m) => ({ id: m.id, scope: m.scope })))}</span>;
}

describe("Wave 3 & Wave 4", () => {
  it("C9: filterMemoryForContext strictly isolates project: and persona: scopes even when locked", () => {
    const entries = [
      { id: "g", title: "Global", text: "global rule", scope: "global", locked: true },
      { id: "p1", title: "P1", text: "prj1 rule", scope: "project:prj-1", locked: true },
      { id: "p2", title: "P2", text: "prj2 rule", scope: "project:prj-2", locked: true },
      { id: "per1", title: "Per1", text: "maya rule", scope: "persona:maya", locked: true },
      { id: "per2", title: "Per2", text: "other rule", scope: "persona:other", locked: true },
    ];
    const matched = filterMemoryForContext(entries, { projectId: "prj-1", personaId: "maya" }).map((m) => m.id);
    expect(matched).toContain("g");
    expect(matched).toContain("p1");
    expect(matched).toContain("per1");
    expect(matched).not.toContain("p2");
    expect(matched).not.toContain("per2");
  });

  it("C9: Project Brief uses rows=5 and Memory Lock chip can be removed", async () => {
    const view = render(
      <SampleWorkbenchProvider>
        <Seed>
          <ProjectView />
          <MemProbe />
        </Seed>
      </SampleWorkbenchProvider>,
    );
    await act(async () => { await Promise.resolve(); });
    const brief = view.getByTestId("prjBriefInput") as HTMLTextAreaElement;
    expect(brief.rows).toBe(5);

    const before = JSON.parse(view.getByTestId("mem-probe").textContent ?? "[]") as Array<{ id: string }>;
    expect(before.length).toBeGreaterThan(0);
    const firstId = before[0]!.id;
    await act(async () => {
      view.getByTestId(`prjRemoveMemory-${firstId}`).click();
    });
    const after = JSON.parse(view.getByTestId("mem-probe").textContent ?? "[]") as Array<{ id: string }>;
    expect(after.some((m) => m.id === firstId)).toBe(false);
  });

  it("C8: Library auto-indexes saved drafts returned by bridge_draft_list", async () => {
    setInvoke(async (command) => {
      if (command === "bridge_draft_list") {
        return {
          ok: true,
          result: {
            drafts: [
              { draft_id: "sync-1", one_liner: "Morning essay", text: "Warm pour-over coffee notes", updated_at: "2026-12-31T00:00:00Z" },
            ],
          },
        };
      }
      return { ok: true, result: {} };
    });
    render(
      <SampleWorkbenchProvider>
        <Seed>
          <LibraryView />
        </Seed>
      </SampleWorkbenchProvider>,
    );
    await act(async () => {
      await new Promise<void>((r) => setTimeout(r, 30));
    });
    expect(document.body.textContent).toContain("Warm pour-over coffee notes");
  });

  it("C11: Sidebar has no duplicate Persona badge and Persona view exposes Open Space", async () => {
    const navs: string[] = [];
    const view = render(
      <SampleWorkbenchProvider>
        <Seed>
          <Sidebar active="persona" onNavigate={(n) => navs.push(n)} />
          <PersonaView />
        </Seed>
      </SampleWorkbenchProvider>,
    );
    await act(async () => { await Promise.resolve(); });
    expect(document.querySelector('[data-testid="sidebarPersonaBadge"]')).toBeNull();
    expect(view.getByTestId("sidebarSpaceBtn")).toBeTruthy();
    await act(async () => { view.getByTestId("nav-persona").click(); });
    expect(navs).toContain("persona");
    expect(view.getByTestId("personaOpenSpaceBtn")).toBeTruthy();
  });

  it("C12: Workflow Apply Insight writes scoped memory entry", async () => {
    const view = render(
      <SampleWorkbenchProvider>
        <Seed>
          <WorkflowsView />
          <MemProbe />
        </Seed>
      </SampleWorkbenchProvider>,
    );
    await act(async () => { await Promise.resolve(); });
    const before = JSON.parse(view.getByTestId("mem-probe").textContent ?? "[]") as Array<{ id: string; scope?: string }>;
    const applyBtn = document.body.querySelector('[data-testid^="wfApplyInsight-"]:not([disabled])') as HTMLButtonElement | null;
    expect(applyBtn).toBeTruthy();
    await act(async () => { applyBtn!.click(); });
    const after = JSON.parse(view.getByTestId("mem-probe").textContent ?? "[]") as Array<{ id: string; scope?: string }>;
    expect(after.length).toBe(before.length + 1);
    expect(after[0]!.scope).toMatch(/^(project:|persona:|global$)/);
  });

  it("C12: Campaigns and Studio Dry Run buttons toggle preflight preview panels", async () => {
    const camp = render(
      <SampleWorkbenchProvider>
        <Seed>
          <CampaignsView />
        </Seed>
      </SampleWorkbenchProvider>,
    );
    await act(async () => { await Promise.resolve(); });
    await act(async () => { camp.getByTestId("campDryRunBtn").click(); });
    expect(camp.getByTestId("campDryRunPreview").textContent).toContain("no writes made");
    cleanup();

    const studio = render(
      <SampleWorkbenchProvider>
        <Seed>
          <StudioView />
        </Seed>
      </SampleWorkbenchProvider>,
    );
    await act(async () => { await Promise.resolve(); });
    await act(async () => { studio.getByTestId("studioDryRunBtn").click(); });
    expect(studio.getByTestId("studioDryRunPreview").textContent).toContain("preview only");
  });

  it("Second Brain: layered Persona/Project folder paths match store layout", async () => {
    expect(secondBrainPersonaPath("maya")).toBe("personas/maya");
    expect(secondBrainProjectPath("prj-1", "maya")).toBe("personas/maya/projects/prj-1");
    expect(secondBrainProjectPath("prj-1")).toBe("projects/prj-1");

    const view = render(
      <SampleWorkbenchProvider>
        <Seed>
          <ProjectView />
        </Seed>
      </SampleWorkbenchProvider>,
    );
    await act(async () => { await Promise.resolve(); });
    const badge = view.getByTestId("prjSecondBrainPath");
    expect(badge.textContent).toMatch(/^(personas\/.+\/projects\/.+|projects\/.+)$/);
  });
});
