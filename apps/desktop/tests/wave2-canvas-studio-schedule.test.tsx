// @vitest-environment jsdom
import { act } from "react";
import { cleanup, render } from "./render-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DraftRecordWire, EngineListRow } from "../src/bridge";
import { canvasCss } from "../src/components/views/canvas.css";
import { CampaignsView } from "../src/components/views/campaigns";
import { CanvasView } from "../src/components/views/canvas";
import { StudioView } from "../src/components/views/studio";
import { WorkbenchProvider, useWorkbenchStore } from "../src/components/state/WorkbenchProvider";
import { createSampleWorkbenchData } from "./sample-fixture";
import type { WorkbenchData } from "../src/components/state/types";

const mocks = vi.hoisted(() => ({
  draftList: vi.fn(),
  draftDelete: vi.fn(),
  draftStart: vi.fn(),
  draftPoll: vi.fn(),
  draftCancel: vi.fn(),
  engineList: vi.fn(),
  createDraftSession: vi.fn(),
  sessionStart: vi.fn(),
  lastSessionOpts: null as null | Record<string, unknown>,
}));

vi.mock("../src/bridge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/bridge")>();
  return {
    ...actual,
    draftList: (...args: unknown[]) => mocks.draftList(...args),
    draftDelete: (...args: unknown[]) => mocks.draftDelete(...args),
    draftStart: (...args: unknown[]) => mocks.draftStart(...args),
    draftPoll: (...args: unknown[]) => mocks.draftPoll(...args),
    draftCancel: (...args: unknown[]) => mocks.draftCancel(...args),
    engineList: (...args: unknown[]) => mocks.engineList(...args),
  };
});

vi.mock("../src/lib/draftSession", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/draftSession")>();
  return {
    ...actual,
    createDraftSession: (opts: Record<string, unknown>) => {
      mocks.lastSessionOpts = opts;
      mocks.createDraftSession(opts);
      return {
        start: () => mocks.sessionStart(opts),
        cancel: async () => {},
        retry: async () => {},
        getSnapshot: () => ({ phase: "idle", text: "", keptChars: 0 }),
      };
    },
  };
});

const CLI_ENGINE: EngineListRow = {
  kind: "cli",
  engine_id: "opencode",
  name: "OpenCode",
  installed: true,
  active: true,
  supported: true,
  model: "claude-sonnet-4",
  builtin_models: ["claude-sonnet-4"],
};

function makeDraft(overrides: Partial<DraftRecordWire> = {}): DraftRecordWire {
  return {
    draft_id: "draft-1",
    one_liner: "PROMPT PREFIX: write a short launch note",
    engine: "cli",
    engine_id: "opencode",
    status: "succeeded",
    text: "Morning Light Launch\n\nA crisp launch note ready for publishing.",
    created_at: "2026-12-31T00:00:00Z",
    updated_at: "2026-12-31T00:00:00Z",
    ...overrides,
  };
}

let latestStore: () => ReturnType<typeof useWorkbenchStore>;

function StoreProbe() {
  const store = useWorkbenchStore();
  latestStore = () => store;
  return null;
}

function mountWithStore(ui: React.ReactElement, configure?: (d: WorkbenchData) => void) {
  const data = createSampleWorkbenchData();
  configure?.(data);
  const res = render(
    <WorkbenchProvider initialData={data}>
      <StoreProbe />
      {ui}
    </WorkbenchProvider>,
  );
  return res;
}

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

async function click(el: Element) {
  await act(async () => {
    (el as HTMLElement).click();
  });
  await flush();
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.lastSessionOpts = null;
  mocks.sessionStart.mockResolvedValue(undefined);
  mocks.draftList.mockResolvedValue({ drafts: [] });
  mocks.draftDelete.mockResolvedValue({ deleted: true });
  mocks.engineList.mockResolvedValue({ engines: [CLI_ENGINE] });
});

afterEach(() => {
  cleanup();
});

describe("Wave 2 — Canvas Craft/Refine & viewport (C5: A01 + A12)", () => {
  it("keeps .canvas-hud-top single-row to prevent wrapping over top nodes", () => {
    expect(canvasCss).toMatch(/\.canvas-hud-top\s*\{[^}]*flex-wrap:\s*nowrap/s);
    expect(canvasCss).toMatch(/\.canvas-node-gen-preview\s*\{/);
  });

  it("toasts a clear message instead of silently returning on read-only memory nodes", async () => {
    const res = mountWithStore(<CanvasView />, (d) => {
      const board = d.canvas.boards[0];
      board.nodes = [
        {
          id: "n-mem",
          kind: "memory",
          title: "Voice Lock",
          body: "Keep tone concise.",
          x: 100,
          y: 120,
          w: 240,
          locks: [],
          version: "v1",
          locked: false,
        },
      ];
      board.selectedNodeIds = ["n-mem"];
    });
    await flush();
    await click(res.getByTestId("canvas-node-n-mem"));
    await click(res.getByTestId("canvasFloatAct"));
    expect(latestStore().ui.toast?.text).toMatch(/read-only context/i);
    expect(mocks.createDraftSession).not.toHaveBeenCalled();
  });

  it("shows Refine label for nodes with content and renders live badge/preview on the node card", async () => {
    const res = mountWithStore(<CanvasView />, (d) => {
      d.homeEngineId = "opencode";
      const board = d.canvas.boards[0];
      board.nodes = [
        {
          id: "n-w",
          kind: "write",
          title: "Launch Post",
          body: "Existing body content.",
          x: 100,
          y: 120,
          w: 240,
          locks: [],
          version: "v1",
          locked: false,
        },
      ];
      board.selectedNodeIds = ["n-w"];
    });
    await flush();
    await click(res.getByTestId("canvas-node-n-w"));
    const floatBtn = res.getByTestId("canvasFloatAct");
    expect(floatBtn.textContent).toMatch(/Refine/i);

    await click(floatBtn);
    expect(mocks.createDraftSession).toHaveBeenCalledTimes(1);
    const opts = mocks.lastSessionOpts!;
    expect(String(opts.oneLiner)).toMatch(/^Refine write node/);

    await act(async () => {
      (opts.onPhase as (p: string, s: Record<string, unknown>) => void)("streaming", {});
      (opts.onFrame as (f: { kind: string; text: string }) => void)({ kind: "token", text: "Freshly refined line" });
    });
    expect(res.getByTestId("canvasNodeGenBadge-n-w")).toBeTruthy();
    expect(res.getByTestId("canvasNodeGenPreview-n-w").textContent).toContain("Freshly refined line");
  });

  it("toasts Settings guidance when no writing engine is available", async () => {
    mocks.engineList.mockResolvedValue({ engines: [] });
    const res = mountWithStore(<CanvasView />, (d) => {
      const board = d.canvas.boards[0];
      board.nodes = [
        {
          id: "n-blank",
          kind: "write",
          title: "Empty Note",
          body: "",
          x: 100,
          y: 120,
          w: 240,
          locks: [],
          version: "v1",
          locked: false,
        },
      ];
      board.selectedNodeIds = ["n-blank"];
    });
    await flush();
    await click(res.getByTestId("canvas-node-n-blank"));
    await click(res.getByTestId("canvasFloatAct"));
    expect(res.getByTestId("canvasNoEngineNotice")).toBeTruthy();
    expect(latestStore().ui.toast?.text).toMatch(/No writing engine configured/i);
  });
});

describe("Wave 2 — Campaigns schedule materialization & draft labels (C6: A10 + A18)", () => {
  it("shows preview warning before prepare, promotes draft slots to scheduled, and prefers generated title over prompt prefix", async () => {
    mocks.draftList.mockResolvedValue({ drafts: [makeDraft()] });
    const res = mountWithStore(<CampaignsView />, (d) => {
      d.calendar.events = [];
    });
    await flush();

    // Unmaterialized slots clearly labeled.
    expect(res.getByTestId("campSlotPreviewBadge").textContent).toMatch(/not in Calendar yet/i);
    expect(document.querySelector('[data-testid="campScheduleDraftsBtn"]')).toBeNull();

    // Materialize draft slots.
    await click(res.getByTestId("campPrepareBtn"));
    const planId = latestStore().data.plans[0].id;
    const afterPrep = latestStore().data.calendar.events.filter((e) => e.planId === planId);
    expect(afterPrep.length).toBeGreaterThan(0);
    expect(afterPrep.every((e) => e.status === "draft")).toBe(true);

    // Slot dropdown shows generated title instead of prompt prefix.
    const slotSelect = res.getByTestId(`camp-slot-draft-${afterPrep[0].id}`);
    expect(slotSelect.textContent).toContain("Morning Light Launch");
    expect(slotSelect.textContent).not.toContain("PROMPT PREFIX:");

    // One-click promote draft slots to scheduled.
    const schedBtn = res.getByTestId("campScheduleDraftsBtn");
    await click(schedBtn);
    const afterSched = latestStore().data.calendar.events.filter((e) => e.planId === planId);
    expect(afterSched.every((e) => e.status === "scheduled")).toBe(true);
    expect(latestStore().ui.toast?.text).toMatch(/Scheduled \d+ slot/i);
  });
});

describe("Wave 2 — Studio hashtags, Quick Craft & draft management (C7: A03 + A07 + A08)", () => {
  it("merges suggested tags without overwriting existing tags, never mutates title on Copilot chip, and shows footer tags in preview", async () => {
    const res = mountWithStore(<StudioView />, (d) => {
      d.studio.title = "Quiet Morning";
      d.studio.body = "35mm camera coffee pour";
      d.studio.hashtags = ["#MyTag"];
      d.studio.rightTab = "copilot";
    });
    await flush();

    // Footer preview includes hashtags.
    expect(res.getByTestId("studioTagPlacementPreview").textContent).toContain("#MyTag");

    // Copilot "Suggest #hashtags" merges tags and leaves title intact.
    await click(res.getByTestId("studioCopilotChip-Suggest #hashtags"));
    expect(latestStore().data.studio.title).toBe("Quiet Morning");
    expect(latestStore().data.studio.hashtags).toContain("#MyTag");
    expect(latestStore().data.studio.hashtags.length).toBeGreaterThan(1);

    // Suggest button also merges rather than wiping existing tags.
    await click(res.getByTestId("studioSuggestTagsBtn"));
    expect(latestStore().data.studio.hashtags).toContain("#MyTag");
  });

  it("runs real generation for Quick Craft when an engine is configured", async () => {
    const res = mountWithStore(<StudioView />, (d) => {
      d.homeEngineId = "opencode";
      d.studio.body = "Morning light over espresso.";
      d.studio.writeCraftOpen = true;
    });
    await flush();

    await click(res.getByTestId("studioQuickCraft-hook"));
    expect(mocks.createDraftSession).toHaveBeenCalledTimes(1);
    expect(String(mocks.lastSessionOpts?.oneLiner)).toMatch(/sharper, more compelling hook/i);
    expect(String(mocks.lastSessionOpts?.oneLiner)).toContain("Morning light over espresso.");
  });

  it("allows deleting any saved draft from the Manage popover", async () => {
    mocks.draftList.mockResolvedValue({ drafts: [makeDraft({ draft_id: "d-old" })] });
    const res = mountWithStore(<StudioView />);
    await flush();

    await click(res.getByTestId("studioManageDraftsBtn"));
    expect(res.getByTestId("studioManageDraftsPanel")).toBeTruthy();
    await click(res.getByTestId("studioDeleteDraftRow-d-old"));
    expect(mocks.draftDelete).toHaveBeenCalledWith({ draft_id: "d-old" });
    expect(latestStore().ui.toast?.text).toMatch(/Draft deleted/i);
  });
});
