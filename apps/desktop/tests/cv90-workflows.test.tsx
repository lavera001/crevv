// CV-90 Workflows real sequential execution, fail-closed publish reconciliation,
// persistence, undo preservation, and v0.9 unknown_outcome regression tests.
// Offline mocks only: no real network, no real keys, no real user data dirs.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SampleWorkbenchProvider } from "./sample-fixture";
import { act, type ReactNode } from "react";
import { BridgeCallError, currentInvoke, setInvoke, type BridgeResult } from "../src/bridge";
import { createSampleWorkbenchData as createInitialWorkbenchData } from "./sample-fixture";
import {
  CORRUPTION_NOTICE,
  loadWorkbench,
  resetLocalSaveForTests,
  setNoticeSink,
  WORKBENCH_READ_COMMAND,
  WORKBENCH_WRITE_COMMAND,
} from "../src/components/state/localSave";
import { resetWorkbenchReadErrorForTests, WorkbenchLocalSave } from "../src/components/state/localSaveHooks";
import { workbenchReducer } from "../src/components/state/reducer";
import { SocialStatusProvider } from "../src/components/state/socialStatus";
import {
  useWorkbenchData,
  useWorkbenchDispatch,
} from "../src/components/state/WorkbenchProvider";
import type { WorkbenchAction } from "../src/components/state/actions";
import type { WorkbenchData, WorkbenchStore, WorkflowRunRecord, WorkflowWithRun } from "../src/components/state/types";
import { WorkflowsView } from "../src/components/views/workflows";
import { PublishConfirmModal, type PublishErrorInfo } from "../src/components/ui/PublishConfirmModal";
import { resetEnginesCacheForTests } from "../src/lib/engines";
import {
  applyPublishErrorToRun,
  applyPublishSuccessToRun,
  approveWorkflowStep,
  canDeleteWorkflow,
  cancelActiveWorkflowRun,
  checkDraftLocally,
  computeRunStatus,
  floorToSecondsMs,
  keepWorkflowDrafts,
  reconcilePublishHistory,
  resetWorkflowRunnerForTests,
  retryWorkflowFromStep,
  sanitizeWorkflowText,
  startWorkflowRun,
} from "../src/lib/workflowRunner";
import { CommunityDialog, sanitizeForkedStepTitle } from "../src/components/dialogs/communityDialog";
import { cleanup, click, render } from "./render-utils";

const originalInvoke = currentInvoke();

function makeStore(data: WorkbenchData = createInitialWorkbenchData()): WorkbenchStore {
  return {
    data,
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

function Harness({
  seed,
  children,
  onState,
}: {
  seed?: WorkbenchData;
  children: ReactNode;
  onState?: (data: WorkbenchData, dispatch: React.Dispatch<WorkbenchAction>) => void;
}) {
  return (
    <SampleWorkbenchProvider>
      <SocialStatusProvider autoLoad={false}>
        <SeedAndSpy seed={seed} onState={onState}>
          {children}
        </SeedAndSpy>
      </SocialStatusProvider>
    </SampleWorkbenchProvider>
  );
}

function SeedAndSpy({
  seed,
  children,
  onState,
}: {
  seed?: WorkbenchData;
  children: ReactNode;
  onState?: (data: WorkbenchData, dispatch: React.Dispatch<WorkbenchAction>) => void;
}) {
  const data = useWorkbenchData();
  const dispatch = useWorkbenchDispatch();
  const seededRef = { current: false };
  // One-shot hydrate inside microtask via effect avoided by rendering after click/waitFor.
  onState?.(data, dispatch);
  return (
    <>
      <button
        type="button"
        hidden
        data-testid="__seed_btn__"
        onClick={() => {
          if (!seededRef.current && seed) {
            seededRef.current = true;
            dispatch({ type: "persist/hydrate", data: seed });
          }
        }}
      />
      {children}
    </>
  );
}

async function mountWithSeed(seed: WorkbenchData, children: ReactNode) {
  let latestData = seed;
  let dispatchRef: React.Dispatch<WorkbenchAction> | null = null;
  const view = render(
    <Harness
      seed={seed}
      onState={(d, disp) => {
        latestData = d;
        dispatchRef = disp;
      }}
    >
      {children}
    </Harness>,
  );
  await act(async () => {
    dispatchRef!({ type: "persist/hydrate", data: seed });
  });
  return {
    view,
    getData: () => latestData,
    dispatch: (a: WorkbenchAction) => dispatchRef!(a),
  };
}

beforeEach(() => {
  resetEnginesCacheForTests();
  resetWorkflowRunnerForTests();
  resetLocalSaveForTests();
  resetWorkbenchReadErrorForTests();
});

afterEach(() => {
  cleanup();
  setInvoke(originalInvoke);
  resetWorkflowRunnerForTests();
  resetEnginesCacheForTests();
  resetLocalSaveForTests();
  resetWorkbenchReadErrorForTests();
});

describe("CV-90 reducer & persistence rules", () => {
  it("workflow/create sets dirty=true; workflow/runStep & setRunStep are no-ops; workflow/approve writes no epoch/receipt", () => {
    const store = makeStore();
    const newWf: WorkflowWithRun = {
      id: "wf-new-test",
      name: "Test Flow",
      schedule: "Manual",
      paused: false,
      autoApprove: false,
      platforms: ["x"],
      sourceBoardId: "",
      frozenRules: [],
      awaitingApproval: true,
      steps: [],
    };
    const created = workbenchReducer(store, { type: "workflow/create", workflow: newWf });
    expect(created.dirty).toBe(true);
    expect(created.data.workflows[0].id).toBe("wf-new-test");

    const stepRes = workbenchReducer(created, { type: "workflow/setRunStep", step: 4 });
    expect(stepRes).toBe(created);
    const runStepRes = workbenchReducer(created, { type: "workflow/runStep", workflowId: "wf-new-test", step: 3 });
    expect(runStepRes).toBe(created);

    const approved = workbenchReducer(created, {
      type: "workflow/approve",
      workflowId: "wf-new-test",
      receipt: {
        assetId: "asset-fake",
        eventId: "ev-fake",
        title: "Fake",
        live: true,
        date: "2026-12-28",
        time: "09:00",
      },
    });
    const wf = approved.data.workflows.find((w) => w.id === "wf-new-test")!;
    expect(wf.awaitingApproval).toBe(false);
    expect(wf.approvedAt).toBeUndefined();
    expect(wf.lastRunReceipt).toBeUndefined();
  });

  it("undo and redo preserve lastRunRecord", () => {
    let store = makeStore();
    store = workbenchReducer(store, { type: "history/checkpoint", label: "before edit" });
    store = workbenchReducer(store, {
      type: "workflow/update",
      workflowId: "wf-1",
      patch: { name: "Renamed" },
    });
    const rec: WorkflowRunRecord = {
      runId: "run-keep",
      startedAt: "2026-12-27T01:00:00.000Z",
      status: "succeeded",
      steps: [{ stepId: "st-1", kind: "collect", title: "Collect", status: "succeeded" }],
    };
    store = workbenchReducer(store, { type: "workflow/setRunRecord", workflowId: "wf-1", record: rec });
    const undone = workbenchReducer(store, { type: "history/undo" });
    const wfAfterUndo = undone.data.workflows.find((w) => w.id === "wf-1")!;
    expect(wfAfterUndo.name).not.toBe("Renamed");
    expect(wfAfterUndo.lastRunRecord?.runId).toBe("run-keep");
    const redone = workbenchReducer(undone, { type: "history/redo" });
    expect(redone.data.workflows.find((w) => w.id === "wf-1")?.lastRunRecord?.runId).toBe("run-keep");
  });

  it("persist/hydrate converts running step to failed with interrupted message", () => {
    const data = createInitialWorkbenchData();
    data.workflows[0] = {
      ...data.workflows[0],
      lastRunRecord: {
        runId: "run-interrupted",
        startedAt: "2026-12-27T01:00:00.000Z",
        status: "running",
        steps: [
          { stepId: "st-1", kind: "collect", title: "Collect", status: "succeeded" },
          { stepId: "st-3", kind: "craft", title: "Draft", status: "running" },
        ],
        pendingPublish: {
          draftId: "dr-1",
          platform: "bluesky",
          createdAt: "2026-12-27T01:00:00.000Z",
          idempotencyKey: "pub-unk-1",
          recordId: "rec-unk-1",
          failureKind: "unknown_outcome",
        },
      },
    };
    const hydrated = workbenchReducer(makeStore(), { type: "persist/hydrate", data });
    const rec = hydrated.data.workflows[0].lastRunRecord!;
    expect(rec.status).toBe("failed");
    expect(rec.finishedAt).toBeTruthy();
    expect(rec.steps[1].status).toBe("failed");
    expect(rec.steps[1].error).toBe("The app exited while running; this step did not finish");
    expect(rec.pendingPublish?.idempotencyKey).toBe("pub-unk-1");
  });

  it("workbench.read failure does not overwrite disk or emit corruption notice; empty null/null skips corruption notice", async () => {
    const notices: string[] = [];
    const writes: unknown[] = [];
    setNoticeSink((t) => notices.push(t));

    setInvoke(async (cmd) => {
      if (cmd === WORKBENCH_READ_COMMAND) throw new Error("IPC socket down");
      if (cmd === WORKBENCH_WRITE_COMMAND) {
        writes.push(cmd);
        return { ok: true, result: { saved: true } };
      }
      throw new Error(`unexpected ${cmd}`);
    });
    const failed = await loadWorkbench();
    expect(failed.source).toBe("error");
    expect(failed.readError).toContain("IPC socket down");
    expect(writes).toHaveLength(0);
    expect(notices).not.toContain(CORRUPTION_NOTICE);

    setInvoke(async (cmd) => {
      if (cmd === WORKBENCH_READ_COMMAND) return { ok: true, result: { main: null, backup: null } };
      if (cmd === WORKBENCH_WRITE_COMMAND) {
        writes.push(cmd);
        return { ok: true, result: { saved: true } };
      }
      throw new Error(`unexpected ${cmd}`);
    });
    const firstUse = await loadWorkbench();
    expect(firstUse.source).toBe("initial");
    expect(firstUse.recovered).toBe(false);
    expect(notices).toEqual([]);
    expect(writes).toHaveLength(0);
  });

});

describe("CV-90 pure helpers & v0.9 unknown_outcome rules", () => {
  it("sanitizes secrets/URLs and clamps length", () => {
    const out = sanitizeWorkflowText("Error sk-1234567890abcdef Bearer abc.def.ghi https://example.com/secret?a=1");
    expect(out).not.toContain("sk-1234567890abcdef");
    expect(out).not.toContain("abc.def.ghi");
    expect(out).not.toContain("https://example.com");
    expect(sanitizeWorkflowText("a".repeat(400), 50).length).toBeLessThanOrEqual(50);
  });

  it("checkDraftLocally rejects empty and warns over 300 graphemes", () => {
    expect(checkDraftLocally("   ")).toEqual({ ok: false, error: "Draft is empty" });
    const longRes = checkDraftLocally("a".repeat(305));
    expect(longRes.ok).toBe(true);
    expect(longRes.warning).toContain("305/300");
  });

  it("computeRunStatus enforces spec §8 priority", () => {
    expect(
      computeRunStatus([
        { stepId: "1", kind: "collect", title: "c", status: "running" },
        { stepId: "2", kind: "publish", title: "p", status: "waiting" },
      ]),
    ).toBe("running");
    expect(
      computeRunStatus([
        { stepId: "1", kind: "collect", title: "c", status: "failed" },
        { stepId: "2", kind: "publish", title: "p", status: "waiting" },
      ]),
    ).toBe("failed");
    expect(
      computeRunStatus([
        { stepId: "1", kind: "collect", title: "c", status: "succeeded" },
        { stepId: "2", kind: "publish", title: "p", status: "waiting" },
      ]),
    ).toBe("waiting_confirmation");
    expect(
      computeRunStatus([
        { stepId: "1", kind: "collect", title: "c", status: "succeeded" },
        { stepId: "2", kind: "craft", title: "d", status: "cancelled", error: "步骤已暂停" },
      ]),
    ).toBe("succeeded");
  });

  it("applyPublishErrorToRun strictly clears unknown_outcome only on matching recordId + 4 post-attempt failure kinds", () => {
    const base: WorkflowRunRecord = {
      runId: "run-1",
      startedAt: "2026-12-27T01:00:00.000Z",
      status: "waiting_confirmation",
      steps: [{ stepId: "pub-1", kind: "publish", title: "Publish", status: "waiting", draftId: "dr-1" }],
      pendingPublish: { draftId: "dr-1", platform: "bluesky", createdAt: "2026-12-27T01:00:00.000Z" },
    };

    const afterUnknown = applyPublishErrorToRun(base, "pub-1", {
      kind: "unknown_outcome",
      message: "timeout",
      recordId: "rec-1",
      idempotencyKey: "key-orig",
    });
    expect(afterUnknown.steps[0].failureKind).toBe("unknown_outcome");
    expect(afterUnknown.steps[0].recordId).toBe("rec-1");
    expect(afterUnknown.steps[0].idempotencyKey).toBe("key-orig");
    expect(afterUnknown.pendingPublish?.failureKind).toBe("unknown_outcome");

    // Non-clearing errors MUST preserve unknown_outcome, key, and recordId.
    const mustPreserve: PublishErrorInfo[] = [
      { kind: "draft_changed", message: "changed", idempotencyKey: "key-new" },
      { kind: "not_connected", message: "offline", idempotencyKey: "key-new" },
      { kind: "unreachable", message: "down", idempotencyKey: "key-new" },
      { kind: "content_rejected", message: "preflight block", idempotencyKey: "key-new" }, // no recordId!
      { kind: "network", message: "other attempt", recordId: "rec-OTHER", idempotencyKey: "key-new" },
      { kind: "in_progress", message: "busy", recordId: "rec-1", idempotencyKey: "key-new" },
      { kind: "already_published", message: "dup", recordId: "rec-1", idempotencyKey: "key-new" },
      { message: "Conflict -32602", code: -32602, isConflict: true, idempotencyKey: "key-new" },
      { message: "IPC transport error", idempotencyKey: "key-new" },
    ];
    for (const err of mustPreserve) {
      const next = applyPublishErrorToRun(afterUnknown, "pub-1", err);
      expect(next.steps[0].failureKind).toBe("unknown_outcome");
      expect(next.steps[0].idempotencyKey).toBe("key-orig");
      expect(next.steps[0].recordId).toBe("rec-1");
      expect(next.pendingPublish?.failureKind).toBe("unknown_outcome");
    }

    // Matching recordId + each of the four terminal failure kinds MAY clear unknown_outcome.
    for (const kind of ["network", "auth_expired", "rate_limited", "content_rejected"]) {
      const cleared = applyPublishErrorToRun(afterUnknown, "pub-1", {
        kind,
        message: "confirmed failure",
        recordId: "rec-1",
        idempotencyKey: "key-orig",
      });
      expect(cleared.steps[0].failureKind).toBe(kind);
      expect(cleared.pendingPublish?.failureKind).toBe(kind);
    }
  });

  it("reconcilePublishHistory covers fail-closed, sending, exact match, UTC whole-second floor, multi-record priority, and missing key", async () => {
    // UTC whole-second floor
    expect(floorToSecondsMs("2026-12-27T01:02:03.987Z")).toBe(Date.parse("2026-12-27T01:02:03.000Z"));

    // history_corrupt -> fail-closed
    const corrupt = await reconcilePublishHistory({
      draftId: "dr-1",
      historyFn: async () => {
        throw new BridgeCallError("corrupt", -32000, "corrupt", { kind: "history_corrupt" });
      },
    });
    expect(corrupt.action).toBe("error");
    if (corrupt.action === "error") expect(corrupt.kind).toBe("history_corrupt");

    // exact match sending -> block
    const sending = await reconcilePublishHistory({
      draftId: "dr-1",
      localKey: "k-send",
      historyFn: async () => ({
        records: [
          {
            record_id: "r1",
            platform: "bluesky",
            draft_id: "dr-1",
            did: "did:plc:1",
            rkey: "rk1",
            idempotency_key: "k-send",
            text_sha256: "abc",
            status: "sending",
            created_at: "2026-12-27T01:02:03Z",
            updated_at: "2026-12-27T01:02:03Z",
          },
        ],
      }),
    });
    expect(sending.action).toBe("sending");

    // exact match published -> returns published (no reopen)
    const pub = await reconcilePublishHistory({
      draftId: "dr-1",
      localKey: "k-pub",
      historyFn: async () => ({
        records: [
          {
            record_id: "r-pub",
            platform: "bluesky",
            draft_id: "dr-1",
            did: "did:plc:1",
            rkey: "rk1",
            idempotency_key: "k-pub",
            text_sha256: "abc",
            status: "published",
            uri: "at://did:plc:1/app.bsky.feed.post/rk1",
            created_at: "2026-12-27T01:02:03Z",
            updated_at: "2026-12-27T01:02:03Z",
          },
        ],
      }),
    });
    expect(pub.action).toBe("published");

    // missing saved unknown_outcome key -> MUST NOT open fresh
    const missing = await reconcilePublishHistory({
      draftId: "dr-1",
      localKey: "k-gone",
      localFailureKind: "unknown_outcome",
      historyFn: async () => ({ records: [] }),
    });
    expect(missing.action).toBe("reconcile_unknown");
    if (missing.action === "reconcile_unknown") {
      expect(missing.missingFromHistory).toBe(true);
      expect(missing.idempotencyKey).toBe("k-gone");
    }

    // Newer failed does NOT mask earlier unresolved unknown; older published does NOT skip new run.
    const multi = await reconcilePublishHistory({
      draftId: "dr-1",
      localKey: "k-failed",
      localFailureKind: "unknown_outcome",
      windowStartIso: "2026-12-27T01:02:03.750Z",
      historyFn: async () => ({
        records: [
          {
            record_id: "r-3",
            platform: "bluesky",
            draft_id: "dr-1",
            did: "did:plc:1",
            rkey: "rk3",
            idempotency_key: "k-failed",
            text_sha256: "abc",
            status: "failed",
            created_at: "2026-12-27T01:02:05Z",
            updated_at: "2026-12-27T01:02:05Z",
          },
          {
            record_id: "r-2",
            platform: "bluesky",
            draft_id: "dr-1",
            did: "did:plc:1",
            rkey: "rk2",
            idempotency_key: "k-unk-same-sec",
            text_sha256: "abc",
            status: "unknown",
            created_at: "2026-12-27T01:02:03Z", // same UTC second as 03.750Z
            updated_at: "2026-12-27T01:02:03Z",
          },
          {
            record_id: "r-1",
            platform: "bluesky",
            draft_id: "dr-1",
            did: "did:plc:1",
            rkey: "rk1",
            idempotency_key: "k-unk-old",
            text_sha256: "abc",
            status: "unknown",
            created_at: "2026-12-26T00:00:00Z",
            updated_at: "2026-12-26T00:00:00Z",
          },
        ],
      }),
    });
    expect(multi.action).toBe("reconcile_unknown");
    if (multi.action === "reconcile_unknown") {
      expect(multi.idempotencyKey).toBe("k-unk-same-sec");
      expect(multi.unknownCount).toBe(2);
      expect(multi.olderOnly).toBeFalsy();
    }

    // Older published record does NOT skip opening confirm modal for a fresh run.
    const oldPub = await reconcilePublishHistory({
      draftId: "dr-1",
      windowStartIso: "2026-12-27T05:00:00.000Z",
      historyFn: async () => ({
        records: [
          {
            record_id: "r-old-pub",
            platform: "bluesky",
            draft_id: "dr-1",
            did: "did:plc:1",
            rkey: "rk0",
            idempotency_key: "k-old-pub",
            text_sha256: "abc",
            status: "published",
            created_at: "2026-12-26T05:00:00Z",
            updated_at: "2026-12-26T05:00:00Z",
          },
        ],
      }),
    });
    expect(oldPub.action).toBe("open_fresh");
  });
});

describe("CV-90 sequential runner", () => {
  it("runs collect→analyze→craft→check→approval→publish without calling publish.post, handles paused steps, empty workflow, and unavailable engine", async () => {
    const dispatched: WorkbenchAction[] = [];
    const dispatch = (a: WorkbenchAction) => dispatched.push(a);

    // Paused workflow rejects run & retry.
    const pausedWf: WorkflowWithRun = {
      id: "wf-p",
      name: "Paused",
      schedule: "Manual",
      paused: true,
      autoApprove: false,
      platforms: ["x"],
      sourceBoardId: "",
      frozenRules: [],
      awaitingApproval: false,
      steps: [{ id: "s1", kind: "collect", title: "Collect", tool: "", provider: "", enabled: true }],
    };
    const pausedRes = await startWorkflowRun({
      workflow: pausedWf,
      engines: [],
      signals: [],
      currentProjectHasBoundDraft: false,
      dispatch,
    });
    expect(pausedRes.ok).toBe(false);

    // Empty workflow fails cleanly.
    const emptyWf: WorkflowWithRun = { ...pausedWf, paused: false, steps: [] };
    const emptyRes = await startWorkflowRun({
      workflow: emptyWf,
      engines: [],
      signals: [],
      currentProjectHasBoundDraft: false,
      dispatch,
    });
    expect(emptyRes.ok).toBe(false);
    if (!emptyRes.ok) expect(emptyRes.reason).toBe("This workflow has no runnable steps");

    // Unavailable engine fails without silent switch.
    const unavailWf: WorkflowWithRun = {
      ...pausedWf,
      paused: false,
      steps: [
        { id: "c1", kind: "collect", title: "Collect", tool: "", provider: "", detail: "Topic", enabled: true },
        { id: "c2", kind: "craft", title: "Draft", tool: "", provider: "missing-cli", enabled: true },
      ],
    };
    const unavailRes = await startWorkflowRun({
      workflow: unavailWf,
      engines: [{ kind: "cli", engine_id: "real-cli", name: "Real CLI", installed: true }],
      signals: [],
      currentProjectHasBoundDraft: false,
      dispatch,
    });
    expect(unavailRes.ok).toBe(true);
    if (unavailRes.ok) {
      expect(unavailRes.record.steps[1].status).toBe("failed");
      expect(unavailRes.record.steps[1].error).toBe("Selected writing engine is unavailable. Choose another engine.");
    }

    // Empty topic fails collect.
    const noTopicWf: WorkflowWithRun = {
      ...pausedWf,
      name: "",
      paused: false,
      steps: [{ id: "c1", kind: "collect", title: "Collect", tool: "", provider: "", detail: "", enabled: true }],
    };
    const noTopicRes = await startWorkflowRun({
      workflow: noTopicWf,
      engines: [],
      signals: [],
      currentProjectHasBoundDraft: false,
      dispatch,
    });
    expect(noTopicRes.ok).toBe(true);
    if (noTopicRes.ok) {
      expect(noTopicRes.record.steps[0].status).toBe("failed");
      expect(noTopicRes.record.steps[0].error).toBe("No topics available");
    }

    // Disabled step marked cancelled with 步骤已暂停; publish stops at waiting_confirmation.
    const fullWf: WorkflowWithRun = {
      ...pausedWf,
      id: "wf-full",
      name: "Launch Loop",
      paused: false,
      autoApprove: true, // MUST still NOT auto-publish
      platforms: ["x"], // excludes bluesky
      steps: [
        { id: "s1", kind: "collect", title: "Collect", tool: "", provider: "", detail: "Launch notes", enabled: true },
        { id: "s2", kind: "analyze", title: "Analyze", tool: "", provider: "", enabled: false },
        { id: "s3", kind: "craft", title: "Draft", tool: "", provider: "cli-ok", enabled: true },
        { id: "s4", kind: "check", title: "Check", tool: "", provider: "", enabled: true },
        { id: "s5", kind: "publish", title: "Publish", tool: "", provider: "", enabled: true },
        { id: "s6", kind: "evolve", title: "Summary", tool: "", provider: "", enabled: true },
      ],
    };
    const genCalls: number[] = [];
    const fullRes = await startWorkflowRun({
      workflow: fullWf,
      engines: [{ kind: "cli", engine_id: "cli-ok", name: "Local CLI", installed: true }],
      signals: [],
      activeProjectId: "prj-1",
      currentProjectHasBoundDraft: false,
      dispatch,
      draftTransport: {
        generate: async (p) => {
          genCalls.push(p.request_id);
          return { request_id: p.request_id, draft_id: "dr-launch", attempt_id: 1 };
        },
        progress: async () => ({ frames: [{ kind: "token", text: "Hello world" }], terminal: "succeeded" }),
        status: async (p) => ({
          request_id: p.request_id,
          attempt_id: 1,
          draft_id: "dr-launch",
          status: "succeeded",
          text: "Hello world",
          kept_chars: 11,
          queued_frames: 0,
          done: true,
        }),
        cancel: async () => ({ cancelled: true, kept_chars: 0, status: "cancelled" }),
      },
      draftReadFn: async () => ({ text: "Hello world", updated_at: "2026-12-27T01:00:00Z" }),
    });
    expect(fullRes.ok).toBe(true);
    expect(genCalls).toHaveLength(1);
    if (fullRes.ok) {
      expect(fullRes.record.status).toBe("waiting_confirmation");
      expect(fullRes.record.steps[1].status).toBe("cancelled");
      expect(fullRes.record.steps[1].error).toBe("Step paused");
      expect(fullRes.record.steps[2].draftId).toBe("dr-launch");
      expect(fullRes.record.steps[3].status).toBe("succeeded");
      expect(fullRes.record.pendingPublish?.draftId).toBe("dr-launch");
      expect(fullRes.record.pendingPublish?.platform).toBe("x");
      expect(dispatched.some((a) => a.type === "studio/bindDraft" && a.draftId === "dr-launch")).toBe(true);

      const published = applyPublishSuccessToRun(fullRes.record, "s5", {
        record_id: "rec-ok",
        uri: "at://did:plc:1/app.bsky.feed.post/rk1",
        url: "https://bsky.app/profile/test/post/rk1",
        draft_id: "dr-launch",
      });
      expect(published.status).toBe("succeeded");
      expect(published.steps[5].status).toBe("succeeded");
    }
  });

  it("secret_locked in both start() and poll() marks craft step failed and invokes onSecretLocked", async () => {
    for (const phase of ["start", "poll"] as const) {
      let lockedCalled = "";
      const wf: WorkflowWithRun = {
        id: `wf-lock-${phase}`,
        name: "Lock Test",
        schedule: "Manual",
        paused: false,
        autoApprove: false,
        platforms: ["bluesky"],
        sourceBoardId: "",
        frozenRules: [],
        awaitingApproval: false,
        steps: [{ id: "c1", kind: "craft", title: "Draft", tool: "", provider: "api-1", enabled: true }],
      };
      const res = await startWorkflowRun({
        workflow: wf,
        engines: [{ kind: "api", engine_id: "api-1", name: "API Engine", key_configured: true }],
        signals: [],
        currentProjectHasBoundDraft: true,
        dispatch: () => {},
        onSecretLocked: (engId) => {
          lockedCalled = engId;
        },
        draftTransport: {
          generate: async (p) => {
            if (phase === "start") {
              throw new BridgeCallError("已锁定", -32000, "已锁定", { kind: "secret_locked", engine_id: "api-1" });
            }
            return { request_id: p.request_id, draft_id: "dr-1", attempt_id: 1 };
          },
          progress: async () => {
            throw new BridgeCallError("已锁定", -32000, "已锁定", { kind: "secret_locked", engine_id: "api-1" });
          },
          status: async () => ({}),
          cancel: async () => ({ cancelled: true, kept_chars: 0, status: "cancelled" }),
        },
      });
      expect(res.ok).toBe(true);
      expect(lockedCalled).toBe("api-1");
      if (res.ok) {
        expect(res.record.steps[0].status).toBe("failed");
        expect(res.record.steps[0].failureKind).toBe("secret_locked");
      }
    }
  });

  it("cancel calls draft.cancel and retry uses a new request_id while preserving delete guard", async () => {
    const cancelCalls: number[] = [];
    const reqIds: number[] = [];
    let releasePoll!: () => void;
    const pollGate = new Promise<void>((resolve) => {
      releasePoll = resolve;
    });
    const wf: WorkflowWithRun = {
      id: "wf-cancel",
      name: "Cancel Test",
      schedule: "Manual",
      paused: false,
      autoApprove: false,
      platforms: ["bluesky"],
      sourceBoardId: "",
      frozenRules: [],
      awaitingApproval: false,
      steps: [{ id: "c1", kind: "craft", title: "Draft", tool: "", provider: "cli-1", enabled: true }],
    };
    const runPromise = startWorkflowRun({
      workflow: wf,
      engines: [{ kind: "cli", engine_id: "cli-1", name: "CLI", installed: true }],
      signals: [],
      currentProjectHasBoundDraft: true,
      dispatch: () => {},
      draftTransport: {
        generate: async (p) => {
          reqIds.push(p.request_id);
          return { request_id: p.request_id, draft_id: `dr-${reqIds.length}`, attempt_id: 1 };
        },
        progress: async () => {
          await pollGate;
          return { frames: [], terminal: "cancelled" };
        },
        status: async (p) => ({
          request_id: p.request_id,
          attempt_id: 1,
          draft_id: "dr-1",
          status: "cancelled",
          text: "",
          kept_chars: 0,
          queued_frames: 0,
          done: true,
        }),
        cancel: async (p) => {
          cancelCalls.push(p.request_id);
          releasePoll();
          return { cancelled: true, kept_chars: 0, status: "cancelled" };
        },
      },
    });
    expect(canDeleteWorkflow("wf-cancel")).toBe(false);
    await new Promise((r) => setTimeout(r, 10));
    await cancelActiveWorkflowRun();
    const first = await runPromise;
    expect(cancelCalls).toHaveLength(1);
    expect(canDeleteWorkflow("wf-cancel")).toBe(true);
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.record.steps[0].status).toBe("cancelled");
      const retryRes = await retryWorkflowFromStep(
        {
          workflow: { ...wf, lastRunRecord: first.record },
          engines: [{ kind: "cli", engine_id: "cli-1", name: "CLI", installed: true }],
          signals: [],
          currentProjectHasBoundDraft: true,
          dispatch: () => {},
          draftTransport: {
            generate: async (p) => {
              reqIds.push(p.request_id);
              return { request_id: p.request_id, draft_id: "dr-retry", attempt_id: 2 };
            },
            progress: async () => ({ frames: [{ kind: "token", text: "ok" }], terminal: "succeeded" }),
            status: async (p) => ({
              request_id: p.request_id,
              attempt_id: 2,
              draft_id: "dr-retry",
              status: "succeeded",
              text: "ok",
              kept_chars: 2,
              queued_frames: 0,
              done: true,
            }),
            cancel: async () => ({ cancelled: true, kept_chars: 0, status: "cancelled" }),
          },
        },
        "c1",
      );
      expect(retryRes.ok).toBe(true);
      expect(reqIds).toHaveLength(2);
      expect(reqIds[1]).not.toBe(reqIds[0]);
    }
  });
});

describe("CV-90 PublishConfirmModal & WorkflowsView integration", () => {
  it("PublishConfirmModal reuses passed idempotencyKey, extracts record_id on unknown_outcome, and reuses key on in-modal Retry", async () => {
    const sentKeys: string[] = [];
    const errors: PublishErrorInfo[] = [];
    setInvoke(async (cmd, args) => {
      if (cmd === "bridge_draft_read") {
        return { ok: true, result: { draft_id: "dr-1", text: "Hello", updated_at: "2026-12-27T01:00:00Z" } };
      }
      if (cmd === "bridge_publish_preflight") {
        return {
          ok: true,
          result: {
            ok: true,
            platform: "bluesky",
            account: { handle: "test.bsky.social", did: "did:plc:1" },
            connection: "connected",
            checks: [],
            graphemes: 5,
            grapheme_limit: 300,
            bytes: 5,
            byte_limit: 3000,
            links: [],
            text_sha256: "abc",
            draft_updated_at: "2026-12-27T01:00:00Z",
          },
        };
      }
      if (cmd === "bridge_publish_post") {
        const params = (args as { params: { idempotency_key: string } }).params;
        sentKeys.push(params.idempotency_key);
        return {
          ok: false,
          code: -32000,
          message: "Request timed out",
          data: { kind: "unknown_outcome", record_id: "rec-u1" },
        };
      }
      throw new Error(`unexpected ${cmd}`);
    });

    const view = render(
      <PublishConfirmModal
        platforms={["bluesky", "xiaohongshu"]}
        draftId="dr-1"
        idempotencyKey="key-reused-42"
        onClose={() => {}}
        onError={(info) => errors.push(info)}
      />,
    );
    await vi.waitFor(() => {
      expect((view.getByTestId("publishConfirmSubmit") as HTMLButtonElement).disabled).toBe(false);
    });
    await click(view.getByTestId("publishConfirmSubmit"));
    await vi.waitFor(() => {
      expect(errors).toHaveLength(1);
    });
    expect(errors[0].kind).toBe("unknown_outcome");
    expect(errors[0].recordId).toBe("rec-u1");
    expect(errors[0].idempotencyKey).toBe("key-reused-42");

    // In-modal retry MUST reuse the same key.
    await click(view.getByTestId("publishConfirmSubmit"));
    await vi.waitFor(() => {
      expect(errors).toHaveLength(2);
    });
    expect(sentKeys).toEqual(["key-reused-42", "key-reused-42"]);
  });

  it("WorkflowsView shows social.status RPC failure message, includes bluesky in Targets, has no CV- ticket text, and fails closed on history_corrupt", async () => {
    setInvoke(async (cmd) => {
      if (cmd === "bridge_engine_list") {
        return { ok: true, result: { engines: [{ kind: "cli", engine_id: "cli-1", name: "Local CLI", installed: true }] } };
      }
      if (cmd === "bridge_social_status") {
        throw new Error("social rpc down");
      }
      if (cmd === "bridge_draft_read") {
        return { ok: true, result: { draft_id: "dr-1", text: "Post body", updated_at: "2026-12-27T01:00:00Z" } };
      }
      if (cmd === "bridge_publish_history") {
        return { ok: false, code: -32000, message: "corrupt", data: { kind: "history_corrupt" } };
      }
      throw new Error(`unexpected ${cmd}`);
    });

    const seed = createInitialWorkbenchData();
    seed.workflows[0] = {
      ...seed.workflows[0],
      platforms: ["x"], // intentionally excludes bluesky
      lastRunRecord: {
        runId: "run-pub-1",
        startedAt: "2026-12-27T01:00:00.000Z",
        status: "waiting_confirmation",
        steps: [
          { stepId: "st-5", kind: "approval", title: "Approval", status: "succeeded" },
          { stepId: "st-6", kind: "publish", title: "Publish", status: "waiting", draftId: "dr-1" },
        ],
        pendingPublish: {
          draftId: "dr-1",
          platform: "bluesky",
          createdAt: "2026-12-27T01:00:00.000Z",
        },
      },
    };

    const { view, getData } = await mountWithSeed(seed, <WorkflowsView />);
    expect(view.getByTestId("wfTarget-bluesky")).toBeTruthy();
    expect(view.getByTestId("page-workflows").textContent).not.toMatch(/CV-\d+/);

    await vi.waitFor(() => {
      expect(view.getByTestId("wfOpenPublishConfirmBtn")).toBeTruthy();
    });
    await click(view.getByTestId("wfOpenPublishConfirmBtn"));
    await vi.waitFor(() => {
      expect(view.getByTestId("wfPublishNotice-error").textContent).toContain("Publish history is corrupted");
    });
    expect(() => view.getByTestId("publishConfirmSubmit")).toThrow();
    expect(getData().workflows[0].platforms).toEqual(["x"]);
  });

  it("WorkflowsView displays social.status probe error when SocialStatusProvider fails", async () => {
    setInvoke(async (cmd) => {
      if (cmd === "bridge_engine_list") return { ok: true, result: { engines: [] } };
      if (cmd === "bridge_social_status") throw new Error("core unreachable");
      throw new Error(`unexpected ${cmd}`);
    });
    let dispatchRef: React.Dispatch<WorkbenchAction> | null = null;
    const view = render(
      <SampleWorkbenchProvider>
        <SocialStatusProvider autoLoad={true}>
          <SeedAndSpy
            onState={(_d, disp) => {
              dispatchRef = disp;
            }}
          >
            <WorkflowsView />
          </SeedAndSpy>
        </SocialStatusProvider>
      </SampleWorkbenchProvider>,
    );
    await act(async () => {
      dispatchRef!({ type: "persist/hydrate", data: createInitialWorkbenchData() });
    });
    await vi.waitFor(() => {
      expect(view.getByTestId("wfBlueskyStatusBadge").textContent).toBe("Connection status could not be confirmed");
    });
  });

  it("WorkflowsView handles Conflict (-32602 no data.kind) fail-closed and preserves failed + unknown_outcome after close", async () => {
    setInvoke(async (cmd) => {
      if (cmd === "bridge_engine_list") return { ok: true, result: { engines: [] } };
      if (cmd === "bridge_social_status") {
        return { ok: true, result: { platforms: [{ platform: "bluesky", status: "connected", handle: "test.bsky.social" }] } };
      }
      if (cmd === "bridge_draft_read") {
        return { ok: true, result: { draft_id: "dr-c1", text: "Edited text", updated_at: "2026-12-27T02:00:00Z" } };
      }
      if (cmd === "bridge_publish_history") {
        return {
          ok: true,
          result: {
            records: [
              {
                record_id: "rec-unk-c1",
                platform: "bluesky",
                draft_id: "dr-c1",
                did: "did:plc:old",
                rkey: "rk-c1",
                idempotency_key: "key-unk-c1",
                text_sha256: "oldhash",
                status: "unknown",
                created_at: "2026-12-27T01:00:00Z",
                updated_at: "2026-12-27T01:00:00Z",
              },
            ],
          },
        };
      }
      if (cmd === "bridge_publish_preflight") {
        return {
          ok: true,
          result: {
            ok: true,
            platform: "bluesky",
            account: { handle: "new.bsky.social", did: "did:plc:new" },
            connection: "connected",
            checks: [],
            graphemes: 11,
            grapheme_limit: 300,
            bytes: 11,
            byte_limit: 3000,
            links: [],
            text_sha256: "newhash",
            draft_updated_at: "2026-12-27T02:00:00Z",
          },
        };
      }
      if (cmd === "bridge_publish_post") {
        return {
          ok: false,
          code: -32602,
          message: "publish.post: idempotency_key reused with different draft_id, did, or text",
        };
      }
      throw new Error(`unexpected ${cmd}`);
    });

    const seed = createInitialWorkbenchData();
    seed.workflows[0] = {
      ...seed.workflows[0],
      platforms: ["xiaohongshu"],
      lastRunRecord: {
        runId: "run-conflict",
        startedAt: "2026-12-27T01:00:00.000Z",
        status: "failed",
        steps: [
          { stepId: "st-5", kind: "approval", title: "Approval", status: "succeeded" },
          {
            stepId: "st-6",
            kind: "publish",
            title: "Publish",
            status: "failed",
            draftId: "dr-c1",
            failureKind: "unknown_outcome",
            idempotencyKey: "key-unk-c1",
            recordId: "rec-unk-c1",
          },
        ],
        pendingPublish: {
          draftId: "dr-c1",
          platform: "bluesky",
          createdAt: "2026-12-27T01:00:00.000Z",
          failureKind: "unknown_outcome",
          idempotencyKey: "key-unk-c1",
          recordId: "rec-unk-c1",
        },
      },
    };

    const { view, getData } = await mountWithSeed(seed, <WorkflowsView />);
    await vi.waitFor(() => {
      expect(view.getByTestId("wfOpenPublishConfirmBtn")).toBeTruthy();
    });
    await click(view.getByTestId("wfOpenPublishConfirmBtn"));
    await vi.waitFor(() => {
      expect((view.getByTestId("publishConfirmSubmit") as HTMLButtonElement).disabled).toBe(false);
    });
    await click(view.getByTestId("publishConfirmSubmit"));
    await vi.waitFor(() => {
      expect(view.getByTestId("wfPublishNotice-conflict").textContent).toContain("rec-unk-c1");
    });
    // Close modal -> step stays failed and retains unknown_outcome key/recordId.
    await click(view.getByTestId("publishConfirmCancel"));
    const pubStep = getData().workflows[0].lastRunRecord!.steps.find((s) => s.stepId === "st-6")!;
    expect(pubStep.status).toBe("failed");
    expect(pubStep.failureKind).toBe("unknown_outcome");
    expect(pubStep.idempotencyKey).toBe("key-unk-c1");
    expect(pubStep.recordId).toBe("rec-unk-c1");
    // wf.platforms untouched.
    expect(getData().workflows[0].platforms).toEqual(["xiaohongshu"]);
  });

  it("WorkflowsView shows unavailable saved engine option without silent substitution", async () => {
    setInvoke(async (cmd) => {
      if (cmd === "bridge_engine_list") {
        return { ok: true, result: { engines: [{ kind: "cli", engine_id: "cli-real", name: "Real CLI", installed: true }] } };
      }
      if (cmd === "bridge_social_status") {
        return { ok: true, result: { platforms: [{ platform: "bluesky", status: "disconnected" }] } };
      }
      throw new Error(`unexpected ${cmd}`);
    });
    const seed = createInitialWorkbenchData();
    seed.workflows[0] = {
      ...seed.workflows[0],
      steps: seed.workflows[0].steps.map((s) =>
        s.kind === "craft" ? { ...s, provider: "old-removed-cli" } : s,
      ),
    };
    const { view } = await mountWithSeed(seed, <WorkflowsView />);
    await vi.waitFor(() => {
      const sel = view.getByTestId("wfStepProvider-st-3") as HTMLSelectElement;
      expect(sel.textContent).toContain("old-removed-cli (unavailable)");
    });
  });

  it("template/dialog helpers avoid mock IDs and media/48h claims", async () => {
    const { WORKFLOW_TEMPLATE_STEPS } = await import("../src/components/dialogs/workflowDialog");
    expect(WORKFLOW_TEMPLATE_STEPS.some((s) => /Visuals/i.test(s.title))).toBe(false);
    expect(WORKFLOW_TEMPLATE_STEPS.some((s) => ["mcp-2", "cli-claude", "cli-xhs-lint", "pcli-x"].includes(s.provider))).toBe(false);
  });

  it("WorkflowsView shows skeleton while WorkbenchLocalSave read is pending, and read-error card without writing disk on failure", async () => {
    const writes: string[] = [];
    let rejectRead!: (err: Error) => void;
    setInvoke(async (cmd) => {
      if (cmd === "bridge_engine_list") return { ok: true, result: { engines: [] } };
      if (cmd === WORKBENCH_READ_COMMAND) {
        return await new Promise((_, reject) => {
          rejectRead = reject as (err: Error) => void;
        });
      }
      if (cmd === WORKBENCH_WRITE_COMMAND) {
        writes.push(cmd);
        return { ok: true, result: { saved: true } };
      }
      throw new Error(`unexpected ${cmd}`);
    });
    const view = render(
      <SampleWorkbenchProvider>
        <WorkbenchLocalSave />
        <WorkflowsView />
      </SampleWorkbenchProvider>,
    );
    await vi.waitFor(() => {
      expect(view.getByTestId("workflows-skeleton")).toBeTruthy();
    });
    await act(async () => {
      rejectRead(new Error("socket failed"));
    });
    await vi.waitFor(() => {
      expect(view.getByTestId("workflows-read-error")).toBeTruthy();
      expect(view.getByTestId("wfRetryReadBtn")).toBeTruthy();
    });
    expect(writes).toHaveLength(0);
  });

  it("Gap 1: clicking 沿用原键对账 re-calls publish.history (limit 200) before mounting modal and blocks on error, sending, published, or changed key", async () => {
    const olderUnknownRec = {
      record_id: "rec-older-unk",
      platform: "bluesky",
      draft_id: "dr-gap1",
      did: "did:plc:1",
      rkey: "rk-older",
      idempotency_key: "key-older-unk",
      text_sha256: "abc",
      status: "unknown",
      created_at: "2026-12-26T01:00:00Z",
      updated_at: "2026-12-26T01:00:00Z",
    };

    const scenarios: Array<{
      name: string;
      secondHistory: () => Promise<BridgeResult>;
      expectModal: boolean;
      expectNoticeTestId: string;
      expectText?: string;
    }> = [
      {
        name: "history_corrupt",
        secondHistory: async () => ({ ok: false, code: -32000, message: "corrupt", data: { kind: "history_corrupt" } }),
        expectModal: false,
        expectNoticeTestId: "wfPublishNotice-error",
        expectText: "Publish history is corrupted",
      },
      {
        name: "sending",
        secondHistory: async () => ({
          ok: true,
          result: {
            records: [
              olderUnknownRec,
              {
                ...olderUnknownRec,
                record_id: "rec-send-now",
                idempotency_key: "key-send-now",
                status: "sending",
                created_at: "2026-12-27T02:00:00Z",
              },
            ],
          },
        }),
        expectModal: false,
        expectNoticeTestId: "wfPublishNotice-sending",
        expectText: "Publishing is in progress",
      },
      {
        name: "now_published",
        secondHistory: async () => ({
          ok: true,
          result: {
            records: [{ ...olderUnknownRec, status: "published", url: "https://bsky.app/profile/t/post/rk-older" }],
          },
        }),
        expectModal: false,
        expectNoticeTestId: "wfPublishNotice-error",
        expectText: "is now published",
      },
      {
        name: "no_longer_unknown",
        secondHistory: async () => ({
          ok: true,
          result: {
            records: [{ ...olderUnknownRec, status: "failed" }],
          },
        }),
        expectModal: false,
        expectNoticeTestId: "wfPublishNotice-error",
        expectText: "no longer matches an unresolved record",
      },
      {
        name: "still_unknown_opens_with_original_key",
        secondHistory: async () => ({
          ok: true,
          result: { records: [olderUnknownRec] },
        }),
        expectModal: true,
        expectNoticeTestId: "wfPublishNotice-unknown_info",
      },
    ];

    for (const sc of scenarios) {
      cleanup();
      const historyCalls: Array<{ draft_id: string; platform: string; limit: number }> = [];
      let callCount = 0;
      setInvoke(async (cmd, args) => {
        if (cmd === "bridge_engine_list") return { ok: true, result: { engines: [] } };
        if (cmd === "bridge_social_status") {
          return { ok: true, result: { platforms: [{ platform: "bluesky", status: "connected", handle: "test.bsky.social" }] } };
        }
        if (cmd === "bridge_draft_read") {
          return { ok: true, result: { draft_id: "dr-gap1", text: "Post text", updated_at: "2026-12-27T01:00:00Z" } };
        }
        if (cmd === "bridge_publish_history") {
          const params = (args as { params: { draft_id: string; platform: string; limit: number } }).params;
          historyCalls.push(params);
          callCount += 1;
          if (callCount === 1) {
            return { ok: true, result: { records: [olderUnknownRec] } };
          }
          return sc.secondHistory();
        }
        if (cmd === "bridge_publish_preflight") {
          return {
            ok: true,
            result: {
              ok: true,
              platform: "bluesky",
              account: { handle: "test.bsky.social", did: "did:plc:1" },
              connection: "connected",
              checks: [],
              graphemes: 9,
              grapheme_limit: 300,
              bytes: 9,
              byte_limit: 3000,
              links: [],
              text_sha256: "abc",
              draft_updated_at: "2026-12-27T01:00:00Z",
            },
          };
        }
        if (cmd === "bridge_publish_post") {
          throw new Error(`must not call publish.post in ${sc.name}`);
        }
        throw new Error(`unexpected ${cmd}`);
      });

      const seed = createInitialWorkbenchData();
      seed.workflows[0] = {
        ...seed.workflows[0],
        platforms: ["bluesky"],
        lastRunRecord: {
          runId: "run-gap1",
          startedAt: "2026-12-27T01:00:00.000Z",
          status: "waiting_confirmation",
          steps: [
            { stepId: "st-5", kind: "approval", title: "Approval", status: "succeeded" },
            { stepId: "st-6", kind: "publish", title: "Publish", status: "waiting", draftId: "dr-gap1" },
          ],
          pendingPublish: {
            draftId: "dr-gap1",
            platform: "bluesky",
            createdAt: "2026-12-27T01:00:00.000Z",
          },
        },
      };

      const { view, getData } = await mountWithSeed(seed, <WorkflowsView />);
      await vi.waitFor(() => {
        expect(view.getByTestId("wfOpenPublishConfirmBtn")).toBeTruthy();
      });
      await click(view.getByTestId("wfOpenPublishConfirmBtn"));
      await vi.waitFor(() => {
        expect(view.getByTestId("wfPublishNotice-older_unknown")).toBeTruthy();
        expect(view.getByTestId("wfReconcileOlderUnknownBtn")).toBeTruthy();
      });
      expect(historyCalls).toEqual([{ draft_id: "dr-gap1", platform: "bluesky", limit: 200 }]);

      await click(view.getByTestId("wfReconcileOlderUnknownBtn"));
      await vi.waitFor(() => {
        expect(view.getByTestId(sc.expectNoticeTestId)).toBeTruthy();
      });
      expect(historyCalls).toHaveLength(2);
      expect(historyCalls[1]).toEqual({ draft_id: "dr-gap1", platform: "bluesky", limit: 200 });

      if (sc.expectText) {
        expect(view.getByTestId(sc.expectNoticeTestId).textContent).toContain(sc.expectText);
      }
      if (sc.expectModal) {
        await vi.waitFor(() => {
          expect(view.getByTestId("publishConfirmSubmit")).toBeTruthy();
        });
      } else {
        expect(() => view.getByTestId("publishConfirmSubmit")).toThrow();
        // Saved pending publish state MUST be preserved on every blocking result.
        const saved = getData().workflows[0].lastRunRecord!;
        expect(saved.status).toBe("waiting_confirmation");
        expect(saved.pendingPublish?.draftId).toBe("dr-gap1");
      }
    }
  });

  it("Gap 2: publish ordered before approval waits, reaches approval card, and creates pendingPublish after approval (and keeps approval-before-publish working)", async () => {
    const publishCalls: string[] = [];
    setInvoke(async (cmd) => {
      if (cmd === "bridge_engine_list") {
        return { ok: true, result: { engines: [{ kind: "cli", engine_id: "cli-1", name: "Local CLI", installed: true }] } };
      }
      if (cmd === "bridge_social_status") {
        return { ok: true, result: { platforms: [{ platform: "bluesky", status: "connected", handle: "test.bsky.social" }] } };
      }
      if (cmd === "bridge_draft_read") {
        return { ok: true, result: { draft_id: "dr-ord", text: "Ordered draft", updated_at: "2026-12-27T01:00:00Z" } };
      }
      if (cmd === "bridge_publish_post") {
        publishCalls.push(cmd);
        throw new Error("runner must never call publish.post");
      }
      throw new Error(`unexpected ${cmd}`);
    });

    const draftTransport = {
      generate: async (p: { request_id: number }) => ({ request_id: p.request_id, draft_id: "dr-ord", attempt_id: 1 }),
      progress: async () => ({ frames: [{ kind: "token" as const, text: "Ordered draft" }], terminal: "succeeded" as const }),
      status: async (p: { request_id: number }) => ({
        request_id: p.request_id,
        attempt_id: 1,
        draft_id: "dr-ord",
        status: "succeeded",
        text: "Ordered draft",
        kept_chars: 13,
        queued_frames: 0,
        done: true,
      }),
      cancel: async () => ({ cancelled: true, kept_chars: 0, status: "cancelled" }),
    };

    const wfPubBeforeApp: WorkflowWithRun = {
      id: "wf-pub-first",
      name: "Publish Before Approval",
      schedule: "Manual",
      paused: false,
      autoApprove: false,
      platforms: ["bluesky"],
      sourceBoardId: "",
      frozenRules: [],
      awaitingApproval: false,
      steps: [
        { id: "c1", kind: "collect", title: "Collect", tool: "", provider: "", detail: "Topic", enabled: true },
        { id: "d1", kind: "craft", title: "Draft", tool: "", provider: "cli-1", enabled: true },
        { id: "p1", kind: "publish", title: "Publish", tool: "", provider: "", enabled: true },
        { id: "a1", kind: "approval", title: "Approval", tool: "You", provider: "you", enabled: true },
        { id: "e1", kind: "evolve", title: "Summary", tool: "", provider: "", enabled: true },
      ],
    };

    let currentRecord: WorkflowRunRecord | null | undefined;
    const dispatch = (a: WorkbenchAction) => {
      if (a.type === "workflow/setRunRecord") currentRecord = a.record;
    };

    const first = await startWorkflowRun({
      workflow: wfPubBeforeApp,
      engines: [{ kind: "cli", engine_id: "cli-1", name: "Local CLI", installed: true }],
      signals: [],
      currentProjectHasBoundDraft: true,
      dispatch,
      draftTransport,
      draftReadFn: async () => ({ text: "Ordered draft", updated_at: "2026-12-27T01:00:00Z" }),
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.record.status).toBe("waiting_confirmation");
    expect(first.record.pendingPublish).toBeNull();
    expect(first.record.steps.find((s) => s.stepId === "p1")?.status).toBe("waiting");
    expect(first.record.steps.find((s) => s.stepId === "a1")?.status).toBe("waiting");
    expect(publishCalls).toHaveLength(0);

    // UI shows approval card and hides pending publish card while approval is waiting.
    const seed = createInitialWorkbenchData();
    seed.workflows = [{ ...wfPubBeforeApp, lastRunRecord: first.record }];
    seed.activeWorkflowId = wfPubBeforeApp.id;
    const { view } = await mountWithSeed(seed, <WorkflowsView />);
    expect(view.getByTestId("wfApprovalCard")).toBeTruthy();
    expect(() => view.getByTestId("wfPendingPublishCard")).toThrow();

    // After approval, runner returns to the waiting publish step and creates pendingPublish.
    const afterApprove = await approveWorkflowStep(
      {
        workflow: { ...wfPubBeforeApp, lastRunRecord: first.record },
        engines: [{ kind: "cli", engine_id: "cli-1", name: "Local CLI", installed: true }],
        signals: [],
        currentProjectHasBoundDraft: true,
        dispatch,
        draftTransport,
      },
      "a1",
    );
    expect(afterApprove.ok).toBe(true);
    if (!afterApprove.ok) return;
    expect(afterApprove.record.status).toBe("waiting_confirmation");
    expect(afterApprove.record.approvedAt).toBeTruthy();
    expect(afterApprove.record.steps.find((s) => s.stepId === "a1")?.status).toBe("succeeded");
    expect(afterApprove.record.steps.find((s) => s.stepId === "p1")?.status).toBe("waiting");
    expect(afterApprove.record.pendingPublish?.draftId).toBe("dr-ord");
    expect(afterApprove.record.pendingPublish?.platform).toBe("bluesky");
    expect(publishCalls).toHaveLength(0);
    expect(currentRecord?.pendingPublish?.draftId).toBe("dr-ord");

    // Multiple approvals after publish: approval 1 advances to approval 2; approval 2 creates pendingPublish.
    const wfTwoApprovals: WorkflowWithRun = {
      ...wfPubBeforeApp,
      id: "wf-two-app",
      steps: [
        { id: "c1", kind: "collect", title: "Collect", tool: "", provider: "", detail: "Topic", enabled: true },
        { id: "d1", kind: "craft", title: "Draft", tool: "", provider: "cli-1", enabled: true },
        { id: "p1", kind: "publish", title: "Publish", tool: "", provider: "", enabled: true },
        { id: "a1", kind: "approval", title: "Approval 1", tool: "You", provider: "you", enabled: true },
        { id: "a2", kind: "approval", title: "Approval 2", tool: "You", provider: "you", enabled: true },
      ],
    };
    const twoStart = await startWorkflowRun({
      workflow: wfTwoApprovals,
      engines: [{ kind: "cli", engine_id: "cli-1", name: "Local CLI", installed: true }],
      signals: [],
      currentProjectHasBoundDraft: true,
      dispatch: () => {},
      draftTransport,
    });
    expect(twoStart.ok).toBe(true);
    if (!twoStart.ok) return;
    const afterA1 = await approveWorkflowStep(
      {
        workflow: { ...wfTwoApprovals, lastRunRecord: twoStart.record },
        engines: [{ kind: "cli", engine_id: "cli-1", name: "Local CLI", installed: true }],
        signals: [],
        currentProjectHasBoundDraft: true,
        dispatch: () => {},
        draftTransport,
      },
      "a1",
    );
    expect(afterA1.ok).toBe(true);
    if (!afterA1.ok) return;
    expect(afterA1.record.pendingPublish).toBeNull();
    expect(afterA1.record.steps.find((s) => s.stepId === "a2")?.status).toBe("waiting");
    const afterA2 = await approveWorkflowStep(
      {
        workflow: { ...wfTwoApprovals, lastRunRecord: afterA1.record },
        engines: [{ kind: "cli", engine_id: "cli-1", name: "Local CLI", installed: true }],
        signals: [],
        currentProjectHasBoundDraft: true,
        dispatch: () => {},
        draftTransport,
      },
      "a2",
    );
    expect(afterA2.ok).toBe(true);
    if (!afterA2.ok) return;
    expect(afterA2.record.pendingPublish?.draftId).toBe("dr-ord");

    // keepWorkflowDrafts cancels earlier waiting publish step as well.
    let keptRec: WorkflowRunRecord | null = null;
    keepWorkflowDrafts({ ...wfPubBeforeApp, lastRunRecord: first.record }, (a) => {
      if (a.type === "workflow/setRunRecord") keptRec = a.record;
    });
    expect(keptRec!.status).toBe("cancelled");
    expect(keptRec!.steps.find((s) => s.stepId === "p1")?.status).toBe("cancelled");

    // Approval ordered before publish still works.
    const wfAppFirst: WorkflowWithRun = {
      ...wfPubBeforeApp,
      id: "wf-app-first",
      steps: [
        { id: "c1", kind: "collect", title: "Collect", tool: "", provider: "", detail: "Topic", enabled: true },
        { id: "d1", kind: "craft", title: "Draft", tool: "", provider: "cli-1", enabled: true },
        { id: "a1", kind: "approval", title: "Approval", tool: "You", provider: "you", enabled: true },
        { id: "p1", kind: "publish", title: "Publish", tool: "", provider: "", enabled: true },
      ],
    };
    const appStart = await startWorkflowRun({
      workflow: wfAppFirst,
      engines: [{ kind: "cli", engine_id: "cli-1", name: "Local CLI", installed: true }],
      signals: [],
      currentProjectHasBoundDraft: true,
      dispatch: () => {},
      draftTransport,
    });
    expect(appStart.ok).toBe(true);
    if (!appStart.ok) return;
    expect(appStart.record.pendingPublish).toBeNull();
    expect(appStart.record.steps.find((s) => s.stepId === "a1")?.status).toBe("waiting");
    const appDone = await approveWorkflowStep(
      {
        workflow: { ...wfAppFirst, lastRunRecord: appStart.record },
        engines: [{ kind: "cli", engine_id: "cli-1", name: "Local CLI", installed: true }],
        signals: [],
        currentProjectHasBoundDraft: true,
        dispatch: () => {},
        draftTransport,
      },
      "a1",
    );
    expect(appDone.ok).toBe(true);
    if (!appDone.ok) return;
    expect(appDone.record.pendingPublish?.draftId).toBe("dr-ord");
    expect(publishCalls).toHaveLength(0);
  });

  it("Gap 3: shows skeleton on first paint when WorkbenchProvider store is unhydrated and hydrationStatus is idle", () => {
    resetWorkbenchReadErrorForTests(); // leaves hydrationStatus === "idle"
    const view = render(
      <SampleWorkbenchProvider>
        <WorkflowsView />
      </SampleWorkbenchProvider>,
    );
    expect(view.getByTestId("workflows-skeleton")).toBeTruthy();
    expect(() => view.getByTestId("wf-steps")).toThrow();
    expect(view.getByTestId("page-workflows").textContent).not.toContain("94/100");
  });

  it("Gap 4: Community Fork sanitizes visual/media, 48h, and Memory claims in step titles and details", async () => {
    expect(sanitizeForkedStepTitle("Crop 4:5 & 1:1 variants", "craft")).toBe("Draft");
    expect(sanitizeForkedStepTitle("Generate 3 cuts", "craft")).toBe("Draft");
    expect(sanitizeForkedStepTitle("Collect 48h Saves & Update Memory", "collect")).toBe("Collect topic");
    expect(sanitizeForkedStepTitle("Draft sensory hook", "craft")).toBe("Draft sensory hook");

    const seed = createInitialWorkbenchData();
    const { view, getData } = await mountWithSeed(
      seed,
      <CommunityDialog onClose={() => {}} payload={{ communityId: "com-3" }} />,
    );
    // Catalog display itself stays unchanged.
    expect(view.getByTestId("community-detail-steps").textContent).toContain("Generate 3 cuts");
    expect(view.getByTestId("community-detail-steps").textContent).toContain("Lock Memory wardrobe");

    await click(view.getByTestId("community-fork"));
    const forked = getData().workflows[0];
    expect(forked.name).toBe("Storyboard Loop · Outfit-Locked 3 Shots");
    const stepText = forked.steps.map((s) => `${s.title} ${s.detail ?? ""}`).join(" | ");
    expect(stepText).not.toMatch(/Generate 3 cuts|Crop 4:5|Lock Memory|Re-roll|unstable shot|48h|Update Memory|visuals?|Storyboard/i);

    // Also verify com-2 (Crop 4:5 & 1:1 variants).
    cleanup();
    const seed2 = createInitialWorkbenchData();
    const m2 = await mountWithSeed(
      seed2,
      <CommunityDialog onClose={() => {}} payload={{ communityId: "com-2" }} />,
    );
    await click(m2.view.getByTestId("community-fork"));
    const forked2 = m2.getData().workflows[0];
    const stepText2 = forked2.steps.map((s) => `${s.title} ${s.detail ?? ""}`).join(" | ");
    expect(stepText2).not.toMatch(/Crop 4:5|1:1 variants|dark-key lighting|48h|Memory|visuals?/i);
  });
});
