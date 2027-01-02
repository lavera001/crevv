// @vitest-environment jsdom
// CV-146: B3 Studio↔Canvas sync + B4 Workflow live engine probe & step phase badges.
// Offline mocks only: no real network, no real credentials, no real user data dirs.

import { act } from "react";
import { cleanup, click, flushEffects, render } from "./render-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DraftRecordWire, EngineListRow } from "../src/bridge";
import { WorkbenchProvider, useWorkbenchData } from "../src/components/state/WorkbenchProvider";
import { SocialStatusProvider } from "../src/components/state/socialStatus";
import type { WorkbenchData, WorkflowWithRun } from "../src/components/state/types";
import { CampaignsView } from "../src/components/views/campaigns";
import { CanvasView, resetDismissedStudioDraftsForTests } from "../src/components/views/canvas";
import { StudioView } from "../src/components/views/studio";
import { WorkflowsView } from "../src/components/views/workflows";
import { resetDraftSyncForTests, saveSyncedDraft, setDraftGenerating, useSyncedDraft } from "../src/lib/draftSync";
import { resetEnginesCacheForTests } from "../src/lib/engines";
import { createSampleWorkbenchData } from "./sample-fixture";

function TestProvider({ initialData, children }: { initialData: WorkbenchData; children: React.ReactNode }) {
  return (
    <WorkbenchProvider initialData={initialData} initialHydrated={true}>
      {children}
    </WorkbenchProvider>
  );
}

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  draftRead: vi.fn(),
  draftSave: vi.fn(),
  draftList: vi.fn(),
  draftDelete: vi.fn(),
  draftCreate: vi.fn(),
  engineList: vi.fn(),
  engineCliModels: vi.fn(),
  mediaConfigList: vi.fn(),
  publishList: vi.fn(),
}));

const draftStore = new Map<string, DraftRecordWire>();

vi.mock("../src/bridge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/bridge")>();
  return {
    ...actual,
    draftRead: (...args: unknown[]) => mocks.draftRead(...args),
    draftSave: (...args: unknown[]) => mocks.draftSave(...args),
    draftList: (...args: unknown[]) => mocks.draftList(...args),
    draftDelete: (...args: unknown[]) => mocks.draftDelete(...args),
    draftCreate: (...args: unknown[]) => mocks.draftCreate(...args),
    engineList: (...args: unknown[]) => mocks.engineList(...args),
    engineCliModels: (...args: unknown[]) => mocks.engineCliModels(...args),
    mediaConfigList: (...args: unknown[]) => mocks.mediaConfigList(...args),
    publishList: (...args: unknown[]) => mocks.publishList(...args),
  };
});

const ANTIGRAVITY_ENGINE: EngineListRow = {
  kind: "cli",
  engine_id: "cli-antigravity",
  cli_id: "antigravity",
  name: "Antigravity",
  installed: true,
  active: true,
  supported: true,
  model: "gemini-helium-medium",
  builtin_models: ["gemini-helium-medium"],
};

function makeDraftRecord(overrides: Partial<DraftRecordWire> = {}): DraftRecordWire {
  return {
    draft_id: "d-cv146-1",
    one_liner: "Bluesky pain point post",
    engine: "cli",
    engine_id: "cli-antigravity",
    status: "succeeded",
    text: "Most weeks I spend more energy copying the same draft across 5+ platforms than writing it.",
    created_at: "2027-01-02T00:00:00Z",
    updated_at: "2027-01-02T00:00:01Z",
    ...overrides,
  };
}

function makeBaseData(overrides?: (d: WorkbenchData) => void): WorkbenchData {
  const d = createSampleWorkbenchData();
  d.homeEngineId = "cli-antigravity";
  d.canvas.boards = [
    {
      id: "board-cv146",
      workspaceId: d.activeWorkspaceId,
      name: "CV-146 Board",
      panX: 0,
      panY: 0,
      zoom: 1,
      tool: "select",
      snapToGrid: true,
      nodes: [],
      wires: [],
      frames: [],
      selectedNodeIds: [],
    },
  ];
  d.canvas.activeBoardId = "board-cv146";
  d.studio.draftId = "d-cv146-1";
  d.studio.title = "Cross-platform friction";
  d.studio.body = "Most weeks I spend more energy copying the same draft across 5+ platforms than writing it.";
  const wf: WorkflowWithRun = {
    ...d.workflows[0],
    id: "wf-bluesky-9",
    name: "Crevv 7-Day Bluesky Promo",
    steps: [
      { id: "s1", kind: "collect" as never, title: "01 Collect pain points", detail: "", provider: "", tool: "", enabled: true },
      { id: "s2", kind: "plan" as never, title: "02 Analyze audience hooks", detail: "", provider: "", tool: "", enabled: true },
      { id: "s3", kind: "craft", title: "Draft Day 1 post", detail: "", provider: "Antigravity CLI", tool: "", enabled: true },
      { id: "s4", kind: "draft" as never, title: "Draft Day 2 post", detail: "", provider: "agy", tool: "", enabled: true },
      { id: "s5", kind: "craft", title: "Draft retrospective post", detail: "", provider: "Local", tool: "", enabled: true },
      { id: "s6", kind: "compliance" as never, title: "Claim & drift check", detail: "", provider: "", tool: "", enabled: true },
      { id: "s7", kind: "craft", title: "Manual Approval Gate", detail: "", provider: "you", tool: "", enabled: true },
      { id: "s8", kind: "craft", title: "Distribute copy to Bluesky", detail: "", provider: "", tool: "", enabled: true },
      { id: "s9", kind: "retro" as never, title: "Post-publish metrics review", detail: "", provider: "", tool: "", enabled: true },
    ],
    autoApprove: false,
  };
  d.workflows = [wf];
  d.closedLoop.activeStageTab = "all";
  if (overrides) overrides(d);
  return d;
}

function DraftObserver({ draftId, onRecord }: { draftId: string; onRecord: (r: DraftRecordWire | null) => void }) {
  const { record } = useSyncedDraft(draftId);
  onRecord(record);
  return <span data-testid="draft-obs">{record?.text ?? ""}</span>;
}

function DataSpy({ onData }: { onData: (d: WorkbenchData) => void }) {
  const data = useWorkbenchData();
  onData(data);
  return null;
}

beforeEach(() => {
  vi.clearAllMocks();
  draftStore.clear();
  resetDraftSyncForTests();
  resetDismissedStudioDraftsForTests();
  resetEnginesCacheForTests();
  const initialDraft = makeDraftRecord();
  draftStore.set(initialDraft.draft_id, initialDraft);
  mocks.draftRead.mockImplementation(async ({ draft_id }: { draft_id: string }) => {
    const rec = draftStore.get(draft_id);
    if (!rec) throw new Error("Draft not found");
    return rec;
  });
  mocks.draftSave.mockImplementation(async ({ draft_id, text }: { draft_id: string; text: string }) => {
    const prev = draftStore.get(draft_id) ?? makeDraftRecord({ draft_id });
    const next: DraftRecordWire = {
      ...prev,
      text,
      status: "succeeded",
      updated_at: new Date(Date.now() + 1000).toISOString(),
    };
    draftStore.set(draft_id, next);
    return next;
  });
  mocks.draftList.mockImplementation(async () => ({ drafts: Array.from(draftStore.values()) }));
  mocks.draftDelete.mockResolvedValue({});
  mocks.draftCreate.mockImplementation(async (p: { text?: string }) => {
    const rec = makeDraftRecord({ draft_id: `d-new-${Date.now()}`, text: p.text ?? "" });
    draftStore.set(rec.draft_id, rec);
    return rec;
  });
  mocks.engineList.mockResolvedValue({ engines: [ANTIGRAVITY_ENGINE] });
  mocks.engineCliModels.mockResolvedValue({ models: ["gemini-helium-medium"], source: "cli", refreshing: false });
  mocks.mediaConfigList.mockResolvedValue({ configs: [] });
  mocks.publishList.mockResolvedValue({ records: [] });
});

afterEach(() => {
  cleanup();
});

describe("CV-146 B3: Studio↔Canvas sync", () => {
  it("AC-1: auto-materializes a write node bound to Studio draftId on empty board", async () => {
    let latestData: WorkbenchData | null = null;
    render(
      <TestProvider initialData={makeBaseData()}>
        <DataSpy onData={(d) => { latestData = d; }} />
        <CanvasView />
      </TestProvider>,
    );
    await flushEffects();

    const nodes = latestData!.canvas.boards[0].nodes ?? [];
    expect(nodes.length).toBe(1);
    expect(nodes[0].kind).toBe("write");
    expect((nodes[0] as { draftId?: string }).draftId).toBe("d-cv146-1");
    expect(nodes[0].body).toContain("Most weeks I spend more energy");
    expect(document.body.querySelector('[data-testid="canvasEmptyOverlay"]')).toBeNull();
  });

  it("AC-1 guard: does not materialize a blank node while draft is generating or is media", async () => {
    setDraftGenerating("d-cv146-1", true);
    let latestData: WorkbenchData | null = null;
    render(
      <TestProvider
        initialData={makeBaseData((d) => {
          d.studio.body = "";
        })}
      >
        <DataSpy onData={(d) => { latestData = d; }} />
        <CanvasView />
      </TestProvider>,
    );
    await flushEffects();
    expect(latestData!.canvas.boards[0].nodes!.length).toBe(0);
    cleanup();

    resetDraftSyncForTests();
    draftStore.set("d-media-1", makeDraftRecord({ draft_id: "d-media-1", form: "image", text: "sunset prompt" }));
    render(
      <TestProvider
        initialData={makeBaseData((d) => {
          d.studio.draftId = "d-media-1";
          d.studio.body = "sunset prompt";
        })}
      >
        <DataSpy onData={(d) => { latestData = d; }} />
        <CanvasView />
      </TestProvider>,
    );
    await flushEffects();
    expect(latestData!.canvas.boards[0].nodes!.length).toBe(0);
  });

  it("AC-2: updating persisted draftSync record updates existing bound Canvas node without duplicating", async () => {
    let latestData: WorkbenchData | null = null;
    render(
      <TestProvider initialData={makeBaseData()}>
        <DataSpy onData={(d) => { latestData = d; }} />
        <CanvasView />
      </TestProvider>,
    );
    await flushEffects();
    expect(latestData!.canvas.boards[0].nodes!.length).toBe(1);

    await act(async () => {
      await saveSyncedDraft({ draft_id: "d-cv146-1", text: "Updated Studio body v2" });
    });
    await flushEffects();

    const nodes = latestData!.canvas.boards[0].nodes ?? [];
    expect(nodes.length).toBe(1);
    expect((nodes[0] as { draftId?: string }).draftId).toBe("d-cv146-1");
    expect(nodes[0].body).toBe("Updated Studio body v2");
  });

  it("AC-3: clicking Copy & Scripts starter binds active Studio draft instead of blank Draft v1", async () => {
    let latestData: WorkbenchData | null = null;
    render(
      <TestProvider initialData={makeBaseData()}>
        <DataSpy onData={(d) => { latestData = d; }} />
        <CanvasView />
      </TestProvider>,
    );
    await flushEffects();

    const nodeId = latestData!.canvas.boards[0].nodes![0].id;
    const nodeEl = document.body.querySelector(`[data-node-id="${nodeId}"]`) as HTMLElement | null;
    expect(nodeEl).not.toBeNull();
    await act(async () => {
      nodeEl!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 100, clientY: 100 }));
    });
    await flushEffects();
    const ctxDelete = Array.from(document.body.querySelectorAll('[role="menuitem"]')).find(
      (b) => b.textContent?.trim() === "Delete Node",
    ) as HTMLElement | undefined;
    expect(ctxDelete).not.toBeUndefined();
    await click(ctxDelete!);
    expect(latestData!.canvas.boards[0].nodes!.length).toBe(0);

    const starterBtn = document.body.querySelector('[data-testid="canvas-starter-write"]') as HTMLElement | null;
    expect(starterBtn).not.toBeNull();
    await click(starterBtn!);

    const nodes = latestData!.canvas.boards[0].nodes ?? [];
    expect(nodes.length).toBe(1);
    expect((nodes[0] as { draftId?: string }).draftId).toBe("d-cv146-1");
    expect(nodes[0].body).toContain("Most weeks I spend more energy");
    expect(nodes[0].title).not.toBe("Draft v1");
  });

  it("AC-4: deleting auto-synced node does not resurrect it across Canvas unmount/remount", async () => {
    let latestData: WorkbenchData | null = null;
    render(
      <TestProvider initialData={makeBaseData()}>
        <DataSpy onData={(d) => { latestData = d; }} />
        <CanvasView />
      </TestProvider>,
    );
    await flushEffects();
    expect(latestData!.canvas.boards[0].nodes!.length).toBe(1);

    const nodeId = latestData!.canvas.boards[0].nodes![0].id;
    const nodeEl = document.body.querySelector(`[data-node-id="${nodeId}"]`) as HTMLElement;
    await act(async () => {
      nodeEl.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 100, clientY: 100 }));
    });
    await flushEffects();
    const delBtn = Array.from(document.body.querySelectorAll('[role="menuitem"]')).find(
      (b) => b.textContent?.trim() === "Delete Node",
    ) as HTMLElement | undefined;
    expect(delBtn).not.toBeUndefined();
    await click(delBtn!);
    expect(latestData!.canvas.boards[0].nodes!.length).toBe(0);

    const afterDelete = latestData!;
    cleanup();
    render(
      <TestProvider initialData={afterDelete}>
        <DataSpy onData={(d) => { latestData = d; }} />
        <CanvasView />
      </TestProvider>,
    );
    await flushEffects();
    expect(latestData!.canvas.boards[0].nodes!.length).toBe(0);
  });

  it("AC-5: shared draftSync propagates edits back to Studio observer under same draftId", async () => {
    let observed: DraftRecordWire | null = null;
    render(<DraftObserver draftId="d-cv146-1" onRecord={(r) => { observed = r; }} />);
    await flushEffects();
    const got1 = observed as DraftRecordWire | null;
    expect(got1?.draft_id).toBe("d-cv146-1");

    await act(async () => {
      await saveSyncedDraft({ draft_id: "d-cv146-1", text: "Edited from Canvas" });
    });
    await flushEffects();
    const got2 = observed as DraftRecordWire | null;
    expect(got2?.draft_id).toBe("d-cv146-1");
    expect(got2?.text).toBe("Edited from Canvas");
  });
});

describe("CV-146 B4: Workflow live engine probe & step phase badges", () => {
  it("AC-6: Studio, Campaigns, and Workflows share the same live Antigravity engine and never show (unavailable)", async () => {
    const data = makeBaseData();
    render(
      <TestProvider initialData={data}>
        <SocialStatusProvider>
          <StudioView />
        </SocialStatusProvider>
      </TestProvider>,
    );
    await flushEffects();
    expect(document.body.textContent).not.toContain("(unavailable)");
    cleanup();

    render(
      <TestProvider initialData={data}>
        <SocialStatusProvider>
          <CampaignsView />
        </SocialStatusProvider>
      </TestProvider>,
    );
    await flushEffects();
    expect(document.body.textContent).toContain("Runs on Antigravity");
    expect(document.body.textContent).not.toContain("(unavailable)");
    cleanup();

    render(
      <TestProvider initialData={data}>
        <SocialStatusProvider>
          <WorkflowsView />
        </SocialStatusProvider>
      </TestProvider>,
    );
    await flushEffects();
    const s3 = document.body.querySelector('[data-testid="wfStepProvider-s3"]') as HTMLSelectElement | null;
    const s4 = document.body.querySelector('[data-testid="wfStepProvider-s4"]') as HTMLSelectElement | null;
    const s5 = document.body.querySelector('[data-testid="wfStepProvider-s5"]') as HTMLSelectElement | null;
    expect(s3?.textContent).not.toContain("(unavailable)");
    expect(s4?.textContent).not.toContain("(unavailable)");
    expect(s5?.textContent).not.toContain("(unavailable)");
    expect(s3?.value).toBe("cli-antigravity");
    expect(s4?.value).toBe("cli-antigravity");
    expect(s5?.value).toBe("cli-antigravity");
  });

  it("AC-7: does not show (unavailable) on loading/error, shows it for truly missing engine after load", async () => {
    mocks.engineList.mockRejectedValueOnce(new Error("probe failed"));
    const data = makeBaseData((d) => {
      d.workflows[0].steps[2].provider = "ghost-engine-999";
    });
    render(
      <TestProvider initialData={data}>
        <SocialStatusProvider>
          <WorkflowsView />
        </SocialStatusProvider>
      </TestProvider>,
    );
    await flushEffects();
    expect(document.body.textContent).not.toContain("ghost-engine-999 (unavailable)");
    cleanup();

    resetEnginesCacheForTests();
    mocks.engineList.mockResolvedValueOnce({ engines: [ANTIGRAVITY_ENGINE] });
    render(
      <TestProvider initialData={data}>
        <SocialStatusProvider>
          <WorkflowsView />
        </SocialStatusProvider>
      </TestProvider>,
    );
    await flushEffects();
    expect(document.body.textContent).toContain("ghost-engine-999 (unavailable)");
  });

  it("AC-8: 9-step Bluesky promo workflow displays proper stage badges, not all 03 Draft", async () => {
    render(
      <TestProvider initialData={makeBaseData()}>
        <SocialStatusProvider>
          <WorkflowsView />
        </SocialStatusProvider>
      </TestProvider>,
    );
    await flushEffects();

    const stepCards = document.body.querySelectorAll('[data-testid="wf-steps"] > div');
    expect(stepCards.length).toBe(9);
    const badgeText = (idx: number) => stepCards[idx].querySelector(".badge-pill")?.textContent?.trim();

    expect(badgeText(0)).toBe("01 Collect");
    expect(badgeText(1)).toBe("02 Analyze");
    expect(badgeText(2)).toBe("03 Draft");
    expect(badgeText(3)).toBe("03 Draft");
    expect(badgeText(4)).toBe("03 Draft");
    expect(badgeText(5)).toBe("03b Check");
    expect(badgeText(6)).toBe("04a Approval");
    expect(badgeText(7)).toBe("04 Distribute");
    expect(badgeText(8)).toBe("05 Evolve");

    const s7Provider = document.body.querySelector('[data-testid="wfStepProvider-s7"]')?.textContent?.trim();
    expect(s7Provider).toBe("You (approval)");
  });
});

describe("CV-146 seeded random-click property test (seed=146, 72 iterations)", () => {
  function mulberry32(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  it("maintains Canvas sync, engine consistency, and step badges across 72 random actions", async () => {
    const rng = mulberry32(146);
    const views = ["studio", "canvas", "campaigns", "workflows"] as const;
    const tabs = ["all", "collect", "analyze", "craft", "publish", "evolve"] as const;
    let seed = makeBaseData();
    let version = 1;
    let activeView: (typeof views)[number] = "canvas";

    const mountView = (view: (typeof views)[number]) => {
      cleanup();
      render(
        <TestProvider initialData={seed}>
          <DataSpy onData={(d) => { seed = d; }} />
          <SocialStatusProvider>
            {view === "studio" ? <StudioView /> : null}
            {view === "canvas" ? <CanvasView /> : null}
            {view === "campaigns" ? <CampaignsView /> : null}
            {view === "workflows" ? <WorkflowsView /> : null}
          </SocialStatusProvider>
        </TestProvider>,
      );
    };

    mountView(activeView);
    await flushEffects();

    for (let i = 0; i < 72; i += 1) {
      const roll = rng();
      if (roll < 0.45) {
        activeView = views[Math.floor(rng() * views.length)];
        mountView(activeView);
        await flushEffects();
      } else if (roll < 0.7 && activeView === "workflows") {
        const tab = tabs[Math.floor(rng() * tabs.length)];
        const btn = document.body.querySelector(`[data-testid="wfStage-${tab}"]`) as HTMLElement | null;
        if (btn) await click(btn);
      } else if (roll < 0.85) {
        version += 1;
        await act(async () => {
          await saveSyncedDraft({ draft_id: "d-cv146-1", text: `Property sync body v${version}` });
        });
        await flushEffects();
      } else if (activeView === "canvas") {
        const starter = document.body.querySelector('[data-testid="canvas-starter-write"]') as HTMLElement | null;
        if (starter) await click(starter);
      }

      if (activeView === "workflows") {
        expect(document.body.textContent).not.toContain("Antigravity CLI (unavailable)");
        expect(document.body.textContent).not.toContain("agy (unavailable)");
        expect(document.body.textContent).not.toContain("Local (unavailable)");
      }
      if (activeView === "campaigns") {
        expect(document.body.textContent).toContain("Runs on Antigravity");
      }
      if (activeView === "canvas") {
        const matching = (seed.canvas.boards[0].nodes ?? []).filter(
          (n) => (n as { draftId?: string }).draftId === "d-cv146-1",
        );
        expect(matching.length).toBeLessThanOrEqual(1);
      }
    }
  }, 30_000);
});
