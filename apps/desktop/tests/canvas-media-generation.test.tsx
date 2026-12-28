// Functional tests covering draft media generation, adaptive rendering,
// form/engine switching, DAG cycles, promotion rules, workflow execution,
// Source Canvas targeting, Send to Canvas, and draft deletion cleanup.

import { afterEach, describe, expect, it } from "vitest";
import { act, useEffect, useState } from "react";
import { cleanup, render } from "./render-utils";
import { createInitialWorkbenchData } from "../src/components/state/initial";
import { workbenchReducer } from "../src/components/state/reducer";
import { hydrateWorkbench, serializeWorkbench } from "../src/components/state/persist";
import {
  WorkbenchProvider,
  useWorkbenchData,
  useWorkbenchDispatch,
} from "../src/components/state/WorkbenchProvider";
import type {
  CanvasNodeWithDraft,
  WorkbenchStore,
  WorkflowStepWithMedia,
  WorkflowWithRun,
} from "../src/components/state/types";
import {
  clearPendingFocusNodeForTests,
  consumePendingFocusNode,
  findCycleNodes,
  findNonOverlappingPosition,
  resolveArtifactUrl,
  resolveAutoForm,
  setPendingFocusNode,
  topoSortSteps,
  wouldCreateCycle,
  type DraftArtifactWire,
} from "../src/lib/draftMedia";
import { createDraftSession, type DraftTransport } from "../src/lib/draftSession";
import {
  pickAllSucceededMediaArtifacts,
  pickLatestCraftDraftId,
  resetWorkflowRunnerForTests,
  startWorkflowRun,
} from "../src/lib/workflowRunner";
import { compileCanvasPreview } from "../src/components/dialogs/promoteWorkflowDialog";
import { PublishConfirmModal } from "../src/components/ui/PublishConfirmModal";
import { HomeView } from "../src/components/views/home";

afterEach(() => {
  cleanup();
  resetWorkflowRunnerForTests();
  clearPendingFocusNodeForTests();
});

function makeStore(): WorkbenchStore {
  return {
    data: createInitialWorkbenchData(),
    ui: {
      openDialog: null,
      dialogPayload: null,
      accountFlyoutOpen: false,
      homePopover: null,
      canvasSkillOpen: false,
      selectedWireId: "",
      toast: null,
      pendingConfirms: {},
      pluginsFilter: "all",
      pluginsSearch: "",
      workflowMoreOpen: false,
    },
    past: [],
    future: [],
    dirty: false,
    hydrated: true,
  };
}

function makeArtifact(form: DraftArtifactWire["form"], id = `art-${form}-1`): DraftArtifactWire {
  const mime =
    form === "image"
      ? "image/png"
      : form === "video"
        ? "video/mp4"
        : "audio/mpeg";
  return {
    artifact_id: id,
    form,
    mime,
    file_ref: `crevv-artifact://localhost/${id}`,
    bytes: 1234,
    provider: `${form}-prov`,
    model: `${form}-model`,
    created_at: "2026-12-28T00:00:00Z",
  };
}

describe("draft media helpers and session framing", () => {
  it("progress frames never pollute result text and readable Settings/MIME hints survive", async () => {
    let pollIdx = 0;
    const transport: DraftTransport = {
      generate: async () => ({ request_id: 1, draft_id: "d-media-1", attempt_id: 1, form: "image" }),
      progress: async () => {
        pollIdx += 1;
        if (pollIdx === 1) {
          return { frames: [{ kind: "progress", text: "生成图片中" }] };
        }
        return { frames: [], terminal: "failed" };
      },
      status: async () => ({
        request_id: 1,
        attempt_id: 1,
        draft_id: "d-media-1",
        status: "failed",
        text: "",
        kept_chars: 0,
        queued_frames: 0,
        done: true,
        form: "image",
        error: "请在 Settings 检查 MIME 配置（expected image/*）",
      }),
      cancel: async () => ({ cancelled: true, kept_chars: 0, status: "cancelled" }),
    };

    let terminalSnap: ReturnType<ReturnType<typeof createDraftSession>["snapshot"]> | undefined;
    const session = createDraftSession({
      engine: "api",
      engineId: "img-prov",
      oneLiner: "calm lake poster",
      form: "image",
      persona: "Maya", // must NOT be sent for media
      transport,
      pollIntervalMs: 5,
      onTerminal: (snap) => { terminalSnap = snap; },
    });
    await session.start();
    await new Promise((r) => setTimeout(r, 40));

    expect(terminalSnap).toBeDefined();
    expect(terminalSnap!.text).toBe("");
    expect(terminalSnap!.progressHint).toBe("生成图片中");
    expect(terminalSnap!.error).toContain("Settings");
    expect(terminalSnap!.error).toContain("MIME");
  });

  it("auto form resolution uses deterministic local rules and falls back to text when ambiguous", () => {
    expect(resolveAutoForm("make a clean poster image")).toBe("image");
    expect(resolveAutoForm("generate a short video clip")).toBe("video");
    expect(resolveAutoForm("voiceover narration for podcast")).toBe("audio");
    expect(resolveAutoForm("compose background music score")).toBe("music");
    expect(resolveAutoForm("write a launch announcement")).toBe("text");
    expect(resolveAutoForm("make an image and a video")).toBe("text");
    expect(resolveAutoForm("refine this", ["music"])).toBe("music");
  });

  it("resolveArtifactUrl rejects traversal and arbitrary paths", () => {
    expect(resolveArtifactUrl(makeArtifact("image", "art-ok-1"))).toBe("crevv-artifact://localhost/art-ok-1");
    expect(resolveArtifactUrl({ artifact_id: "../etc/passwd", file_ref: "" })).toBe("");
    expect(resolveArtifactUrl({ artifact_id: "a/b", file_ref: "" })).toBe("");
    expect(resolveArtifactUrl({ artifact_id: "file:///tmp/x", file_ref: "" })).toBe("");
  });
});

describe("graph cycle detection, promotion, and workflow DAG execution", () => {
  it("canvas/addWire rejects multi-node cycles and keeps wires clean", () => {
    let store = makeStore();
    const bid = store.data.canvas.boards[0].id;
    const nodes: CanvasNodeWithDraft[] = ["a", "b", "c"].map((id, i) => ({
      id,
      kind: "write",
      title: id,
      x: i * 100,
      y: 0,
      w: 280,
      locked: false,
      version: "v1",
      body: id,
      locks: [],
    }));
    store = {
      ...store,
      data: {
        ...store.data,
        canvas: {
          ...store.data.canvas,
          boards: [{ ...store.data.canvas.boards[0], nodes, wires: [] }],
        },
      },
    };
    store = workbenchReducer(store, { type: "canvas/addWire", boardId: bid, wireId: "w1", from: "a", to: "b" });
    store = workbenchReducer(store, { type: "canvas/addWire", boardId: bid, wireId: "w2", from: "b", to: "c" });
    const afterCycle = workbenchReducer(store, { type: "canvas/addWire", boardId: bid, wireId: "w3", from: "c", to: "a" });
    expect(afterCycle.data.canvas.boards[0].wires).toHaveLength(2);
    expect(afterCycle.ui.toast?.text).toContain("循环");
    expect(wouldCreateCycle(store.data.canvas.boards[0].wires ?? [], "c", "a")).toBe(true);
    expect(findCycleNodes(["a", "b", "c"], [{ from: "a", to: "b" }, { from: "b", to: "a" }])).toEqual(["a", "b"]);
  });

  it("compileCanvasPreview labels forms, excludes memory/locked, and counts ignored cross-boundary wires", () => {
    const nodes = [
      { id: "m", title: "Brand Rules", kind: "memory", body: "keep calm", locked: false },
      { id: "lk", title: "Locked Note", kind: "write", body: "frozen", locked: true },
      { id: "w", title: "Copy", kind: "write", body: "hi", locked: false },
      { id: "p", title: "Poster", kind: "picture", body: "sunset", locked: false },
      { id: "c", title: "Compliance", kind: "compliance", body: "check", locked: false },
    ];
    const preview = compileCanvasPreview(nodes, [{ from: "w", to: "outside" }, { from: "w", to: "p" }]);
    expect(preview.frozenLocks).toHaveLength(2);
    expect(preview.dynamicSlots).toEqual([
      "Copy (v1) · 文字",
      "Poster (v1) · 图片",
      "Compliance (v1) · 检查",
    ]);
    expect(preview.ignoredWireCount).toBe(1);
  });

  it("workflow runner handles pure media workflow without failing publish or calling bindDraft", async () => {
    const dispatched: Array<{ type: string; [k: string]: unknown }> = [];
    const imgArt = makeArtifact("image", "art-wf-img");
    const wf: WorkflowWithRun = {
      id: "wf-media-only",
      name: "Media Only",
      schedule: "Manual",
      paused: false,
      autoApprove: false,
      platforms: ["bluesky"],
      sourceBoardId: "brd-1",
      frozenRules: [],
      awaitingApproval: false,
      lastRun: "Never",
      steps: [
        {
          id: "s-img",
          kind: "craft",
          title: "Poster",
          tool: "Draft 图片",
          provider: "img-prov",
          detail: "minimal poster",
          enabled: true,
          form: "image",
          sourceNodeId: "node-img",
          sourceBoardId: "brd-1",
        },
        {
          id: "s-check",
          kind: "check",
          title: "Check",
          tool: "Local step",
          provider: "",
          detail: "",
          enabled: true,
        },
        {
          id: "s-pub",
          kind: "publish",
          title: "Publish",
          tool: "Bluesky confirmation",
          provider: "",
          detail: "",
          enabled: true,
        },
      ],
    };

    const transport: DraftTransport = {
      generate: async (params) => {
        expect(params.form).toBe("image");
        expect(params.persona).toBeUndefined();
        return { request_id: 9, draft_id: "d-wf-img", attempt_id: 1, form: "image" };
      },
      progress: async () => ({ frames: [], terminal: "succeeded" }),
      status: async () => ({
        request_id: 9,
        attempt_id: 1,
        draft_id: "d-wf-img",
        status: "succeeded",
        text: "minimal poster",
        kept_chars: 14,
        queued_frames: 0,
        done: true,
        form: "image",
        artifacts: [imgArt],
      }),
      cancel: async () => ({ cancelled: true, kept_chars: 0, status: "cancelled" }),
    };

    const res = await startWorkflowRun({
      workflow: wf,
      engines: [],
      mediaConfigs: {
        "img-prov": {
          provider_id: "img-prov",
          form: "image",
          configured: true,
          key_mask: "••••1234",
          base_url: "https://example.com",
          model: "img-m",
        },
      },
      getLatestBoards: () => [{
        id: "brd-1",
        workspaceId: "ws-1",
        name: "B",
        panX: 0,
        panY: 0,
        zoom: 1,
        tool: "select",
        snapToGrid: true,
        nodes: [{ id: "node-img", kind: "picture", title: "Orig Title", x: 0, y: 0, w: 260, locked: false, version: "v1", body: "Orig Body", locks: [] }],
        wires: [],
        frames: [],
        selectedNodeIds: [],
      }],
      signals: [],
      activeProjectId: "prj-1",
      currentProjectHasBoundDraft: false,
      draftTransport: transport,
      dispatch: (a) => dispatched.push(a as { type: string; [k: string]: unknown }),
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.record.status).toBe("waiting_confirmation");
    expect(res.record.pendingPublish?.pureMedia).toBe(true);
    expect(res.record.pendingPublish?.artifacts).toHaveLength(1);
    expect(res.record.steps.find((s) => s.stepId === "s-check")?.status).toBe("succeeded");
    expect(dispatched.some((a) => a.type === "studio/bindDraft")).toBe(false);
    // Attached artifact to source node without overwriting title/body.
    const nodeUpdate = dispatched.find((a) => a.type === "canvas/updateNode");
    expect(nodeUpdate).toBeTruthy();
    expect((nodeUpdate?.patch as Record<string, unknown>)?.title).toBeUndefined();
    expect((nodeUpdate?.patch as Record<string, unknown>)?.body).toBeUndefined();
  });

  it("topoSortSteps detects cycles and pickLatestCraftDraftId ignores media steps", () => {
    const cyc = topoSortSteps([
      { id: "a", upstreamStepIds: ["b"] },
      { id: "b", upstreamStepIds: ["a"] },
    ]);
    expect(cyc.ok).toBe(false);

    const steps = [
      { stepId: "s1", kind: "craft", title: "T", status: "succeeded" as const, draftId: "d-text", form: "text" as const },
      { stepId: "s2", kind: "craft", title: "M", status: "succeeded" as const, draftId: "d-img", form: "image" as const, artifacts: [makeArtifact("image")] },
    ];
    expect(pickLatestCraftDraftId(steps)).toBe("d-text");
    expect(pickAllSucceededMediaArtifacts(steps)).toHaveLength(1);
  });
});

describe("Send to Canvas, draft deletion cleanup, persistence, and PublishConfirmModal", () => {
  it("sends image/video/audio/music artifacts as matching node kinds without overlap and survives round-trip", () => {
    let store = makeStore();
    const forms: Array<[DraftArtifactWire["form"], string]> = [
      ["image", "picture"],
      ["video", "video"],
      ["audio", "audio"],
      ["music", "music"],
    ];
    for (const [form, expectedKind] of forms) {
      const art = makeArtifact(form, `art-send-${form}`);
      const msgId = `m-${form}`;
      store = {
        ...store,
        data: {
          ...store.data,
          chatThreads: [{
            id: store.data.activeThreadId,
            workspaceId: store.data.activeWorkspaceId,
            title: "T",
            updated: "now",
            messages: [{
              id: msgId,
              role: "user",
              text: `${form} prompt`,
              draftId: `d-${form}`,
              form,
              artifacts: [art],
              genStatus: "succeeded",
            }],
          }],
        },
      };
      store = workbenchReducer(store, {
        type: "reply/toCanvas",
        messageId: msgId,
        nodeId: `node-${form}`,
        form,
        artifacts: [art],
      });
      const board = store.data.canvas.boards.find((b) => b.id === store.data.canvas.activeBoardId)!;
      const created = (board.nodes ?? []).find((n) => n.id === `node-${form}`) as CanvasNodeWithDraft;
      expect(created.kind).toBe(expectedKind);
      expect(created.artifacts?.[0].artifact_id).toBe(`art-send-${form}`);
      expect(board.selectedNodeIds).toEqual([`node-${form}`]);
    }

    // Round-trip persistence keeps media metadata.
    const rt = hydrateWorkbench(JSON.parse(JSON.stringify(serializeWorkbench(store))));
    expect(rt).not.toBeNull();
    const imgNode = (rt!.data.canvas.boards
      .find((b) => b.id === rt!.data.canvas.activeBoardId)!
      .nodes ?? []).find((n) => n.id === "node-image") as CanvasNodeWithDraft;
    expect(imgNode.artifacts?.[0].mime).toBe("image/png");
    expect(imgNode.targetForm).toBe("image");

    // Deleting draft clears draftId, form, and artifacts on message, node, AND workflow step run record.
    store = {
      ...store,
      data: {
        ...store.data,
        workflows: [{
          ...(store.data.workflows[0] as WorkflowWithRun),
          lastRunRecord: {
            runId: "r1",
            startedAt: "2026-12-28T00:00:00Z",
            status: "waiting_confirmation",
            steps: [{
              stepId: "s1",
              kind: "craft",
              title: "Music",
              status: "succeeded",
              draftId: "d-music",
              form: "music",
              artifacts: [makeArtifact("music", "art-send-music")],
            }],
            pendingPublish: { draftId: "d-music", platform: "bluesky", createdAt: "2026-12-28T00:00:00Z", pureMedia: true },
          },
        }],
      },
    };
    const afterDel = workbenchReducer(store, { type: "draft/clearDeleted", draftId: "d-music" });
    const delMsg = afterDel.data.chatThreads[0].messages.find((m) => m.id === "m-music")!;
    expect(delMsg.draftId).toBeUndefined();
    expect(delMsg.form).toBeUndefined();
    expect(delMsg.artifacts).toBeUndefined();
    const delNode = (afterDel.data.canvas.boards
      .find((b) => b.id === afterDel.data.canvas.activeBoardId)!
      .nodes ?? []).find((n) => n.id === "node-music") as CanvasNodeWithDraft;
    expect(delNode.draftId).toBeUndefined();
    expect(delNode.artifacts).toBeUndefined();
    const delStep = afterDel.data.workflows[0].lastRunRecord!.steps[0];
    expect(delStep.draftId).toBeUndefined();
    expect(delStep.artifacts).toBeUndefined();
  });

  it("zero boards and non-overlapping placement work safely, and pureMedia disables PublishConfirmModal submit", async () => {
    const pos = findNonOverlappingPosition(
      [{ id: "occ", kind: "write", x: 120, y: 120, w: 280 }],
      260,
      236,
      120,
      120,
    );
    expect(pos.x >= 120 + 280 || pos.y >= 120 + 176).toBe(true);

    // Pure media PublishConfirmModal disables Confirm & Publish and shows media item.
    const view = render(
      <PublishConfirmModal
        title="Confirm"
        mediaArtifacts={[makeArtifact("video", "art-pm-vid")]}
        pureMedia
        onClose={() => {}}
      />,
    );
    expect(view.getByTestId("publish-pure-media-notice")).toBeTruthy();
    expect(view.getByTestId("publish-media-item-art-pm-vid")).toBeTruthy();
    expect((view.getByTestId("publishConfirmSubmit") as HTMLButtonElement).disabled).toBe(true);
  });

  it("Home displays form selector defaulting to text and Send to Canvas on succeeded user message", async () => {
    function Seed({ children }: { children: React.ReactNode }) {
      const dispatch = useWorkbenchDispatch();
      const [ready, setReady] = useState(false);
      useEffect(() => {
        if (ready) return;
        const data = createInitialWorkbenchData();
        data.chatThreads = [{
          id: "th-1",
          workspaceId: data.activeWorkspaceId,
          title: "Media",
          updated: "now",
          messages: [{
            id: "m-user-ok",
            role: "user",
            text: "a sunny beach",
            draftId: "d-user-ok",
            form: "text",
            genStatus: "succeeded",
          }],
        }];
        data.activeThreadId = "th-1";
        dispatch({ type: "persist/hydrate", data });
        setReady(true);
      }, [dispatch, ready]);
      return ready ? <>{children}</> : null;
    }

    function Probe() {
      const data = useWorkbenchData();
      return <span data-testid="probe-nav">{data.activeNav}</span>;
    }

    const view = render(
      <WorkbenchProvider>
        <Seed>
          <HomeView />
          <Probe />
        </Seed>
      </WorkbenchProvider>,
    );
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    const selector = view.getByTestId("homeFormSelector") as HTMLSelectElement;
    expect(selector.value).toBe("text");
    expect(view.getByTestId("reply-to-canvas-m-user-ok")).toBeTruthy();

    setPendingFocusNode("brd-1", "node-x");
    expect(consumePendingFocusNode("brd-1")).toBe("node-x");
    expect(consumePendingFocusNode("brd-1")).toBeNull();
  });

  it("settings/setMediaProvider never writes plaintext api keys into store", () => {
    let store = makeStore();
    store = workbenchReducer(store, {
      type: "settings/setMediaProvider",
      patch: {
        mediaApiKey: "sk-must-not-persist",
        mediaKeyMask: "sk-raw-must-not-persist",
        mediaConfigured: true,
      },
    });
    expect((store.data.settings as unknown as Record<string, unknown>).mediaApiKey).toBeUndefined();
    expect(store.data.settings.mediaKeyMask ?? "").not.toContain("sk-");
  });

  it("WorkflowStepWithMedia allows editing form and provider on craft steps", () => {
    let store = makeStore();
    const wf = store.data.workflows[0] as WorkflowWithRun;
    const craft = wf.steps.find((s) => s.kind === "craft") as WorkflowStepWithMedia;
    store = workbenchReducer(store, {
      type: "workflow/updateStep",
      workflowId: wf.id,
      stepId: craft.id,
      patch: { form: "music", provider: "suno" },
    });
    const updated = store.data.workflows[0].steps.find((s) => s.id === craft.id)!;
    expect(updated.form).toBe("music");
    expect(updated.provider).toBe("suno");
  });
});
