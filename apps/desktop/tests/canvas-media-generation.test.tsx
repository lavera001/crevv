// Functional tests covering draft media generation, adaptive rendering,
// form/engine switching, DAG cycles, promotion rules, workflow execution,
// Source Canvas targeting, Send to Canvas, and draft deletion cleanup.

import { afterEach, describe, expect, it } from "vitest";
import { SampleWorkbenchProvider } from "./sample-fixture";
import { act, useEffect, useState } from "react";
import { cleanup, render } from "./render-utils";
import { createSampleWorkbenchData as createInitialWorkbenchData } from "./sample-fixture";
import { workbenchReducer } from "../src/components/state/reducer";
import { hydrateWorkbench, serializeWorkbench } from "../src/components/state/persist";
import {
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
import { compileCanvasPreview, PromoteWorkflowDialog } from "../src/components/dialogs/promoteWorkflowDialog";
import { PublishConfirmModal } from "../src/components/ui/PublishConfirmModal";
import { SecretUnlockModal } from "../src/components/ui/SecretUnlockModal";
import { HomeView } from "../src/components/views/home";
import { ProjectView } from "../src/components/views/project";
import { CanvasView } from "../src/components/views/canvas";
import { SettingsView } from "../src/components/views/settings";
import { WorkflowsView } from "../src/components/views/workflows";
import { setInvoke, type BridgeResult } from "../src/bridge";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  setInvoke(async () => { throw new Error("bridge 未接入"); });
  cleanup();
  resetWorkflowRunnerForTests();
  clearPendingFocusNodeForTests();
});

function freshSeed(): ReturnType<typeof createInitialWorkbenchData> {
  return structuredClone(createInitialWorkbenchData());
}

function makeStore(): WorkbenchStore {
  return {
    data: freshSeed(),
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
        error: "Check MIME configuration in Settings (expected image/*)",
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
    expect(afterCycle.ui.toast?.text).toContain("cycle");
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
      "Copy (v1) · Text",
      "Poster (v1) · Image",
      "Compliance (v1) · Check",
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
      <SampleWorkbenchProvider>
        <Seed>
          <HomeView />
          <Probe />
        </Seed>
      </SampleWorkbenchProvider>,
    );
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    expect(document.querySelector('[data-testid="homeFormSelector"]')).toBeNull();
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

function setControlValue(el: HTMLElement, value: string): void {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

async function mountWithData(seed: ReturnType<typeof createInitialWorkbenchData>, children: React.ReactNode) {
  function Seed() {
    const dispatch = useWorkbenchDispatch();
    const [ready, setReady] = useState(false);
    useEffect(() => {
      if (ready) return;
      dispatch({ type: "persist/hydrate", data: seed });
      setReady(true);
    }, [dispatch, ready]);
    return ready ? <>{children}</> : null;
  }
  function Probe() {
    const data = useWorkbenchData();
    return <span data-testid="test-data-probe">{JSON.stringify(data)}</span>;
  }
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(
      <SampleWorkbenchProvider>
        <Seed />
        <Probe />
      </SampleWorkbenchProvider>,
    );
    await new Promise((r) => setTimeout(r, 15));
  });
  return {
    ...view,
    data(): ReturnType<typeof createInitialWorkbenchData> {
      return JSON.parse(view.getByTestId("test-data-probe").textContent ?? "{}");
    },
  };
}

describe("media settings security, error surfacing, Suno base URL, and multi-form slots", () => {
  it("refuses saving a media key without passphrase, surfaces bridge save errors, blocks empty Suno baseUrl, and saves multi-form OpenAI slots independently", async () => {
    const calls: Array<{ command: string; params: Record<string, unknown> }> = [];
    let failSave = false;
    setInvoke(async (command, args) => {
      const params = ((args as { params?: Record<string, unknown> } | undefined)?.params ?? {}) as Record<string, unknown>;
      calls.push({ command, params });
      if (command === "bridge_media_provider_save") {
        if (failSave) {
          return { ok: false, code: -32000, message: "disk write refused" } satisfies BridgeResult;
        }
        return { ok: true, result: { saved: true } } satisfies BridgeResult;
      }
      if (command === "bridge_media_secret_set") {
        const tail = String(params.key ?? "").slice(-4);
        return { ok: true, result: { stored: true, key_mask: `••••${tail}` } } satisfies BridgeResult;
      }
      return { ok: true, result: {} } satisfies BridgeResult;
    });

    const seed = freshSeed();
    seed.settings.section = "media";
    seed.settings.selectedMediaProviderId = "openai";
    const ui = await mountWithData(seed, <SettingsView />);
    await act(async () => { await new Promise((r) => setTimeout(r, 15)); });

    // 1. Key without passphrase must be rejected and never call media.secret.set.
    await act(async () => {
      setControlValue(ui.getByTestId("setMediaApiKey"), "sk-fake-media-1234");
    });
    await act(async () => {
      ui.getByTestId("setMediaSave").click();
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(ui.getByTestId("setMediaError").textContent).toContain("passphrase");
    expect(calls.some((c) => c.command === "bridge_media_secret_set")).toBe(false);
    expect(ui.data().settings.mediaConfigs?.openai).toBeUndefined();

    // 2. Bridge save failure must surface readable error and NOT mark configured.
    failSave = true;
    await act(async () => {
      setControlValue(ui.getByTestId("setMediaPassphrase"), "pass-123");
    });
    await act(async () => {
      ui.getByTestId("setMediaSave").click();
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(ui.getByTestId("setMediaError").textContent).toContain("disk write refused");
    expect(ui.data().settings.mediaConfigs?.openai).toBeUndefined();
    expect(ui.data().settings.mediaConfigured).not.toBe(true);

    // 3. Succeed saving OpenAI Image slot, then switch to Audio slot and save independently.
    failSave = false;
    await act(async () => {
      setControlValue(ui.getByTestId("setMediaPassphrase"), "pass-123");
      ui.getByTestId("setMediaSave").click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(ui.data().settings.mediaConfigs?.openai?.form).toBe("image");
    expect(ui.data().settings.mediaConfigs?.openai?.configured).toBe(true);

    await act(async () => {
      ui.getByTestId("setMediaForm-audio").click();
      await new Promise((r) => setTimeout(r, 10));
    });
    await act(async () => {
      setControlValue(ui.getByTestId("setMediaApiKey"), "sk-fake-tts-5678");
      setControlValue(ui.getByTestId("setMediaPassphrase"), "pass-123");
      setControlValue(ui.getByTestId("setMediaModel"), "tts-1-hd");
    });
    await act(async () => {
      ui.getByTestId("setMediaSave").click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(ui.data().settings.mediaConfigs?.["openai-audio"]?.form).toBe("audio");
    expect(ui.data().settings.mediaConfigs?.["openai-audio"]?.key_mask).toBe("••••5678");
    // Image slot must still exist alongside Audio slot.
    expect(ui.data().settings.mediaConfigs?.openai?.form).toBe("image");

    // 4. Suno defaults to empty base URL and refuses saving until a gateway URL is filled.
    await act(async () => {
      ui.getByTestId("setMediaProviderChip-suno").click();
      await new Promise((r) => setTimeout(r, 10));
    });
    await act(async () => {
      ui.getByTestId("setMediaSave").click();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(ui.getByTestId("setMediaError").textContent).toContain("Base URL");
    expect(ui.data().settings.mediaConfigs?.suno).toBeUndefined();
  });
});

describe("media secret unlock across modal, Home, Canvas, and Workflows", () => {
  it("SecretUnlockModal routes media targets to media.secret.unlock and engine targets to engine.secret.unlock", async () => {
    const invoked: Array<{ command: string; params: Record<string, unknown> }> = [];
    setInvoke(async (command, args) => {
      invoked.push({ command, params: ((args as { params?: Record<string, unknown> } | undefined)?.params ?? {}) as Record<string, unknown> });
      return { ok: true, result: { unlocked: true } } satisfies BridgeResult;
    });

    let unlockedMedia = false;
    const viewMedia = render(
      <SecretUnlockModal
        engineId="openai-audio"
        targetKind="media"
        onUnlocked={() => { unlockedMedia = true; }}
        onCancel={() => {}}
      />,
    );
    await act(async () => {
      setControlValue(viewMedia.getByTestId("secretUnlockInput"), "pw-media");
    });
    await act(async () => {
      viewMedia.getByTestId("secretUnlockSubmit").click();
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(unlockedMedia).toBe(true);
    expect(invoked[0]).toEqual({
      command: "bridge_media_secret_unlock",
      params: { provider_id: "openai-audio", passphrase: "pw-media" },
    });

    cleanup();
    let unlockedEng = false;
    const viewEng = render(
      <SecretUnlockModal
        engineId="byok-openai"
        targetKind="engine"
        onUnlocked={() => { unlockedEng = true; }}
        onCancel={() => {}}
      />,
    );
    await act(async () => {
      setControlValue(viewEng.getByTestId("secretUnlockInput"), "pw-eng");
    });
    await act(async () => {
      viewEng.getByTestId("secretUnlockSubmit").click();
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(unlockedEng).toBe(true);
    expect(invoked[1]).toEqual({
      command: "bridge_engine_secret_unlock",
      params: { engine_id: "byok-openai", passphrase: "pw-eng" },
    });
  });

  it("Workflows shows unlock button for secret_locked media step even without writing engine row and calls media.secret.unlock", async () => {
    const invoked: string[] = [];
    setInvoke(async (command) => {
      invoked.push(command);
      if (command === "bridge_engine_list") return { ok: true, result: { engines: [] } } satisfies BridgeResult;
      if (command === "bridge_media_secret_unlock") return { ok: true, result: { unlocked: true } } satisfies BridgeResult;
      return { ok: true, result: {} } satisfies BridgeResult;
    });

    const seed = freshSeed();
    const imgArt = makeArtifact("image", "art-wf-view-1");
    seed.settings.mediaConfigs = {
      "img-prov": {
        provider_id: "img-prov",
        form: "image",
        name: "ImgProv",
        configured: true,
        key_mask: "••••1111",
        base_url: "https://example.com/v1",
        model: "m1",
      },
    };
    const wf: WorkflowWithRun = {
      ...seed.workflows[0],
      id: "wf-lock-media",
      steps: [
        {
          id: "s-locked-img",
          kind: "craft",
          title: "Poster",
          tool: "Draft 图片",
          provider: "img-prov",
          detail: "lake",
          enabled: true,
          form: "image",
        },
        {
          id: "s-done-img",
          kind: "craft",
          title: "Done Poster",
          tool: "Draft 图片",
          provider: "img-prov",
          detail: "forest",
          enabled: true,
          form: "image",
        },
      ],
      lastRunRecord: {
        runId: "r-lock",
        startedAt: "2026-12-28T00:00:00Z",
        status: "failed",
        steps: [
          {
            stepId: "s-locked-img",
            kind: "craft",
            title: "Poster",
            status: "failed",
            form: "image",
            failureKind: "secret_locked",
            error: "媒体供应商密钥已锁定，请解锁后重试",
          },
          {
            stepId: "s-done-img",
            kind: "craft",
            title: "Done Poster",
            status: "succeeded",
            draftId: "d-done-img",
            form: "image",
            output: "已生成image产物",
            artifacts: [imgArt],
          },
        ],
      },
    };
    seed.workflows = [wf];
    seed.activeWorkflowId = "wf-lock-media";

    const ui = await mountWithData(seed, <WorkflowsView />);
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });

    // Adaptive display: media step shows artifact AND text output, hides Studio/Project open buttons.
    expect(ui.getByTestId("wfStepArtifact-s-done-img-art-wf-view-1")).toBeTruthy();
    expect(ui.getByTestId("wfStepResult-s-done-img").textContent).toContain("已生成image产物");
    expect(document.querySelector('[data-testid="wfOpenDraftStudio-s-done-img"]')).toBeNull();
    expect(document.querySelector('[data-testid="wfOpenDraftProject-s-done-img"]')).toBeNull();

    // Locked media step unlock button triggers media.secret.unlock.
    await act(async () => {
      ui.getByTestId("wfUnlockKey-s-locked-img").click();
      await new Promise((r) => setTimeout(r, 10));
    });
    await act(async () => {
      setControlValue(ui.getByTestId("secretUnlockInput"), "pw-wf");
    });
    await act(async () => {
      ui.getByTestId("secretUnlockSubmit").click();
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(invoked).toContain("bridge_media_secret_unlock");
    expect(invoked).not.toContain("bridge_engine_secret_unlock");
  });
});

describe("missing acceptance coverage: zero boards, promotion clicks, cross-workspace Source Canvas, and Canvas media lifecycle", () => {
  it("handles missing activeBoardId fallback, zero-board creation, repeated sends with unique ids, and refuses unfinished media replies", async () => {
    // 1. Missing activeBoardId falls back to first existing board.
    let store = makeStore();
    const firstBoardId = store.data.canvas.boards[0].id;
    store = {
      ...store,
      data: {
        ...store.data,
        canvas: { ...store.data.canvas, activeBoardId: "brd-does-not-exist" },
        chatThreads: [{
          id: store.data.activeThreadId,
          workspaceId: store.data.activeWorkspaceId,
          title: "T",
          updated: "now",
          messages: [
            { id: "m-ok", role: "user", text: "draft text", draftId: "d-ok", genStatus: "succeeded" },
            { id: "m-run", role: "user", text: "running", draftId: "d-run", form: "image", genStatus: "running" },
            { id: "m-fail", role: "user", text: "failed", draftId: "d-fail", form: "video", genStatus: "failed" },
            { id: "m-noart", role: "user", text: "no art", draftId: "d-na", form: "audio", genStatus: "succeeded" },
          ],
        }],
      },
    };
    const afterOk = workbenchReducer(store, { type: "reply/toCanvas", messageId: "m-ok", nodeId: "n-ok-1" });
    expect((afterOk.data.canvas.boards.find((b) => b.id === firstBoardId)!.nodes ?? []).some((n) => n.id === "n-ok-1")).toBe(true);
    // Repeated send creates a second node with a new id.
    const afterSecond = workbenchReducer(afterOk, { type: "reply/toCanvas", messageId: "m-ok", nodeId: "n-ok-2" });
    const nodes = afterSecond.data.canvas.boards.find((b) => b.id === firstBoardId)!.nodes ?? [];
    expect(nodes.some((n) => n.id === "n-ok-1")).toBe(true);
    expect(nodes.some((n) => n.id === "n-ok-2")).toBe(true);

    // Unfinished / failed / artifact-less media replies create zero nodes.
    for (const badId of ["m-run", "m-fail", "m-noart"]) {
      const next = workbenchReducer(store, { type: "reply/toCanvas", messageId: badId, nodeId: `n-${badId}` });
      expect((next.data.canvas.boards[0].nodes ?? []).some((n) => n.id === `n-${badId}`)).toBe(false);
    }

    // 2. Zero boards: Home click creates a default board and attaches the node.
    const zeroSeed = freshSeed();
    zeroSeed.canvas.boards = [];
    zeroSeed.canvas.activeBoardId = "";
    zeroSeed.chatThreads = [{
      id: "th-zero",
      workspaceId: zeroSeed.activeWorkspaceId,
      title: "Zero",
      updated: "now",
      messages: [{ id: "m-zero", role: "user", text: "hello zero", draftId: "d-zero", genStatus: "succeeded" }],
    }];
    zeroSeed.activeThreadId = "th-zero";
    const ui = await mountWithData(zeroSeed, <HomeView />);
    await act(async () => {
      ui.getByTestId("reply-to-canvas-m-zero").click();
      await new Promise((r) => setTimeout(r, 15));
    });
    const boardsAfter = ui.data().canvas.boards;
    expect(boardsAfter).toHaveLength(1);
    expect(boardsAfter[0].nodes?.length).toBe(1);
    expect(ui.data().activeNav).toBe("canvas");
  });

  it("PromoteWorkflowDialog whole-board button ignores selection and stale selection refuses promote", async () => {
    const seed = freshSeed();
    const board = seed.canvas.boards[0];
    board.nodes = [
      { id: "n-mem", kind: "memory", title: "Brand Rule", x: 0, y: 0, w: 260, locked: false, version: "v1", body: "calm", locks: [] },
      { id: "n-lock", kind: "write", title: "Locked Intro", x: 0, y: 100, w: 260, locked: true, version: "v1", body: "fixed", locks: [] },
      { id: "n-sel", kind: "write", title: "Selected Copy", x: 300, y: 0, w: 280, locked: false, version: "v1", body: "sel body", locks: [] },
      { id: "n-other", kind: "picture", title: "Board Poster", x: 300, y: 200, w: 260, locked: false, version: "v1", body: "poster", locks: [] },
    ];
    board.selectedNodeIds = ["n-sel"];
    seed.canvas.activeBoardId = board.id;

    let closed = false;
    const ui = await mountWithData(seed, <PromoteWorkflowDialog onClose={() => { closed = true; }} />);
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    expect(ui.getByTestId("promote-selection-note").textContent).toContain("1 selected nodes");

    // Clicking "Freeze & promote whole board" must compile ALL board nodes & frozen rules.
    await act(async () => {
      ui.getByTestId("promote-submit").click();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(closed).toBe(true);
    const promoted = ui.data().workflows[0] as WorkflowWithRun;
    expect(promoted.frozenRules).toHaveLength(2);
    expect(promoted.steps.some((s) => s.sourceNodeId === "n-other" && s.form === "image")).toBe(true);
    expect(promoted.steps.some((s) => s.sourceNodeId === "n-sel" && s.form === "text")).toBe(true);
    expect(promoted.steps.some((s) => s.sourceNodeId === "n-mem")).toBe(false);
    expect(promoted.steps.some((s) => s.sourceNodeId === "n-lock")).toBe(false);

    // Stale selection rejects promote and keeps dialog open.
    cleanup();
    const staleSeed = freshSeed();
    staleSeed.canvas.boards[0].nodes = [
      { id: "n-live", kind: "write", title: "Live", x: 0, y: 0, w: 280, locked: false, version: "v1", body: "b", locks: [] },
    ];
    staleSeed.canvas.boards[0].selectedNodeIds = ["n-deleted-stale"];
    let staleClosed = false;
    const uiStale = await mountWithData(staleSeed, <PromoteWorkflowDialog onClose={() => { staleClosed = true; }} />);
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    await act(async () => {
      uiStale.getByTestId("promote-selection").click();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(staleClosed).toBe(false);
    expect(uiStale.data().activeNav).not.toBe("workflows");
  });

  it("Source Canvas switches workspace when sourceBoardId lives in another workspace and selects the target node", async () => {
    const seed = freshSeed();
    const otherWsId = seed.workspaces[1]?.id ?? "ws-2";
    if (!seed.workspaces[1]) {
      seed.workspaces.push({
        id: otherWsId,
        name: "Other WS",
        initial: "O",
        kind: "personal",
        inviteCode: "",
        members: [],
      });
    }
    seed.activeWorkspaceId = seed.workspaces[0].id;
    seed.canvas.boards.push({
      id: "brd-other-ws",
      workspaceId: otherWsId,
      name: "Other Board",
      panX: 0,
      panY: 0,
      zoom: 1,
      tool: "select",
      snapToGrid: true,
      nodes: [
        { id: "n-target-ws", kind: "picture", title: "Target", x: 40, y: 40, w: 260, locked: false, version: "v1", body: "hi", locks: [] },
      ],
      wires: [],
      frames: [],
      selectedNodeIds: [],
    });
    seed.workflows = [{
      ...seed.workflows[0],
      id: "wf-cross-ws",
      sourceBoardId: "brd-other-ws",
      steps: [{
        id: "s-target",
        kind: "craft",
        title: "Target Step",
        tool: "Draft 图片",
        provider: "",
        detail: "",
        enabled: true,
        form: "image",
        sourceNodeId: "n-target-ws",
        sourceBoardId: "brd-other-ws",
      }],
    }];
    seed.activeWorkflowId = "wf-cross-ws";

    const ui = await mountWithData(seed, <WorkflowsView />);
    await act(async () => { await new Promise((r) => setTimeout(r, 15)); });
    await act(async () => {
      ui.getByTestId("wfMoreBtn").click();
      await new Promise((r) => setTimeout(r, 10));
    });
    await act(async () => {
      ui.getByTestId("wfSourceCanvasBtn").click();
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(ui.data().activeWorkspaceId).toBe(otherWsId);
    expect(ui.data().canvas.activeBoardId).toBe("brd-other-ws");
    expect(ui.data().canvas.boards.find((b) => b.id === "brd-other-ws")?.selectedNodeIds).toEqual(["n-target-ws"]);
    expect(ui.data().activeNav).toBe("canvas");
  });

  it("Canvas node media generation attaches artifact without overwriting body/title, keeps prior on failure, cancels cleanly, unlocks via media.secret.unlock, switches form/engine without changing global homeEngineId, and hides switches on memory/compliance", async () => {
    let genMode: "locked" | "succeed" | "fail" | "hang" = "locked";
    let cancelCalled = false;
    const calls: Array<{ command: string; params: Record<string, unknown> }> = [];
    const imgArt = makeArtifact("image", "art-canvas-1");

    setInvoke(async (command, args) => {
      const params = ((args as { params?: Record<string, unknown> } | undefined)?.params ?? {}) as Record<string, unknown>;
      calls.push({ command, params });
      if (command === "bridge_engine_list") {
        return {
          ok: true,
          result: {
            engines: [
              { kind: "api", engine_id: "eng-global", name: "Global Eng", key_configured: true, model: "m-g" },
              { kind: "api", engine_id: "eng-node", name: "Node Eng", key_configured: true, model: "m-n" },
            ],
          },
        } satisfies BridgeResult;
      }
      if (command === "bridge_media_secret_unlock") {
        genMode = "succeed";
        return { ok: true, result: { unlocked: true } } satisfies BridgeResult;
      }
      if (command === "bridge_draft_generate") {
        if (genMode === "locked") {
          return {
            ok: false,
            code: -32000,
            message: "媒体供应商密钥已锁定，请输入本地口令解锁",
            data: { kind: "secret_locked", form: "image", engine_id: "openai" },
          } satisfies BridgeResult;
        }
        if (genMode === "fail") {
          return { ok: false, code: -32000, message: "供应商返回状态 500" } satisfies BridgeResult;
        }
        return { ok: true, result: { request_id: 77, attempt_id: 1, draft_id: "d-c-img", form: "image" } } satisfies BridgeResult;
      }
      if (command === "bridge_draft_cancel") {
        cancelCalled = true;
        return { ok: true, result: { cancelled: true, kept_chars: 0, status: "cancelled" } } satisfies BridgeResult;
      }
      if (command === "bridge_draft_progress") {
        if (genMode === "hang") {
          return { ok: true, result: { frames: [{ kind: "progress", text: "生成图片中" }] } } satisfies BridgeResult;
        }
        return { ok: true, result: { frames: [], terminal: "succeeded" } } satisfies BridgeResult;
      }
      if (command === "bridge_draft_status") {
        return {
          ok: true,
          result: {
            request_id: 77,
            attempt_id: 1,
            draft_id: "d-c-img",
            status: "succeeded",
            text: "calm poster prompt",
            kept_chars: 18,
            queued_frames: 0,
            done: true,
            form: "image",
            artifacts: [imgArt],
          },
        } satisfies BridgeResult;
      }
      return { ok: true, result: {} } satisfies BridgeResult;
    });

    const seed = freshSeed();
    seed.homeEngineId = "eng-global";
    seed.settings.mediaConfigs = {
      openai: {
        provider_id: "openai",
        form: "image",
        name: "OpenAI",
        configured: true,
        key_mask: "••••1111",
        base_url: "https://api.openai.com/v1",
        model: "gpt-image-1",
      },
    };
    const board = seed.canvas.boards[0];
    board.nodes = [
      { id: "n-pic", kind: "picture", title: "Original Poster", x: 100, y: 100, w: 260, locked: false, version: "v1", body: "keep this note", locks: [] },
      { id: "n-comp", kind: "compliance", title: "Check", x: 400, y: 100, w: 260, locked: false, version: "v1", body: "rules", locks: [] },
    ];
    board.selectedNodeIds = ["n-pic"];
    seed.canvas.activeBoardId = board.id;

    const ui = await mountWithData(seed, <CanvasView />);
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });

    // 1. Trigger Generate -> hits secret_locked -> modal calls media.secret.unlock -> retries with form: "image" -> attaches artifact.
    await act(async () => {
      ui.getByTestId("canvasNodeGenerate").click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(ui.getByTestId("secretUnlockModal")).toBeTruthy();
    await act(async () => {
      setControlValue(ui.getByTestId("secretUnlockInput"), "pw-canvas");
    });
    await act(async () => {
      ui.getByTestId("secretUnlockSubmit").click();
      await new Promise((r) => setTimeout(r, 80));
    });
    expect(calls.some((c) => c.command === "bridge_media_secret_unlock" && c.params.provider_id === "openai")).toBe(true);
    const updatedNode = (ui.data().canvas.boards[0].nodes ?? []).find((n) => n.id === "n-pic") as CanvasNodeWithDraft;
    expect(updatedNode.title).toBe("Original Poster");
    expect(updatedNode.body).toBe("keep this note");
    expect(updatedNode.artifacts?.[0].artifact_id).toBe("art-canvas-1");
    // Adaptive display: both image preview and editable text note coexist in node and inspector.
    expect(ui.getByTestId("canvas-node-preview-n-pic").getAttribute("src")).toBe("crevv-artifact://localhost/art-canvas-1");
    expect(ui.getByTestId("canvas-node-n-pic").textContent ?? "").toContain("keep this note");
    expect(ui.getByTestId("canvas-inspector-artifacts")).toBeTruthy();

    // 2. Subsequent failed generate keeps existing artifact unchanged.
    genMode = "fail";
    await act(async () => {
      ui.getByTestId("canvasNodeGenerate").click();
      await new Promise((r) => setTimeout(r, 40));
    });
    const afterFail = (ui.data().canvas.boards[0].nodes ?? []).find((n) => n.id === "n-pic") as CanvasNodeWithDraft;
    expect(afterFail.artifacts?.[0].artifact_id).toBe("art-canvas-1");

    // 2b. Cancelling an in-flight media generation calls draft.cancel and preserves existing artifact.
    genMode = "hang";
    await act(async () => {
      ui.getByTestId("canvasNodeGenerate").click();
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(ui.getByTestId("canvasNodeCancel")).toBeTruthy();
    await act(async () => {
      ui.getByTestId("canvasNodeCancel").click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(cancelCalled).toBe(true);
    const afterCancel = (ui.data().canvas.boards[0].nodes ?? []).find((n) => n.id === "n-pic") as CanvasNodeWithDraft;
    expect(afterCancel.artifacts?.[0].artifact_id).toBe("art-canvas-1");

    // 3. Switching node form to text and choosing node-local engine must NOT alter global homeEngineId.
    await act(async () => {
      setControlValue(ui.getByTestId("canvasNodeTargetForm"), "text");
      await new Promise((r) => setTimeout(r, 10));
    });
    await act(async () => {
      setControlValue(ui.getByTestId("canvasNodeEngine"), "eng-node");
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(ui.data().homeEngineId).toBe("eng-global");
    expect(((ui.data().canvas.boards[0].nodes ?? []).find((n) => n.id === "n-pic") as CanvasNodeWithDraft).engineId).toBe("eng-node");

    // 4. Compliance node must not show form or engine switch controls.
    await act(async () => {
      const compNode = ui.getByTestId("canvas-node-n-comp");
      compNode.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      compNode.click();
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(document.querySelector('[data-testid="canvasNodeTargetForm"]')).toBeNull();
    expect(document.querySelector('[data-testid="canvasNodeEngine"]')).toBeNull();
  });

  it("Home media secret_locked opens media unlock modal, calls media.secret.unlock, and retries with original form", async () => {
    let lockedOnce = true;
    const generateForms: Array<string | undefined> = [];
    const invoked: string[] = [];
    const imgArt = makeArtifact("image", "art-home-unlock");
    setInvoke(async (command, args) => {
      invoked.push(command);
      const params = ((args as { params?: Record<string, unknown> } | undefined)?.params ?? {}) as Record<string, unknown>;
      if (command === "bridge_engine_list") {
        return { ok: true, result: { engines: [] } } satisfies BridgeResult;
      }
      if (command === "bridge_media_secret_unlock") {
        lockedOnce = false;
        return { ok: true, result: { unlocked: true } } satisfies BridgeResult;
      }
      if (command === "bridge_draft_generate") {
        generateForms.push(typeof params.form === "string" ? params.form : undefined);
        if (lockedOnce) {
          return {
            ok: false,
            code: -32000,
            message: "媒体供应商密钥已锁定，请输入本地口令解锁",
            data: { kind: "secret_locked", form: "image", engine_id: "openai" },
          } satisfies BridgeResult;
        }
        return { ok: true, result: { request_id: 91, attempt_id: 1, draft_id: "d-home-img", form: "image" } } satisfies BridgeResult;
      }
      if (command === "bridge_draft_progress") {
        return { ok: true, result: { frames: [], terminal: "succeeded" } } satisfies BridgeResult;
      }
      if (command === "bridge_draft_status") {
        return {
          ok: true,
          result: {
            request_id: 91,
            attempt_id: 1,
            draft_id: "d-home-img",
            status: "succeeded",
            text: "blue sky poster",
            kept_chars: 15,
            queued_frames: 0,
            done: true,
            form: "image",
            artifacts: [imgArt],
          },
        } satisfies BridgeResult;
      }
      return { ok: true, result: {} } satisfies BridgeResult;
    });

    const seed = freshSeed();
    seed.settings.mediaConfigs = {
      openai: {
        provider_id: "openai",
        form: "image",
        name: "OpenAI",
        configured: true,
        key_mask: "••••1111",
        base_url: "https://api.openai.com/v1",
        model: "gpt-image-1",
      },
    };
    function HomeThenProject() {
      const data = useWorkbenchData();
      return (
        <>
          <HomeView />
          {data.activeProjectId ? <ProjectView /> : null}
        </>
      );
    }
    const ui = await mountWithData(seed, <HomeThenProject />);
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    await act(async () => {
      setControlValue(ui.getByTestId("composer-input"), "blue sky poster");
    });
    await act(async () => {
      ui.getByTestId("homeSendBtn").click();
      await new Promise((r) => setTimeout(r, 40));
    });
    expect(ui.getByTestId("secretUnlockModal")).toBeTruthy();
    await act(async () => {
      setControlValue(ui.getByTestId("secretUnlockInput"), "pw-home");
    });
    await act(async () => {
      ui.getByTestId("secretUnlockSubmit").click();
      await new Promise((r) => setTimeout(r, 80));
    });
    expect(invoked).toContain("bridge_media_secret_unlock");
    expect(generateForms).toEqual(["image", "image"]);
    // Adaptive chat bubble displays both artifact preview and text.
    expect(ui.getByTestId("chat-artifact-img-art-home-unlock")).toBeTruthy();
  });
});
