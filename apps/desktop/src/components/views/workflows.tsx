/**
 * workflows.tsx — Workflows view wired to real sequential execution and core RPCs.
 *
 * Uses engine.list for craft step engines, social.status for Bluesky connection
 * state, draft.generate/progress/status/cancel/read for text drafting, and
 * PublishConfirmModal (with fail-closed publish.history reconciliation) for
 * explicit user-confirmed publishing. No background scheduling, no unattended
 * auto-publish, and no media generation.
 */

import { useEffect, useRef, useState } from "react";
import {
  MOCK_DESTINATIONS,
  type ClosedLoopSignal,
  type WorkflowStep,
} from "../../bridge-contract.draft";
import { draftRead, type EngineListRow, type PublishHistoryRecordWire } from "../../bridge";
import { engineDisplayName, resolveEngineReference, useAvailableEngines } from "../../lib/engines";
import { STAGE_KIND_BADGE, normalizeWorkflowStepKind, stageKindToTab } from "../../lib/workflowMeta";
import { parseDisplayCount, perReachFeedback } from "../../lib/evolvePerReach";
import {
  buildAnalyticsItem,
  EVOLVE_MAX_ENTRIES,
  parseEvolveCsv,
  todayIsoDate,
  validateManualMetrics,
  type ParsedMetricsRow,
  type RowValidationError,
} from "../../lib/evolveImport";
import {
  applyPublishErrorToRun,
  applyPublishSuccessToRun,
  approveWorkflowStep,
  cancelActiveWorkflowRun,
  cancelPendingPublishInRun,
  canDeleteWorkflow,
  clearStaleUnknownInRun,
  getActiveWorkflowRunId,
  isEngineRunnable,
  isStepPausedError,
  keepWorkflowDrafts,
  reconcilePublishHistory,
  retryWorkflowFromStep,
  sanitizeWorkflowText,
  startWorkflowRun,
  subscribeActiveWorkflowRun,
} from "../../lib/workflowRunner";
import { PageStates } from "../ui/PageStates";
import { DarkSelect } from "../ui/DarkSelect";
import {
  ALL_DRAFT_FORMS,
  effectiveStepForm,
  formatBytes,
  formLabel,
  isMediaForm,
  resolveArtifactUrl,
  setPendingFocusNode,
  type DraftArtifactWire,
  type DraftForm,
} from "../../lib/draftMedia";
import { PublishConfirmModal, type PublishErrorInfo } from "../ui/PublishConfirmModal";
import { SecretUnlockModal } from "../ui/SecretUnlockModal";
import {
  useWorkbenchDataOptional,
  useWorkbenchDispatchOptional,
  useWorkbenchStoreOptional,
  useWorkbenchUiOptional,
} from "../state/WorkbenchProvider";
import { retryWorkbenchLoad, useWorkbenchReadError } from "../state/localSaveHooks";
import { isPlatformLiveConnectable, useSocialStatusOptional } from "../state/socialStatus";
import type { WorkbenchAction } from "../state/actions";
import type {
  StudioMediaState,
  WorkflowRunRecord,
  WorkflowStepRunRecord,
  WorkflowStepStatus,
  WorkflowWithRun,
} from "../state/types";
import { navigateTo } from "../navigate";
import { PLATFORM_NAME, PLATFORM_SHORT, UiIcon, PlatformMark } from "../icons";
import { ActionButton, Block, PageFrame, stateFlags, type ViewState } from "./shared";

const ERROR = "Failed to load workflow data: retry or restart the core";

const STAGE_GROUPS = [
  { id: "collect", label: "01 Collect", sub: "Topic" },
  { id: "analyze", label: "02 Analyze", sub: "Prompt" },
  { id: "craft", label: "03 Draft", sub: "Text & Media" },
  { id: "publish", label: "04 Distribute", sub: "" },
  { id: "evolve", label: "05 Evolve", sub: "Run summary" },
];

const STEP_STATUS_META: Record<WorkflowStepStatus, { label: string; cls: string }> = {
  waiting: { label: "Waiting", cls: "badge-neutral" },
  running: { label: "Running", cls: "badge-sky" },
  succeeded: { label: "Succeeded", cls: "badge-active" },
  failed: { label: "Failed", cls: "badge-amber" },
  cancelled: { label: "Cancelled", cls: "badge-neutral" },
};

const RUN_STATUS_LABEL: Record<WorkflowRunRecord["status"], string> = {
  running: "Running",
  waiting_confirmation: "Awaiting confirmation",
  failed: "Failed",
  cancelled: "Cancelled",
  succeeded: "Succeeded",
};

function isLocalStepKind(kind: string): boolean {
  return kind === "collect" || kind === "analyze" || kind === "check" || kind === "evolve";
}

function approvalBadgeLabel(auto: boolean): string {
  return auto ? "Auto-approve on (confirm still required)" : "Manual approval";
}

function workflowGateStep(wf: WorkflowWithRun): WorkflowStep | null {
  return wf.steps.find((s) => normalizeWorkflowStepKind(s.kind, s.title) === "approval" && s.enabled) ?? null;
}

function formatRunTime(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().slice(0, 19).replace("T", " ");
}

function formatLastRunHeader(record?: WorkflowRunRecord | null): string {
  if (!record) return "Never";
  const ts = formatRunTime(record.finishedAt ?? record.startedAt);
  const statusLabel = RUN_STATUS_LABEL[record.status] ?? record.status;
  return `${statusLabel} · ${ts}`;
}

function engineOptionLabel(engine: EngineListRow): string {
  const kindLabel = engine.kind === "api" ? "API" : "CLI";
  const label = engineDisplayName(engine);
  if (engine.kind === "cli" && engine.installed !== true) {
    return `${label} · ${kindLabel} (not installed)`;
  }
  if (engine.kind === "api" && engine.keyless === true) {
    return `${label} · Local (no key needed)`;
  }
  if (engine.kind === "api" && engine.key_configured !== true) {
    return `${label} · ${kindLabel} (no key configured)`;
  }
  return `${label} · ${kindLabel}`;
}

function SkeletonWorkflows() {
  return (
    <div data-testid="workflows-skeleton" style={{ display: "grid", gap: "10px" }}>
      <div style={{ display: "flex", gap: "6px" }}><Block w={110} h={26} /><Block w={130} h={26} /></div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(2,1fr)", gap: "8px" }}>
        {[0, 1, 2, 3, 4, 5].map((i) => <Block key={i} w="100%" h={64} id={`skeleton-signal-${i}`} />)}
      </div>
      <Block w="100%" h={36} id="skeleton-workflow-head" />
      {[0, 1, 2, 3].map((i) => <Block key={i} w="100%" h={44} id={`skeleton-step-${i}`} />)}
    </div>
  );
}

type PublishGateNotice = {
  kind: "error" | "sending" | "unknown_info" | "older_unknown" | "missing_unknown" | "conflict";
  message: string;
  record?: PublishHistoryRecordWire;
  reconcileKey?: string;
  unknownCount?: number;
};

type PublishModalState = {
  stepId: string;
  draftId: string;
  idempotencyKey?: string;
  platforms: string[];
  previewText?: string;
  postTitle: string;
};

export function WorkflowsView({ state = "populated" }: { state?: ViewState }) {
  const wbStore = useWorkbenchStoreOptional();
  const store = useWorkbenchDataOptional();
  const dispatch = useWorkbenchDispatchOptional();
  const ui = useWorkbenchUiOptional();
  const social = useSocialStatusOptional();
  const readError = useWorkbenchReadError();
  const { engines, loading: enginesLoading, error: enginesError } = useAvailableEngines();

  const act = (a: WorkbenchAction) => dispatch?.(a);
  const go = (nav: Parameters<typeof navigateTo>[0]) => {
    act({ type: "nav/set", nav });
    navigateTo(nav);
  };

  const workflows = (store?.workflows ?? []) as WorkflowWithRun[];
  const wf = workflows.find((w) => w.id === store?.activeWorkflowId) ?? workflows[0];
  const cl = store?.closedLoop ?? { activeStageTab: "all", selectedSignalId: "", signals: [], analytics: [] };
  const moreOpen = ui?.workflowMoreOpen ?? false;

  const [signalDraft, setSignalDraft] = useState("");
  const [evolveMode, setEvolveMode] = useState<"none" | "manual" | "csv">("none");
  const [evTitle, setEvTitle] = useState("");
  const [evReads, setEvReads] = useState("");
  const [evSaves, setEvSaves] = useState("");
  const [evDate, setEvDate] = useState(() => todayIsoDate());
  const [evInsight, setEvInsight] = useState("");
  const [evCsvName, setEvCsvName] = useState("");
  const [evPreviewRows, setEvPreviewRows] = useState<ParsedMetricsRow[] | null>(null);
  const [evErrors, setEvErrors] = useState<RowValidationError[]>([]);
  const [evSourceLabel, setEvSourceLabel] = useState("");
  const evImportGenRef = useRef(0);
  const [newStepKind, setNewStepKind] = useState("collect");
  const [newStepTitle, setNewStepTitle] = useState("");
  const [activeRunWfId, setActiveRunWfId] = useState<string | null>(() => getActiveWorkflowRunId());
  const [unlockTarget, setUnlockTarget] = useState<{ id: string; kind: "engine" | "media" } | null>(null);
  const [publishChecking, setPublishChecking] = useState(false);
  const [publishNotice, setPublishNotice] = useState<PublishGateNotice | null>(null);
  const [publishModal, setPublishModal] = useState<PublishModalState | null>(null);
  const [pendingDraftPreview, setPendingDraftPreview] = useState<{
    draftId: string;
    text: string;
    deleted: boolean;
    loading: boolean;
  } | null>(null);

  useEffect(() => subscribeActiveWorkflowRun(setActiveRunWfId), []);

  useEffect(() => {
    if (!moreOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest("#wfMorePopover") || target?.closest("#wfMoreBtn")) return;
      act({ type: "workflow/setMoreMenu", open: false });
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") act({ type: "workflow/setMoreMenu", open: false });
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [moreOpen]);

  const runRecord = wf?.lastRunRecord ?? null;
  const runRecordRef = useRef<WorkflowRunRecord | null>(runRecord);
  runRecordRef.current = runRecord;
  const pendingPublish = runRecord?.pendingPublish ?? null;
  const publishStepRec =
    runRecord?.steps.find(
      (s) =>
        normalizeWorkflowStepKind(s.kind, s.title) === "publish" &&
        (s.status === "waiting" || (s.status === "failed" && s.failureKind === "unknown_outcome")),
    ) ?? null;
  const activePendingDraftId = pendingPublish?.draftId ?? (publishStepRec?.draftId || undefined);

  // Refresh live draft summary when pending publish is visible (e.g. after restart).
  useEffect(() => {
    if (!activePendingDraftId) {
      setPendingDraftPreview(null);
      return;
    }
    let cancelled = false;
    setPendingDraftPreview({ draftId: activePendingDraftId, text: "", deleted: false, loading: true });
    void draftRead({ draft_id: activePendingDraftId })
      .then((rec) => {
        if (cancelled) return;
        setPendingDraftPreview({
          draftId: activePendingDraftId,
          text: rec.text ?? "",
          deleted: false,
          loading: false,
        });
      })
      .catch(() => {
        if (cancelled) return;
        setPendingDraftPreview({
          draftId: activePendingDraftId,
          text: "",
          deleted: true,
          loading: false,
        });
      });
    return () => {
      cancelled = true;
    };
  }, [activePendingDraftId, wf?.id]);

  // Reset publish notices when switching active workflow.
  useEffect(() => {
    setPublishNotice(null);
    setPublishModal(null);
  }, [wf?.id]);

  const boardsRef = useRef(store?.canvas.boards ?? []);
  boardsRef.current = store?.canvas.boards ?? [];
  const mediaConfigs = store?.settings.mediaConfigs ?? {};

  const closeMoreMenu = () => act({ type: "workflow/setMoreMenu", open: false });

  // Show loading skeleton whenever a provider store exists and has not hydrated yet
  // (including the initial "idle" frame before the startup read effect runs).
  if (state === "populated" && wbStore && !wbStore.hydrated) {
    return (
      <PageFrame id="workflows" title="Workflows" subtitle="01 Collect → 02 Analyze → 03 Draft (optional) → 04 Distribute (approval) → 05 Evolve">
        {readError ? (
          <div className="card od-stack" data-testid="workflows-read-error" style={{ gap: "10px", padding: "24px" }}>
            <strong style={{ fontSize: "15px" }}>Unable to read local workbench archive</strong>
            <div style={{ fontSize: "12.5px", color: "var(--ink-muted)" }}>{sanitizeWorkflowText(readError) || ERROR}</div>
            <div>
              <button
                type="button"
                className="pill-btn pill-dark pill-sm"
                data-testid="wfRetryReadBtn"
                onClick={() => { if (dispatch) void retryWorkbenchLoad(dispatch); }}
              >
                Retry read
              </button>
            </div>
          </div>
        ) : (
          <SkeletonWorkflows />
        )}
      </PageFrame>
    );
  }

  if (state === "populated" && readError) {
    return (
      <PageFrame id="workflows" title="Workflows" subtitle="01 Collect → 02 Analyze → 03 Draft (optional) → 04 Distribute (approval) → 05 Evolve">
        <div className="card od-stack" data-testid="workflows-read-error" style={{ gap: "10px", padding: "24px" }}>
          <strong style={{ fontSize: "15px" }}>Unable to read local workbench archive</strong>
          <div style={{ fontSize: "12.5px", color: "var(--ink-muted)" }}>{sanitizeWorkflowText(readError) || ERROR}</div>
          <div>
            <button
              type="button"
              className="pill-btn pill-dark pill-sm"
              data-testid="wfRetryReadBtn"
              onClick={() => { if (dispatch) void retryWorkbenchLoad(dispatch); }}
            >
              Retry read
            </button>
          </div>
        </div>
      </PageFrame>
    );
  }

  if (!wf) {
    return (
      <PageFrame id="workflows" title="Workflows" subtitle="01 Collect → 02 Analyze → 03 Draft (optional) → 04 Distribute (approval) → 05 Evolve">
        <div className="card od-stack" data-testid="workflows-empty-state" style={{ alignItems: "flex-start", gap: "12px", padding: "28px" }}>
          <strong style={{ fontSize: "16px" }}>No workflows yet</strong>
          <p className="section-sub" style={{ margin: 0 }}>Create a closed-loop workflow to connect drafting, approval, and confirmed publishing.</p>
          <button type="button" className="pill-btn pill-dark pill-sm" id="openNewWfDialogBtn" data-testid="wfNewBtn" onClick={() => act({ type: "ui/openDialog", id: "workflowDialog", payload: {} })}>
            <UiIcon name="plus" size={13} /> New Closed-Loop Workflow
          </button>
        </div>
      </PageFrame>
    );
  }

  const blueskyProbeFailed = Boolean(social?.probeFailed);
  const blueskyStatusLabel = blueskyProbeFailed
    ? "Connection status could not be confirmed"
    : social?.bluesky.status === "connected"
      ? `Bluesky connected${social.bluesky.handle ? ` (@${social.bluesky.handle})` : ""}`
      : social?.bluesky.status === "unreachable"
        ? "Unable to connect to Bluesky"
        : "Bluesky not connected";
  const xStatusLabel =
    social?.x.status === "connected"
      ? `X connected${social.x.handle ? ` (@${social.x.handle})` : ""}`
      : social?.x.status === "expired"
        ? "X authorization expired"
        : social?.x.status === "unreachable"
          ? "Unable to connect to X"
          : "X not connected";
  const resolveWorkflowPublishPlatforms = (saved: string[] | undefined): string[] => {
    const list = Array.from(new Set(saved ?? []));
    if (list.some((p) => isPlatformLiveConnectable(p))) return list;
    return Array.from(new Set(["bluesky", ...list]));
  };

  const activePersona = store?.personas.find((p) => p.id === store.activePersonaId);
  const activeProjectId = store?.activeProjectId || undefined;
  const projectStudio = (
    activeProjectId && store
      ? store.studioByProject?.[activeProjectId]
      : undefined
  ) as StudioMediaState | undefined;
  const currentProjectHasBoundDraft = Boolean(projectStudio?.draftId);

  const buildRunnerDeps = () => {
    if (!dispatch) return null;
    return {
      workflow: wf,
      engines,
      homeEngineId: store?.homeEngineId,
      mediaConfigs,
      getLatestBoards: () => boardsRef.current,
      signals: cl.signals,
      selectedSignalId: cl.selectedSignalId,
      personaName: activePersona?.name || undefined,
      personaId: activePersona?.id || undefined,
      memoryEnabled: store?.settings.memoryEnabled !== false,
      activeProjectId,
      currentProjectHasBoundDraft,
      dispatch,
      onSecretLocked: (engineId: string, _stepId: string, info?: { isMedia: boolean; form?: DraftForm }) => {
        setUnlockTarget({ id: engineId, kind: info?.isMedia ? "media" : "engine" });
      },
    };
  };

  const handleSourceCanvas = () => {
    closeMoreMenu();
    const targetBoardId = wf.sourceBoardId;
    if (!targetBoardId || !store) {
      act({ type: "ui/toast", text: "Source board no longer exists" });
      return;
    }
    const board = (store.canvas.boards ?? []).find((b) => b.id === targetBoardId);
    if (!board) {
      act({ type: "ui/toast", text: "Source board no longer exists" });
      return;
    }
    // Switch workspace first when source board lives in another workspace.
    if (board.workspaceId && board.workspaceId !== store.activeWorkspaceId) {
      act({ type: "workspace/switch", workspaceId: board.workspaceId });
    }
    act({ type: "canvas/setActiveBoard", boardId: board.id });
    const existingNodeIds = new Set((board.nodes ?? []).map((n) => n.id));
    // Prefer the most recently run step whose source node still exists.
    let targetNodeId: string | null = null;
    const runSteps = wf.lastRunRecord?.steps ?? [];
    for (let i = runSteps.length - 1; i >= 0; i -= 1) {
      const candidate = runSteps[i].sourceNodeId;
      if (candidate && existingNodeIds.has(candidate)) {
        targetNodeId = candidate;
        break;
      }
    }
    if (!targetNodeId) {
      const firstDef = wf.steps.find((s) => s.sourceNodeId && existingNodeIds.has(s.sourceNodeId));
      targetNodeId = firstDef?.sourceNodeId ?? null;
    }
    if (targetNodeId) {
      act({ type: "canvas/selectNodes", boardId: board.id, nodeIds: [targetNodeId] });
      setPendingFocusNode(board.id, targetNodeId);
    }
    go("canvas");
  };

  const handleRunFullLoop = async () => {
    const deps = buildRunnerDeps();
    if (!deps) return;
    setPublishNotice(null);
    const res = await startWorkflowRun(deps);
    if (!res.ok) {
      act({ type: "ui/toast", text: res.reason });
    }
  };

  const handleRetryStep = async (stepDef: WorkflowStep) => {
    if (normalizeWorkflowStepKind(stepDef.kind, stepDef.title) === "publish") {
      await openPublishConfirm(stepDef.id);
      return;
    }
    const deps = buildRunnerDeps();
    if (!deps) return;
    setPublishNotice(null);
    const res = await retryWorkflowFromStep(deps, stepDef.id);
    if (!res.ok) {
      act({ type: "ui/toast", text: res.reason });
    }
  };

  const handleApproveStep = async (stepId: string) => {
    const deps = buildRunnerDeps();
    if (!deps) return;
    const res = await approveWorkflowStep(deps, stepId);
    if (!res.ok) {
      act({ type: "ui/toast", text: res.reason });
    }
  };

  const handleKeepDrafts = () => {
    if (!dispatch) return;
    keepWorkflowDrafts(wf, dispatch);
    setPublishNotice(null);
    setPublishModal(null);
    act({ type: "ui/toast", text: "Kept as draft (not published)" });
  };

  const openDraftIn = async (draftId: string, target: "studio" | "project") => {
    try {
      const rec = await draftRead({ draft_id: draftId });
      act({
        type: "studio/bindDraft",
        draftId,
        body: rec.text ?? "",
        ...(target === "project" && activeProjectId ? { projectId: activeProjectId } : {}),
      });
      go(target);
    } catch {
      act({ type: "ui/toast", text: "Draft deleted" });
    }
  };

  const openPublishConfirm = async (stepIdOverride?: string, explicitReconcileKey?: string) => {
    const rec = wf.lastRunRecord;
    const targetStep =
      (stepIdOverride ? rec?.steps.find((s) => s.stepId === stepIdOverride) : undefined) ??
      rec?.steps.find(
        (s) =>
          normalizeWorkflowStepKind(s.kind, s.title) === "publish" &&
          (s.status === "waiting" || s.status === "failed"),
      );
    if (!rec || !targetStep) return;

    // Ensure no enabled approval step is still pending.
    const enabledIds = new Set(wf.steps.filter((s) => s.enabled).map((s) => s.id));
    if (
      rec.steps.some(
        (s) =>
          normalizeWorkflowStepKind(s.kind, s.title) === "approval" &&
          enabledIds.has(s.stepId) &&
          s.status !== "succeeded",
      )
    ) {
      act({ type: "ui/toast", text: "Complete the approval step first" });
      return;
    }

    const draftId = rec.pendingPublish?.draftId ?? targetStep.draftId;
    if (!draftId) {
      act({ type: "ui/toast", text: "No draft available to publish yet" });
      return;
    }

    // Check draft exists before reconciling / opening modal.
    let previewText = "";
    try {
      const draft = await draftRead({ draft_id: draftId });
      previewText = draft.text ?? "";
    } catch {
      setPublishNotice({ kind: "error", message: "Draft was deleted; cannot open publish confirmation" });
      act({ type: "ui/toast", text: "Draft deleted" });
      return;
    }

    const localKey = targetStep.idempotencyKey ?? rec.pendingPublish?.idempotencyKey;
    const localRecordId = targetStep.recordId ?? rec.pendingPublish?.recordId;
    const localFailureKind = targetStep.failureKind ?? rec.pendingPublish?.failureKind;
    const windowStartIso = rec.pendingPublish?.createdAt ?? rec.startedAt;

    setPublishChecking(true);
    try {
      const targetPublishPlatforms = resolveWorkflowPublishPlatforms(wf.platforms);
      const liveTargetPlatforms = targetPublishPlatforms.filter((p) => isPlatformLiveConnectable(p));
      const check = await reconcilePublishHistory({
        draftId,
        platforms: liveTargetPlatforms,
        localKey,
        localRecordId,
        localFailureKind,
        windowStartIso,
        expectedUnknownKey: explicitReconcileKey,
      });

      if (check.action === "error") {
        setPublishNotice({ kind: "error", message: check.message });
        return;
      }
      if (check.action === "sending") {
        setPublishNotice({ kind: "sending", message: check.message, record: check.record });
        return;
      }

      if (explicitReconcileKey) {
        if (check.action === "published") {
          setPublishNotice({
            kind: "error",
            message: `Previous unknown-outcome record (${check.record.record_id}) is now published; kept pending confirmation state. Re-check status.`,
            record: check.record,
          });
          return;
        }
        if (
          check.action !== "reconcile_unknown" ||
          check.missingFromHistory ||
          check.idempotencyKey !== explicitReconcileKey
        ) {
          setPublishNotice({
            kind: "error",
            message: "Original idempotency key no longer matches an unresolved record; kept pending confirmation state. Re-check status.",
            record: check.action === "reconcile_unknown" ? check.record : undefined,
          });
          return;
        }
        setPublishNotice({
          kind: "unknown_info",
          message: check.message ?? "Previous publish outcome was uncertain; reconciling with original idempotency key",
          record: check.record,
          reconcileKey: explicitReconcileKey,
          unknownCount: check.unknownCount,
        });
        const platforms = targetPublishPlatforms;
        setPublishModal({
          stepId: targetStep.stepId,
          draftId,
          idempotencyKey: explicitReconcileKey,
          platforms,
          previewText,
          postTitle: wf.name.split(":")[0].trim() || wf.name,
        });
        return;
      }
      if (check.action === "published") {
        if (dispatch) {
          const next = applyPublishSuccessToRun(rec, targetStep.stepId, {
            record_id: check.record.record_id,
            url: check.record.url,
            uri: check.record.uri ?? "",
            draft_id: draftId,
          });
          dispatch({ type: "workflow/setRunRecord", workflowId: wf.id, record: next });
        }
        setPublishNotice(null);
        act({ type: "ui/toast", text: "Publish succeeded; status synced" });
        return;
      }
      if (check.action === "reconcile_unknown") {
        if (check.missingFromHistory) {
          setPublishNotice({
            kind: "missing_unknown",
            message: check.message ?? "Original unknown-outcome record was not found in publish history; kept original idempotency key",
            reconcileKey: check.idempotencyKey,
            unknownCount: check.unknownCount,
          });
          return;
        }
        if (check.olderOnly) {
          setPublishNotice({
            kind: "older_unknown",
            message: check.message ?? "Found an earlier unknown-outcome record; verify on the platform first",
            record: check.record,
            reconcileKey: check.idempotencyKey,
            unknownCount: check.unknownCount,
          });
          return;
        }
        setPublishNotice({
          kind: "unknown_info",
          message: check.message ?? "Previous publish outcome was uncertain; reconciling with original idempotency key",
          record: check.record,
          reconcileKey: check.idempotencyKey,
          unknownCount: check.unknownCount,
        });
        const platforms = targetPublishPlatforms;
        setPublishModal({
          stepId: targetStep.stepId,
          draftId,
          idempotencyKey: check.idempotencyKey,
          platforms,
          previewText,
          postTitle: wf.name.split(":")[0].trim() || wf.name,
        });
        return;
      }

      if (check.clearedStaleUnknown && dispatch) {
        const cleared = clearStaleUnknownInRun(rec, targetStep.stepId);
        dispatch({ type: "workflow/setRunRecord", workflowId: wf.id, record: cleared });
      }
      setPublishNotice(null);
      const platforms = targetPublishPlatforms;
      setPublishModal({
        stepId: targetStep.stepId,
        draftId,
        platforms,
        previewText,
        postTitle: wf.name.split(":")[0].trim() || wf.name,
      });
    } finally {
      setPublishChecking(false);
    }
  };

  const addSignal = () => {
    const title = signalDraft.trim();
    if (!title) return;
    if (cl.signals.some((s) => s.title.trim() === title)) return;
    act({
      type: "closedLoop/addSignal",
      signal: { id: `sig-custom-${Date.now()}`, score: 70, source: "Manual", title, angle: title },
    });
    setSignalDraft("");
    act({ type: "ui/toast", text: `Added signal "${title}"` });
  };

  const pullSignals = () => {
    act({ type: "ui/toast", text: "Topics are not fetched automatically; add them manually" });
  };

  const gateStep = workflowGateStep(wf);
  const filteredSteps =
    cl.activeStageTab === "all"
      ? wf.steps
      : wf.steps.filter((st) => stageKindToTab(normalizeWorkflowStepKind(st.kind, st.title)) === cl.activeStageTab);

  const stepRecordById = new Map<string, WorkflowStepRunRecord>(
    (runRecord?.steps ?? []).map((sr) => [sr.stepId, sr]),
  );

  const curRunningIdx = runRecord ? runRecord.steps.findIndex((s) => s.status === "running" || s.status === "waiting") : -1;
  const stepButtonLabel = runRecord
    ? curRunningIdx >= 0
      ? `Step ${curRunningIdx + 1}/${wf.steps.length}`
      : `${runRecord.steps.filter((s) => s.status === "succeeded").length}/${wf.steps.length} done`
    : `${wf.steps.length} steps`;

  const curStepObj = curRunningIdx >= 0 ? wf.steps[curRunningIdx] : undefined;
  const curKind = curStepObj ? stageKindToTab(normalizeWorkflowStepKind(curStepObj.kind, curStepObj.title)) : "";
  const activeIdx = curKind ? ["collect", "analyze", "craft", "publish", "evolve"].indexOf(curKind) : -1;

  const isThisWorkflowRunning = activeRunWfId === wf.id;
  const approvalWaitingStep =
    runRecord?.steps.find(
      (s) => normalizeWorkflowStepKind(s.kind, s.title) === "approval" && s.status === "waiting",
    ) ?? null;
  const enabledApprovalPending = Boolean(
    approvalWaitingStep &&
      wf.steps.some((s) => s.id === approvalWaitingStep.stepId && s.enabled),
  );
  const showPendingPublishCard = Boolean(
    runRecord && !enabledApprovalPending && (runRecord.pendingPublish || publishStepRec),
  );
  const unsupportedPlatforms = (wf.platforms ?? []).filter((p) => !isPlatformLiveConnectable(p));
  const publishTargetPlatforms = resolveWorkflowPublishPlatforms(wf.platforms);
  const publishTargetLabel = publishTargetPlatforms
    .filter((p) => isPlatformLiveConnectable(p))
    .map((p) => (p === "x" ? "X" : "Bluesky"))
    .join(" & ") || "Bluesky";

  // Always include live-connectable platforms (Bluesky, X) in Targets row (never truncated).
  const targetPlatformIds = Array.from(
    new Set([
      ...MOCK_DESTINATIONS.slice(0, 8).map((d) => d.id),
      "bluesky",
      "x",
      ...(wf.platforms ?? []),
    ]),
  );

  const populated = (
    <div className="od-stack" style={{ "--od-gap": "16px" } as React.CSSProperties}>
      <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap" }} data-testid="workflow-chips">
        <div className="od-cluster">
          {workflows.map((w) => (
            <button
              type="button"
              key={w.id}
              className={`pill-btn pill-sm ${w.id === wf.id ? "pill-dark" : "pill-outline"}`}
              aria-pressed={w.id === wf.id}
              data-active={w.id === wf.id ? "true" : "false"}
              data-testid={`wfChip-${w.id}`}
              onClick={() => { if (w.id !== wf.id) act({ type: "workflow/setActive", workflowId: w.id }); }}
            >
              {w.name.split(":")[0]}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="pill-btn pill-sky pill-sm"
          id="openNewWfDialogBtn"
          data-testid="wfNewBtn"
          onClick={() => act({ type: "ui/openDialog", id: "workflowDialog", payload: {} })}
        >
          <UiIcon name="plus" size={13} /> New Closed-Loop Workflow
        </button>
      </div>

      <div className="cards-2col" data-testid="workflow-cards-2col">
        <div className="card od-stack" style={{ "--od-gap": "10px" } as React.CSSProperties}>
          <div className="od-row" style={{ justifyContent: "space-between", gap: "6px" }}>
            <div className="od-cluster" style={{ "--od-gap": "6px" } as React.CSSProperties}>
              <strong>01–02 · Topic Signals &amp; Value Score</strong>
              <span className="badge-pill badge-neutral" data-testid="wfSignalsSampleBadge">Sample data</span>
            </div>
            <button type="button" className="pill-btn pill-light pill-sm" id="wfPullSignalsBtn" data-testid="wfPullSignalsBtn" onClick={pullSignals}>
              <UiIcon name="refresh" size={12} /> Pull Signals
            </button>
          </div>
          {cl.signals.map((sig: ClosedLoopSignal) => {
            const picked = cl.selectedSignalId === sig.id;
            return (
              <div key={sig.id} className="card-subtle od-row" style={{ justifyContent: "space-between", gap: "10px", borderColor: picked ? "var(--sky-accent)" : "var(--rule-light)" }}>
                <div>
                  <div className="od-cluster" style={{ "--od-gap": "6px" } as React.CSSProperties}>
                    <span className="badge-pill badge-sky">{sig.score}/100</span>
                    <span style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>{sig.source}</span>
                  </div>
                  <div style={{ fontSize: "13px", fontWeight: 700, marginTop: "3px" }}>{sig.title}</div>
                  <div style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>Angle: {sig.angle}</div>
                </div>
                <div className="od-cluster" style={{ "--od-gap": "5px", flexShrink: 0 } as React.CSSProperties}>
                  <button type="button" className={`pill-btn ${picked ? "pill-dark" : "pill-light"} pill-sm`} data-testid={`wfPickSignal-${sig.id}`} onClick={() => act({ type: "closedLoop/selectSignal", signalId: sig.id })}>{picked ? "Picked" : "Pick"}</button>
                  <button type="button" className="pill-btn pill-sky pill-sm" data-testid={`wfSignalStudio-${sig.id}`} onClick={() => { act({ type: "closedLoop/selectSignal", signalId: sig.id }); go("studio"); }}>Studio ›</button>
                  <button type="button" className="pill-btn pill-outline pill-sm" data-testid={`wfSignalProject-${sig.id}`} onClick={() => { act({ type: "closedLoop/selectSignal", signalId: sig.id }); go("project"); }}>+ Project</button>
                </div>
              </div>
            );
          })}
          <div className="od-row" style={{ gap: "6px", paddingTop: "4px" }}>
            <input className="input" id="wfNewSignalInput" data-testid="wfNewSignalInput" type="text" placeholder="Add topic idea or news URL..." style={{ padding: "6px 10px", fontSize: "12.5px" }} value={signalDraft} onChange={(e) => setSignalDraft(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addSignal(); } }} />
            <button type="button" className="pill-btn pill-light pill-sm" id="wfAddCustomSignalBtn" data-testid="wfAddSignalBtn" onClick={addSignal}>+ Signal</button>
          </div>
        </div>
        <div className="card od-stack" style={{ "--od-gap": "10px" } as React.CSSProperties}>
          <div className="od-row" style={{ justifyContent: "space-between", gap: "6px", flexWrap: "wrap" }}>
            <div className="od-cluster" style={{ "--od-gap": "6px" } as React.CSSProperties}>
              <strong>05 · Post Data &amp; Memory Evolution</strong>
              <span className="badge-pill badge-neutral" data-testid="wfAnalyticsSampleBadge">
                {(store?.calendar.events ?? []).filter((e) => e.status === "published").length} published · {(store?.calendar.events ?? []).filter((e) => e.status === "scheduled").length} scheduled
              </span>
            </div>
            <div className="od-cluster" style={{ "--od-gap": "6px", flexWrap: "wrap" } as React.CSSProperties}>
              <span className="badge-pill badge-neutral" data-testid="wfEvolveApiStatus">API sync: Not connected</span>
              <span className="badge-pill badge-neutral" data-testid="wfEvolveAppliedBadge">
                {cl.analytics.filter((a) => a.applied).length}/{cl.analytics.length} applied
              </span>
              <span className="badge-pill badge-active">Feedback Loop</span>
            </div>
          </div>
          <div className="od-cluster" style={{ "--od-gap": "6px", flexWrap: "wrap" } as React.CSSProperties}>
            <button
              type="button"
              className={`pill-btn ${evolveMode === "manual" ? "pill-dark" : "pill-light"} pill-sm`}
              data-testid="wfEvolveManualToggle"
              aria-expanded={evolveMode === "manual"}
              onClick={() => {
                evImportGenRef.current += 1;
                setEvErrors([]);
                setEvPreviewRows(null);
                setEvSourceLabel("");
                setEvolveMode((m) => (m === "manual" ? "none" : "manual"));
              }}
            >
              Add Metrics
            </button>
            <button
              type="button"
              className={`pill-btn ${evolveMode === "csv" ? "pill-dark" : "pill-light"} pill-sm`}
              data-testid="wfEvolveCsvToggle"
              aria-expanded={evolveMode === "csv"}
              onClick={() => {
                evImportGenRef.current += 1;
                setEvErrors([]);
                setEvPreviewRows(null);
                setEvSourceLabel("");
                setEvolveMode((m) => (m === "csv" ? "none" : "csv"));
              }}
            >
              Import CSV
            </button>
          </div>
          {evolveMode === "manual" ? (
            <div className="card-subtle od-stack" data-testid="wfEvolveManualForm" style={{ "--od-gap": "8px" } as React.CSSProperties}>
              <div className="od-row" style={{ gap: "6px", flexWrap: "wrap" }}>
                <input className="input" data-testid="wfEvolveTitleInput" type="text" placeholder="Post title (required)" value={evTitle} onChange={(e) => { setEvTitle(e.target.value); setEvPreviewRows(null); setEvErrors([]); }} style={{ flex: "2 1 160px", padding: "6px 10px", fontSize: "12.5px" }} />
                <input className="input" data-testid="wfEvolveReadsInput" type="text" inputMode="numeric" placeholder="Reads" value={evReads} onChange={(e) => { setEvReads(e.target.value); setEvPreviewRows(null); setEvErrors([]); }} style={{ flex: "1 1 80px", padding: "6px 10px", fontSize: "12.5px" }} />
                <input className="input" data-testid="wfEvolveSavesInput" type="text" inputMode="numeric" placeholder="Saves" value={evSaves} onChange={(e) => { setEvSaves(e.target.value); setEvPreviewRows(null); setEvErrors([]); }} style={{ flex: "1 1 80px", padding: "6px 10px", fontSize: "12.5px" }} />
                <input className="input" data-testid="wfEvolveDateInput" type="text" placeholder="YYYY-MM-DD" value={evDate} onChange={(e) => { setEvDate(e.target.value); setEvPreviewRows(null); setEvErrors([]); }} style={{ flex: "1 1 110px", padding: "6px 10px", fontSize: "12.5px" }} />
              </div>
              <input className="input" data-testid="wfEvolveInsightInput" type="text" placeholder="Optional note or takeaway..." value={evInsight} onChange={(e) => { setEvInsight(e.target.value); setEvPreviewRows(null); setEvErrors([]); }} style={{ padding: "6px 10px", fontSize: "12.5px" }} />
              <div className="od-cluster" style={{ "--od-gap": "6px" } as React.CSSProperties}>
                <button
                  type="button"
                  className="pill-btn pill-sky pill-sm"
                  data-testid="wfEvolveManualPreviewBtn"
                  onClick={() => {
                    const res = validateManualMetrics({ title: evTitle, reads: evReads, saves: evSaves, date: evDate, insight: evInsight });
                    if (!res.ok) {
                      setEvErrors(res.errors);
                      setEvPreviewRows(null);
                      return;
                    }
                    setEvErrors([]);
                    setEvSourceLabel("Manual");
                    setEvPreviewRows(res.rows);
                  }}
                >
                  Preview
                </button>
                <button
                  type="button"
                  className="pill-btn pill-outline pill-sm"
                  data-testid="wfEvolveCancelBtn"
                  onClick={() => {
                    evImportGenRef.current += 1;
                    setEvolveMode("none");
                    setEvPreviewRows(null);
                    setEvErrors([]);
                  }}
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : null}
          {evolveMode === "csv" ? (
            <div className="card-subtle od-stack" data-testid="wfEvolveCsvForm" style={{ "--od-gap": "8px" } as React.CSSProperties}>
              <div style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>
                Required CSV headers: <code>title,reads,saves</code> (optional: <code>date,insight</code>). Max {EVOLVE_MAX_ENTRIES} rows per file.
              </div>
              <div className="od-cluster" style={{ "--od-gap": "8px", flexWrap: "wrap" } as React.CSSProperties}>
                <input
                  type="file"
                  accept=".csv,text/csv"
                  data-testid="wfEvolveCsvInput"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (!file) return;
                    const gen = evImportGenRef.current + 1;
                    evImportGenRef.current = gen;
                    setEvCsvName(file.name);
                    setEvErrors([]);
                    setEvPreviewRows(null);
                    const reader = new FileReader();
                    reader.onload = () => {
                      if (evImportGenRef.current !== gen) return;
                      const text = typeof reader.result === "string" ? reader.result : "";
                      const res = parseEvolveCsv(text);
                      if (!res.ok) {
                        setEvErrors(res.errors);
                        setEvPreviewRows(null);
                        return;
                      }
                      setEvErrors([]);
                      setEvSourceLabel(`CSV: ${file.name}`);
                      setEvPreviewRows(res.rows);
                    };
                    reader.onerror = () => {
                      if (evImportGenRef.current !== gen) return;
                      setEvErrors([{ row: 0, message: "Failed to read selected CSV file." }]);
                      setEvPreviewRows(null);
                    };
                    reader.readAsText(file);
                  }}
                />
                <button
                  type="button"
                  className="pill-btn pill-outline pill-sm"
                  data-testid="wfEvolveCancelBtn"
                  onClick={() => {
                    evImportGenRef.current += 1;
                    setEvolveMode("none");
                    setEvPreviewRows(null);
                    setEvErrors([]);
                    setEvCsvName("");
                  }}
                >
                  Cancel
                </button>
              </div>
              {evCsvName ? <div style={{ fontSize: "11px", color: "var(--ink-subtle)" }}>Selected: {evCsvName}</div> : null}
            </div>
          ) : null}
          {evErrors.length > 0 ? (
            <div className="card-subtle od-stack" data-testid="wfEvolveImportError" style={{ "--od-gap": "4px", border: "1px solid rgba(242, 139, 130, 0.35)", fontSize: "12px" } as React.CSSProperties}>
              <strong style={{ color: "var(--red-ink)" }}>Validation failed — no rows applied</strong>
              {evErrors.map((err, i) => (
                <div key={i} style={{ color: "var(--red-ink)", fontSize: "11.5px" }}>
                  {err.row > 0 ? `Row ${err.row}: ` : ""}{err.message}
                </div>
              ))}
            </div>
          ) : null}
          {evPreviewRows && evPreviewRows.length > 0 ? (
            <div className="card-subtle od-stack" data-testid="wfEvolveImportPreview" style={{ "--od-gap": "6px", fontSize: "12px" } as React.CSSProperties}>
              <div className="od-row" style={{ justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                <strong>Preview ({evPreviewRows.length} {evPreviewRows.length === 1 ? "row" : "rows"} · {evSourceLabel})</strong>
                <div className="od-cluster" style={{ "--od-gap": "6px" } as React.CSSProperties}>
                  <button
                    type="button"
                    className="pill-btn pill-dark pill-sm"
                    data-testid="wfEvolveConfirmImportBtn"
                    onClick={() => {
                      const stamp = Date.now();
                      const src = evSourceLabel || "Manual";
                      for (let i = evPreviewRows.length - 1; i >= 0; i -= 1) {
                        const item = buildAnalyticsItem(evPreviewRows[i], src, `${stamp}-${i}`);
                        act({ type: "closedLoop/addAnalytics", item });
                      }
                      act({ type: "ui/toast", text: `Added ${evPreviewRows.length} metrics row(s) (${src})` });
                      setEvPreviewRows(null);
                      setEvErrors([]);
                      setEvolveMode("none");
                      setEvTitle("");
                      setEvReads("");
                      setEvSaves("");
                      setEvInsight("");
                      setEvCsvName("");
                    }}
                  >
                    Confirm &amp; Add
                  </button>
                  <button
                    type="button"
                    className="pill-btn pill-outline pill-sm"
                    data-testid="wfEvolvePreviewCancelBtn"
                    onClick={() => {
                      setEvPreviewRows(null);
                      setEvErrors([]);
                    }}
                  >
                    Discard
                  </button>
                </div>
              </div>
              {cl.analytics.length + evPreviewRows.length > EVOLVE_MAX_ENTRIES ? (
                <div className="badge-pill badge-amber" data-testid="wfEvolveCapWarning">
                  Evolve keeps the latest {EVOLVE_MAX_ENTRIES} entries; older entries will roll off.
                </div>
              ) : null}
              {evPreviewRows.map((row) => (
                <div key={row.row} className="od-row" style={{ justifyContent: "space-between", gap: "8px", fontSize: "11.5px" }}>
                  <span>{row.title} · {row.date}</span>
                  <span style={{ fontFamily: "var(--font-mono)" }}>{row.reads} reads · {row.saves} saves</span>
                </div>
              ))}
            </div>
          ) : null}
          {cl.analytics.length === 0 ? (
            <div className="card-subtle" data-testid="wfEvolveEmptyState" style={{ fontSize: "12px", color: "var(--ink-muted)" }}>
              No post metrics recorded yet. Use Add Metrics or Import CSV to start evolving memory from real results.
            </div>
          ) : null}
          {cl.analytics.map((an) => (
            <div key={an.id} className="card-subtle od-stack" style={{ "--od-gap": "6px" } as React.CSSProperties}>
              <div className="od-row" style={{ justifyContent: "space-between" }}>
                <strong style={{ fontSize: "13px" }}>{an.title}</strong>
                <span style={{ fontFamily: "var(--font-mono)", fontSize: "11.5px" }}>{an.reads} · {an.saves} saves</span>
              </div>
              <div style={{ fontSize: "12px", color: "var(--ink-ui)" }}>{an.insight}</div>
              <div style={{ fontSize: "11.5px", color: "var(--ink-muted)" }} data-testid={`wfPerReach-${an.id}`}>
                {perReachFeedback({ reach: parseDisplayCount(an.reads), saves: parseDisplayCount(an.saves) }).suggestion}
              </div>
              <div className="od-row" style={{ justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                {an.applied ? (
                  <div className="od-cluster" style={{ "--od-gap": "6px", fontSize: "11.5px", color: "var(--ink-muted)" } as React.CSSProperties}>
                    <span className="badge-pill badge-active" data-testid={`wfInsightApplied-${an.id}`}>Saved to Memory</span>
                    <button
                      type="button"
                      className="home-path-linkbtn"
                      data-testid={`wfEvolveViewPersonaBtn-${an.id}`}
                      onClick={() => go("persona")}
                    >
                      View in Persona ›
                    </button>
                  </div>
                ) : (
                  <span style={{ fontSize: "11px", color: "var(--ink-subtle)" }}>
                    Saves to active scope Memory for future drafts.
                  </span>
                )}
                <button
                  type="button"
                  className={`pill-btn ${an.applied ? "pill-light" : "pill-sky"} pill-sm`}
                  disabled={an.applied}
                  data-testid={`wfApplyInsight-${an.id}`}
                  onClick={() => {
                    const scope = store?.activeProjectId
                      ? `project:${store.activeProjectId}`
                      : store?.activePersonaId
                        ? `persona:${store.activePersonaId}`
                        : "global";
                    act({ type: "closedLoop/applyInsight", insightId: an.id });
                    act({
                      type: "settings/addMemory",
                      memory: {
                        id: `mem-wf-${an.id}-${Date.now()}`,
                        title: an.title,
                        text: an.insight,
                        scope,
                        locked: true,
                      },
                    });
                    act({ type: "ui/toast", text: `Saved insight to Memory (${scope})` });
                  }}
                >
                  {an.applied ? "Applied to Memory" : "Apply Insight to Memory"}
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>

      <div className="card od-stack" style={{ "--od-gap": "14px" } as React.CSSProperties}>
        <div className="od-stack" style={{ "--od-gap": "4px" } as React.CSSProperties}>
          <div className="od-row wf-head-row" data-testid="workflow-head">
            <div className="od-cluster wf-head-inputs" style={{ "--od-gap": "6px", flex: "1", minWidth: "240px" } as React.CSSProperties}>
              <input className="input" id="wfEditNameInput" data-testid="wfNameInput" type="text" value={wf.name} aria-label="Workflow name" onChange={(e) => act({ type: "workflow/update", workflowId: wf.id, patch: { name: e.target.value } })} style={{ fontSize: "15.5px", fontWeight: 700, padding: "0 9px", flex: "1", minWidth: "220px" }} />
              <input className="input" id="wfEditSchedInput" data-testid="wfScheduleInput" type="text" value={wf.schedule} aria-label="Workflow schedule" onChange={(e) => act({ type: "workflow/update", workflowId: wf.id, patch: { schedule: e.target.value } })} style={{ width: "165px", padding: "0 9px", fontSize: "12px" }} />
            </div>
            <div className="od-cluster wf-head-actions">
              <span className={`badge-pill ${wf.autoApprove ? "badge-amber" : "badge-active"}`}>
                <UiIcon name={wf.autoApprove ? "bolt" : "lock"} size={10} /> {approvalBadgeLabel(wf.autoApprove)}
              </span>
              <label className="pill-btn pill-light pill-sm wf-auto-approve-label" title="Publishing always requires confirmation">
                <span>Auto-approve</span>
                <input
                  type="checkbox"
                  data-testid="wfAutoApprove"
                  checked={wf.autoApprove}
                  onChange={(e) => {
                    act({ type: "workflow/setAutoApprove", workflowId: wf.id, value: e.target.checked });
                    act({ type: "ui/toast", text: e.target.checked ? "Auto-approve on (publishing still requires confirmation)" : "Auto-approve off" });
                  }}
                />
              </label>
              <button
                type="button"
                className="pill-btn pill-light pill-sm"
                id="wfTogglePausedBtn"
                data-testid="wfPauseBtn"
                onClick={() => {
                  act({ type: "workflow/togglePause", workflowId: wf.id });
                  act({ type: "ui/toast", text: wf.paused ? "Workflow resumed" : "Workflow paused" });
                }}
              >
                {wf.paused ? "Resume schedule" : "Pause schedule"}
              </button>
              <span className="wf-more-anchor">
                <button type="button" className="pill-btn pill-light pill-sm" id="wfMoreBtn" data-testid="wfMoreBtn" aria-haspopup="true" aria-expanded={moreOpen} aria-label="More workflow actions" title="More actions" onClick={() => act({ type: "workflow/toggleMoreMenu" })}>
                  <UiIcon name="more" size={14} />
                </button>
                <div className="composer-popover drop-down align-right wf-more-menu" id="wfMorePopover" role="menu" hidden={!moreOpen}>
                  {wf.sourceBoardId ? (
                    <button type="button" className="popover-option" role="menuitem" data-testid="wfSourceCanvasBtn" onClick={handleSourceCanvas}><UiIcon name="canvas" size={13} /> Source Canvas</button>
                  ) : null}
                  <button
                    type="button"
                    className="popover-option"
                    role="menuitem"
                    id="wfDryRunBtn"
                    data-testid="wfDryRunBtn"
                    onClick={() => {
                      closeMoreMenu();
                      act({ type: "ui/toast", text: "Run directly; publishing still requires confirmation" });
                    }}
                  >
                    <UiIcon name="eye" size={13} /> Dry Run
                  </button>
                  <button type="button" className="popover-option" role="menuitem" id="wfOpenInStudioBtn" data-testid="wfOpenStudioBtn" onClick={() => { closeMoreMenu(); go("studio"); }}><UiIcon name="sparkles" size={13} /> Open in Studio</button>
                  <button
                    type="button"
                    className="popover-option"
                    role="menuitem"
                    data-testid="wfAddToCampaignBtn"
                    onClick={() => {
                      closeMoreMenu();
                      const planId = `plan-${Date.now()}`;
                      const todayIso = store?.calendar.todayIso || new Date().toISOString().slice(0, 10);
                      act({
                        type: "campaign/create",
                        campaign: {
                          id: planId,
                          name: `${wf.name} Campaign`,
                          kind: "batch",
                          startDate: todayIso,
                          days: 7,
                          perDay: 2,
                          platforms: [...(wf.platforms || [])],
                          personaId: store?.activePersonaId || "",
                          autoApprove: wf.autoApprove,
                          status: "draft",
                          assetIds: [],
                          source: wf.name,
                          preparedAt: "",
                          dryRunAt: "",
                          expanded: false,
                          lastAction: "Created from Workflow",
                        },
                      });
                      act({ type: "ui/toast", text: `Added "${wf.name}" to Campaigns` });
                      go("campaigns");
                    }}
                  >
                    <UiIcon name="calendar" size={13} /> Add to Campaign
                  </button>
                  <button
                    type="button"
                    className="popover-option"
                    role="menuitem"
                    data-testid="wfScheduleOnCalendarBtn"
                    onClick={() => {
                      closeMoreMenu();
                      act({
                        type: "ui/openDialog",
                        id: "calendarDialog",
                        payload: {
                          title: wf.name,
                          body: `Scheduled from workflow "${wf.name}" (${wf.steps.length} step${wf.steps.length === 1 ? "" : "s"}).`,
                          platforms: [...(wf.platforms || [])],
                          workflowId: wf.id,
                          ...(wf.sourceBoardId ? { sourceBoardId: wf.sourceBoardId } : {}),
                        },
                      });
                    }}
                  >
                    <UiIcon name="calendar" size={13} /> Schedule on Calendar
                  </button>
                  <div className="wf-more-sep"></div>
                  <button
                    type="button"
                    className="popover-option"
                    role="menuitem"
                    id="wfDeleteBtn"
                    data-testid="wfDeleteBtn"
                    style={{ color: "#f87171" }}
                    onClick={() => {
                      closeMoreMenu();
                      if (!canDeleteWorkflow(wf.id)) {
                        act({ type: "ui/toast", text: "Cancel the current run first" });
                        return;
                      }
                      act({ type: "ui/openDialog", id: "workflowDialog", payload: { deleteId: wf.id } });
                    }}
                  >
                    <UiIcon name="trash" size={13} /> Delete workflow
                  </button>
                </div>
              </span>
            </div>
          </div>
          <div style={{ fontSize: "12px", color: "var(--ink-muted)" }} data-testid="wfLastRunLine">
            Last run · {formatLastRunHeader(runRecord)}
            {wf.paused ? <span className="badge-pill badge-amber" style={{ marginLeft: "8px" }}>Paused</span> : null}
            <span style={{ marginLeft: "10px", fontSize: "11px" }}>Publishing still requires confirmation</span>
          </div>
        </div>

        <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
          <div className="od-cluster" style={{ "--od-gap": "5px", flexWrap: "wrap" } as React.CSSProperties} data-testid="wfTargetsRow">
            <span style={{ fontSize: "11.5px", fontWeight: 700, color: "var(--ink-muted)" }}>Targets:</span>
            {targetPlatformIds.map((pid) => {
              const on = (wf.platforms || []).includes(pid);
              const isBluesky = pid === "bluesky";
              const isX = pid === "x";
              const title = isBluesky
                ? `${PLATFORM_NAME[pid] ?? pid} · ${blueskyStatusLabel}`
                : isX
                  ? `${PLATFORM_NAME[pid] ?? pid} · ${xStatusLabel}`
                  : `${PLATFORM_NAME[pid] ?? pid} · Coming soon`;
              const isConnected =
                (isBluesky && social?.bluesky.status === "connected" && !blueskyProbeFailed) ||
                (isX && social?.x.status === "connected");
              return (
                <span
                  key={pid}
                  className={`pill-btn pill-sm ${on ? "pill-dark" : "pill-light"}`}
                  style={{ padding: "3px 8px", fontSize: "11px" }}
                  title={title}
                  aria-label={title}
                  data-testid={`wfTarget-${pid}`}
                >
                  <PlatformMark id={pid} size={10} /> {PLATFORM_SHORT[pid] ?? pid}
                  {isConnected ? " · Connected" : ""}
                </span>
              );
            })}
            <span className="badge-pill badge-neutral" data-testid="wfBlueskyStatusBadge">
              {blueskyStatusLabel}
            </span>
          </div>
          <div className="wf-run-row">
            {wf.frozenRules?.length ? (
              <span className="badge-pill badge-sky" title="Locked rules this loop must respect">
                <UiIcon name="lock" size={10} /> {wf.frozenRules.length} locked rule{wf.frozenRules.length === 1 ? "" : "s"}
              </span>
            ) : null}
            <button
              type="button"
              className="pill-btn pill-light pill-sm"
              id="wfRunNextBtn"
              data-testid="wfRunNextBtn"
              disabled
              aria-label={stepButtonLabel}
            >
              {stepButtonLabel}
            </button>
            {isThisWorkflowRunning ? (
              <button
                type="button"
                className="pill-btn pill-outline pill-sm"
                data-testid="wfCancelRunBtn"
                onClick={() => { void cancelActiveWorkflowRun(); }}
              >
                Cancel run
              </button>
            ) : null}
            <button
              type="button"
              className="pill-btn pill-dark pill-sm"
              id="wfRunFullLoopBtn"
              data-testid="wfRunFullLoopBtn"
              disabled={isThisWorkflowRunning}
              onClick={() => { void handleRunFullLoop(); }}
            >
              <UiIcon name="play" size={12} /> Run Full Loop
            </button>
          </div>
        </div>

        {enabledApprovalPending && approvalWaitingStep ? (
          <div className="dry-run-card" data-testid="wfApprovalCard" style={{ borderColor: "var(--sky-accent)", background: "var(--sky-soft)" }}>
            <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "10px" }}>
              <div className="od-stack" style={{ "--od-gap": "3px" } as React.CSSProperties}>
                <div className="od-cluster">
                  <span className="badge-pill badge-amber"><UiIcon name="lock" size={10} /> Approval required</span>
                  <strong style={{ fontSize: "13.5px" }}>Paused at approval step; not published yet</strong>
                </div>
                <span style={{ fontSize: "12px", color: "var(--ink-ui)" }}>
                  Approving only allows later steps to run; it does not call publish. Publishing still requires confirmation.
                </span>
              </div>
              <div className="od-cluster">
                <button type="button" className="pill-btn pill-light pill-sm" data-testid="wfKeepDraftsBtn" onClick={handleKeepDrafts}>
                  Keep as drafts
                </button>
                <button type="button" className="pill-btn pill-dark pill-sm" data-testid="wfApproveBtn" onClick={() => { void handleApproveStep(approvalWaitingStep.stepId); }}>
                  <UiIcon name="play" size={12} /> Approve &amp; continue
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {showPendingPublishCard ? (
          <div className="dry-run-card" data-testid="wfPendingPublishCard" style={{ borderColor: "var(--sky-accent)", background: "var(--sky-soft)" }}>
            <div className="od-stack" style={{ "--od-gap": "8px" } as React.CSSProperties}>
              <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
                <div className="od-cluster">
                  <span className="badge-pill badge-amber"><UiIcon name="lock" size={10} /> Awaiting publish confirmation</span>
                  <strong style={{ fontSize: "13.5px" }}>Confirm before publishing to {publishTargetLabel}</strong>
                </div>
                <span className="badge-pill badge-neutral">
                  {publishTargetPlatforms.includes("x") && !publishTargetPlatforms.includes("bluesky")
                    ? xStatusLabel
                    : blueskyStatusLabel}
                </span>
              </div>
              <div style={{ fontSize: "12px", color: "var(--ink-ui)" }}>
                Draft ID: <code>{activePendingDraftId ?? "none"}</code>
                {pendingDraftPreview?.loading ? " · Loading draft..." : ""}
                {pendingDraftPreview?.deleted ? <span className="wf-error-text"> · Draft deleted</span> : ""}
              </div>
              {pendingDraftPreview && !pendingDraftPreview.loading && !pendingDraftPreview.deleted && pendingDraftPreview.text ? (
                <div className="card-subtle" style={{ fontSize: "12px", whiteSpace: "pre-wrap", maxHeight: "120px", overflowY: "auto" }} data-testid="wfPendingDraftSummary">
                  {pendingDraftPreview.text.slice(0, 280)}
                </div>
              ) : null}
              <div style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>
                Nothing is published until you confirm; this step never publishes automatically.
                {unsupportedPlatforms.length > 0
                  ? ` Saved platforms without real publish support yet: ${unsupportedPlatforms.map((p) => PLATFORM_NAME[p] ?? p).join(", ")}.`
                  : ""}
              </div>

              {publishNotice ? (
                <div className="wf-alert-card" data-testid={`wfPublishNotice-${publishNotice.kind}`}>
                  <div>{publishNotice.message}</div>
                  {publishNotice.record ? (
                    <div style={{ fontSize: "11px", color: "var(--ink-muted)" }}>
                      record_id: <code>{publishNotice.record.record_id}</code>
                      {publishNotice.record.rkey ? <> · rkey: <code>{publishNotice.record.rkey}</code></> : null}
                      {publishNotice.record.did ? <> · did: <code>{publishNotice.record.did}</code></> : null}
                      {publishNotice.record.created_at ? <> · created_at: <code>{publishNotice.record.created_at}</code></> : null}
                    </div>
                  ) : null}
                  {publishNotice.kind === "older_unknown" && publishNotice.reconcileKey ? (
                    <div className="od-cluster">
                      <button
                        type="button"
                        className="pill-btn pill-outline pill-sm"
                        disabled={publishChecking || pendingDraftPreview?.deleted}
                        data-testid="wfReconcileOlderUnknownBtn"
                        onClick={() => { void openPublishConfirm(publishStepRec?.stepId, publishNotice.reconcileKey); }}
                      >
                        Reconcile with original key
                      </button>
                    </div>
                  ) : null}
                </div>
              ) : null}

              <div className="od-cluster">
                <button
                  type="button"
                  className="pill-btn pill-light pill-sm"
                  data-testid="wfCancelPendingPublishBtn"
                  onClick={() => {
                    if (!dispatch || !publishStepRec) return;
                    const next = cancelPendingPublishInRun(wf.lastRunRecord!, publishStepRec.stepId);
                    dispatch({ type: "workflow/setRunRecord", workflowId: wf.id, record: next });
                    setPublishNotice(null);
                    setPublishModal(null);
                  }}
                >
                  Keep as draft
                </button>
                <button
                  type="button"
                  className="pill-btn pill-dark pill-sm"
                  disabled={publishChecking || pendingDraftPreview?.deleted}
                  data-testid="wfOpenPublishConfirmBtn"
                  onClick={() => { void openPublishConfirm(publishStepRec?.stepId); }}
                >
                  <UiIcon name="bolt" size={12} />{" "}
                  {publishChecking
                    ? "Checking publish history..."
                    : publishNotice?.kind === "error" || publishNotice?.kind === "sending"
                      ? "Re-check status"
                      : "Review & publish"}
                </button>
              </div>
            </div>
          </div>
        ) : null}

        <div className="wf-stepper" data-testid="wf-stepper">
          {STAGE_GROUPS.map((sg, sIdx) => (
            <button
              type="button"
              key={sg.id}
              className={`wf-stage-pill ${activeIdx >= 0 && sIdx < activeIdx ? "done" : sIdx === activeIdx ? "active" : ""}`}
              style={{ textAlign: "left" }}
            >
              <strong style={{ fontSize: "12px" }}>{sg.label}</strong>
              <span style={{ fontSize: "11px", color: "var(--ink-muted)" }}>
                {sg.id === "publish" ? (gateStep ? "You approve first" : "Confirmation required") : sg.sub}
              </span>
            </button>
          ))}
        </div>

        <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "6px", padding: "8px 10px", background: "var(--ground-subtle)", borderRadius: "10px" }}>
          <span style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>
            <UiIcon name="lock" size={11} />{" "}
            {gateStep ? (
              <>This loop stops at <strong>04a User approval</strong> before Distribute — publishing always requires confirmation.</>
            ) : (
              <><strong>04a User approval is switched off.</strong> Distribute still creates a pending confirmation and never auto-publishes.</>
            )}
          </span>
          <div className="od-cluster" style={{ "--od-gap": "6px" } as React.CSSProperties}>
            {!gateStep ? (
              <button
                type="button"
                className="pill-btn pill-dark pill-sm"
                id="wfRestoreGateInlineBtn"
                data-testid="wfRestoreGateInlineBtn"
                onClick={() => act({ type: "workflow/restoreGate", workflowId: wf.id })}
              >
                <UiIcon name="plus" size={11} /> Re-enable 04a
              </button>
            ) : null}
            {runRecord?.approvedAt ? (
              <span className="badge-pill badge-active">Approved {formatRunTime(runRecord.approvedAt)}</span>
            ) : (
              <span className="badge-pill badge-neutral">Not yet approved</span>
            )}
          </div>
        </div>

        <div className="seg-tabs">
          {["all", "collect", "analyze", "craft", "publish", "evolve"].map((tab) => (
            <button
              type="button"
              key={tab}
              className={`seg-tab ${cl.activeStageTab === tab ? "active" : ""}`}
              data-testid={`wfStage-${tab}`}
              onClick={() => act({ type: "closedLoop/setStage", tab })}
            >
              {tab === "all" ? "All Stages" : tab === "craft" ? "Draft (optional)" : tab === "publish" ? "Distribute" : tab[0].toUpperCase() + tab.slice(1)}
            </button>
          ))}
        </div>

        <div className="od-stack" style={{ "--od-gap": "8px" } as React.CSSProperties} data-testid="wf-steps">
          {filteredSteps.map((st) => {
            const effectiveKind = normalizeWorkflowStepKind(st.kind, st.title);
            const kb = STAGE_KIND_BADGE[effectiveKind];
            const sr = stepRecordById.get(st.id);
            const isCur =
              sr?.status === "running" ||
              (sr?.status === "waiting" && (effectiveKind === "approval" || effectiveKind === "publish"));
            const savedEngineRow =
              effectiveKind === "craft" && Boolean(st.provider)
                ? resolveEngineReference(st.provider, engines, store?.homeEngineId)
                : null;
            const savedEngineKnown = Boolean(savedEngineRow);
            const statusMeta = sr ? STEP_STATUS_META[sr.status] : null;
            const canRetry =
              Boolean(sr) &&
              st.enabled &&
              (sr!.status === "failed" || (sr!.status === "cancelled" && !isStepPausedError(sr!.error)));

            return (
              <div
                key={st.id}
                className="card-subtle od-stack"
                style={{ gap: "6px", borderColor: isCur ? "var(--sky-accent)" : "var(--rule-light)" }}
              >
                <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "10px" }}>
                  <div className="od-stack" style={{ "--od-gap": "4px", flex: "1 1 280px" } as React.CSSProperties}>
                    <div className="od-cluster">
                      <span className={`badge-pill ${kb.cls}`}>{kb.label}</span>
                      <input
                        type="text"
                        className="input"
                        data-testid={`wfStepTitle-${st.id}`}
                        value={st.title}
                        aria-label="Step title"
                        onChange={(e) => act({ type: "workflow/updateStep", workflowId: wf.id, stepId: st.id, patch: { title: e.target.value } })}
                        style={{ width: "auto", minWidth: "200px", flex: "1", padding: "4px 8px", fontWeight: 700, fontSize: "13px", ...(st.enabled ? {} : { textDecoration: "line-through", opacity: 0.7 }) }}
                      />
                      {effectiveKind === "craft" ? <span className="badge-pill badge-neutral">Optional</span> : null}
                      {statusMeta ? (
                        <span className={`badge-pill ${statusMeta.cls}`} data-testid={`wfStepStatus-${st.id}`}>
                          {statusMeta.label}
                        </span>
                      ) : null}
                    </div>
                    <input
                      type="text"
                      className="input"
                      data-testid={`wfStepDetail-${st.id}`}
                      value={st.detail ?? ""}
                      aria-label="Step detail"
                      onChange={(e) => act({ type: "workflow/updateStep", workflowId: wf.id, stepId: st.id, patch: { detail: e.target.value } })}
                      style={{ padding: "4px 8px", fontSize: "12px", color: "var(--ink-muted)", background: "transparent", borderColor: "transparent" }}
                    />
                  </div>
                  <div className="od-cluster" style={{ flexWrap: "wrap" } as React.CSSProperties}>
                    {effectiveKind === "craft" ? (
                      <label style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontSize: "11px", color: "var(--ink-muted)" }}>
                        Form
                        <DarkSelect
                          className="select"
                          data-testid={`wfStepForm-${st.id}`}
                          aria-label={`Target form for ${st.title}`}
                          style={{ width: "auto", padding: "3px 8px", fontSize: "11px" }}
                          value={effectiveStepForm(st)}
                          onChange={(e) => {
                            const nextForm = e.target.value as DraftForm;
                            const nextProvider = isMediaForm(nextForm)
                              ? (Object.values(mediaConfigs).find((c) => c.form === nextForm && c.configured)?.provider_id ?? "")
                              : (engines[0]?.engine_id ?? "");
                            act({
                              type: "workflow/updateStep",
                              workflowId: wf.id,
                              stepId: st.id,
                              patch: { form: nextForm, provider: nextProvider },
                            });
                          }}
                        >
                          {ALL_DRAFT_FORMS.map((f) => (
                            <option key={f} value={f}>{formLabel(f)}</option>
                          ))}
                        </DarkSelect>
                      </label>
                    ) : null}
                    <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", fontSize: "11px", color: "var(--ink-muted)" }}>
                      Runs on
                      {isLocalStepKind(effectiveKind) ? (
                        <span className="badge-pill badge-neutral" data-testid={`wfStepProvider-${st.id}`}>Local step</span>
                      ) : effectiveKind === "approval" ? (
                        <span className="badge-pill badge-neutral" data-testid={`wfStepProvider-${st.id}`}>You (approval)</span>
                      ) : effectiveKind === "publish" ? (
                        <span className="badge-pill badge-neutral" data-testid={`wfStepProvider-${st.id}`}>{blueskyStatusLabel}</span>
                      ) : isMediaForm(effectiveStepForm(st)) ? (
                        <DarkSelect
                          className="select"
                          data-testid={`wfStepProvider-${st.id}`}
                          aria-label={`Runs with, for ${st.title}`}
                          style={{ width: "auto", maxWidth: "220px", padding: "3px 8px", fontSize: "11px" }}
                          value={st.provider ?? ""}
                          onChange={(e) => act({ type: "workflow/updateStep", workflowId: wf.id, stepId: st.id, patch: { provider: e.target.value } })}
                        >
                          <option value="">Select {formLabel(effectiveStepForm(st))} provider</option>
                          {Object.values(mediaConfigs)
                            .filter((c) => c.form === effectiveStepForm(st))
                            .map((c) => (
                              <option key={c.provider_id} value={c.provider_id}>
                                {c.name || c.provider_id} ({c.model || "no model"})
                              </option>
                            ))}
                        </DarkSelect>
                      ) : (
                        <DarkSelect
                          className="select"
                          data-testid={`wfStepProvider-${st.id}`}
                          aria-label={`Runs with, for ${st.title}`}
                          style={{ width: "auto", maxWidth: "220px", padding: "3px 8px", fontSize: "11px" }}
                          value={savedEngineRow?.engine_id ?? st.provider ?? ""}
                          onChange={(e) => act({ type: "workflow/updateStep", workflowId: wf.id, stepId: st.id, patch: { provider: e.target.value } })}
                        >
                          <option value="">{enginesLoading ? "Loading engines..." : enginesError ? "Unable to load engines" : "Select engine"}</option>
                          {engines.map((eng) => (
                            <option
                              key={eng.engine_id}
                              value={eng.engine_id}
                              disabled={eng.kind === "cli" && !isEngineRunnable(eng)}
                            >
                              {engineOptionLabel(eng)}
                            </option>
                          ))}
                          {!enginesLoading && !enginesError && st.provider && !savedEngineKnown ? (
                            <option value={st.provider}>{st.provider} (unavailable)</option>
                          ) : null}
                        </DarkSelect>
                      )}
                    </label>
                    <button type="button" className="pill-btn pill-light pill-sm" data-testid={`wfStepUp-${st.id}`} onClick={() => act({ type: "workflow/moveStep", workflowId: wf.id, stepId: st.id, direction: "up" })}>↑</button>
                    <button type="button" className="pill-btn pill-light pill-sm" data-testid={`wfStepDown-${st.id}`} onClick={() => act({ type: "workflow/moveStep", workflowId: wf.id, stepId: st.id, direction: "down" })}>↓</button>
                    <button type="button" className="pill-btn pill-outline pill-sm" data-testid={`wfStepToggle-${st.id}`} onClick={() => act({ type: "workflow/updateStep", workflowId: wf.id, stepId: st.id, patch: { enabled: !st.enabled } })}>{st.enabled ? "Enabled" : "Paused"}</button>
                    <button type="button" className="pill-btn pill-danger pill-sm" aria-label="Remove step" data-testid={`wfStepRemove-${st.id}`} onClick={() => act({ type: "workflow/removeStep", workflowId: wf.id, stepId: st.id })}><UiIcon name="trash" size={12} /></button>
                  </div>
                </div>

                {sr && (sr.error || sr.warning || sr.output || sr.draftId || (sr.artifacts && sr.artifacts.length > 0) || sr.publishedUrl || canRetry || sr.failureKind === "secret_locked") ? (
                  <div className="wf-step-status-row" data-testid={`wfStepResult-${st.id}`}>
                    {sr.error ? <span className="wf-error-text" data-testid={`wfStepError-${st.id}`}>{sr.error}</span> : null}
                    {sr.warning ? <span className="wf-warn-text" data-testid={`wfStepWarning-${st.id}`}>{sr.warning}</span> : null}
                    {sr.output && !sr.error ? <span>{sr.output}</span> : null}
                    {(sr.artifacts ?? []).map((art: DraftArtifactWire) => {
                      const url = resolveArtifactUrl(art);
                      return (
                        <div key={art.artifact_id} className="od-stack" data-testid={`wfStepArtifact-${st.id}-${art.artifact_id}`} style={{ "--od-gap": "4px" } as React.CSSProperties}>
                          <div className="od-cluster" style={{ "--od-gap": "6px", fontSize: "11px", color: "var(--ink-muted)" } as React.CSSProperties}>
                            <span className="badge-pill badge-sky">{art.form === "music" ? "Music" : art.form === "audio" ? "Voice" : formLabel(art.form)}</span>
                            <span>{art.mime}</span>
                            <span>{formatBytes(art.bytes)}</span>
                            <span>{art.provider}</span>
                          </div>
                          {url ? (
                            art.form === "image" ? (
                              <img src={url} alt={st.title} style={{ maxWidth: "200px", borderRadius: "6px" }} />
                            ) : art.form === "video" ? (
                              <video src={url} controls style={{ maxWidth: "260px", borderRadius: "6px" }} />
                            ) : (
                              <audio src={url} controls />
                            )
                          ) : (
                            <span className="badge-pill badge-neutral">Artifact file missing</span>
                          )}
                        </div>
                      );
                    })}
                    {sr.draftId && effectiveKind === "craft" && !isMediaForm(sr.form ?? effectiveStepForm(st)) ? (
                      <>
                        <button type="button" className="pill-btn pill-light pill-sm" data-testid={`wfOpenDraftStudio-${st.id}`} onClick={() => { void openDraftIn(sr.draftId!, "studio"); }}>
                          Open in Studio
                        </button>
                        <button type="button" className="pill-btn pill-light pill-sm" data-testid={`wfOpenDraftProject-${st.id}`} onClick={() => { void openDraftIn(sr.draftId!, "project"); }}>
                          Open in Project
                        </button>
                      </>
                    ) : null}
                    {sr.failureKind === "secret_locked" && (() => {
                      const isMediaStep = isMediaForm(sr.form ?? effectiveStepForm(st));
                      if (isMediaStep && st.provider) {
                        return (
                          <button type="button" className="pill-btn pill-outline pill-sm" data-testid={`wfUnlockKey-${st.id}`} onClick={() => setUnlockTarget({ id: st.provider!, kind: "media" })}>
                            Unlock key
                          </button>
                        );
                      }
                      if (!isMediaStep && savedEngineRow) {
                        return (
                          <button type="button" className="pill-btn pill-outline pill-sm" data-testid={`wfUnlockKey-${st.id}`} onClick={() => setUnlockTarget({ id: savedEngineRow.engine_id, kind: "engine" })}>
                            Unlock key
                          </button>
                        );
                      }
                      return null;
                    })()}
                    {canRetry ? (
                      <button type="button" className="pill-btn pill-outline pill-sm" data-testid={`wfStepRetry-${st.id}`} disabled={isThisWorkflowRunning} onClick={() => { void handleRetryStep(st); }}>
                        Retry
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>

        <div className="card-subtle od-row" style={{ flexWrap: "wrap", gap: "8px" } as React.CSSProperties}>
          <DarkSelect className="select" id="wfAddStepKind" data-testid="wfAddStepKind" value={newStepKind} onChange={(e) => setNewStepKind(e.target.value)} style={{ width: "auto", padding: "6px 10px", fontSize: "12.5px" }}>
            <option value="collect">01 Collect</option>
            <option value="analyze">02 Analyze</option>
            <option value="craft">03 Draft (optional)</option>
            <option value="check">03b Check</option>
            <option value="approval">04a User approval</option>
            <option value="publish">04 Distribute</option>
            <option value="evolve">05 Evolve</option>
          </DarkSelect>
          <input className="input" id="wfAddStepTitle" data-testid="wfAddStepTitle" type="text" placeholder="New step title..." style={{ flex: "1", minWidth: "170px", padding: "6px 10px" }} value={newStepTitle} onChange={(e) => setNewStepTitle(e.target.value)} />
          <button
            type="button"
            className="pill-btn pill-dark pill-sm"
            id="wfAddStepBtn"
            data-testid="wfAddStepBtn"
            onClick={() => {
              const title = newStepTitle.trim();
              if (!title) return;
              let id = `step-${Date.now()}`;
              if (wf.steps.some((s) => s.id === id)) id = `step-${Date.now()}-${wf.steps.length}`;
              act({
                type: "workflow/addStep",
                workflowId: wf.id,
                step: { id, kind: newStepKind as WorkflowStep["kind"], title, detail: "", provider: newStepKind === "approval" ? "you" : "", tool: "", enabled: true },
              });
              setNewStepTitle("");
            }}
          >
            + Add Step
          </button>
        </div>
      </div>

      {publishModal ? (
        <PublishConfirmModal
          key={publishModal.idempotencyKey ?? `fresh-${publishModal.stepId}`}
          id="workflowPublishConfirm"
          title={`Confirm & Publish · ${publishModal.postTitle}`}
          platforms={publishModal.platforms}
          draftId={publishModal.draftId}
          postTitle={publishModal.postTitle}
          previewText={publishModal.previewText}
          idempotencyKey={publishModal.idempotencyKey}
          mediaArtifacts={wf.lastRunRecord?.pendingPublish?.artifacts ?? []}
          pureMedia={Boolean(wf.lastRunRecord?.pendingPublish?.pureMedia)}
          onClose={() => setPublishModal(null)}
          onPublished={(res) => {
            const latest = runRecordRef.current;
            if (!dispatch || !latest) return;
            const next = applyPublishSuccessToRun(latest, publishModal.stepId, {
              record_id: res.record_id,
              url: res.url,
              uri: res.uri ?? "",
              draft_id: publishModal.draftId,
            });
            runRecordRef.current = next;
            dispatch({ type: "workflow/setRunRecord", workflowId: wf.id, record: next });
            setPublishNotice(null);
          }}
          onPlatformPublished={(_platform, res) => {
            const latest = runRecordRef.current;
            if (!dispatch || !latest) return;
            const next = applyPublishSuccessToRun(latest, publishModal.stepId, {
              record_id: res.record_id,
              url: res.url,
              uri: res.uri ?? "",
              draft_id: publishModal.draftId,
            });
            runRecordRef.current = next;
            dispatch({ type: "workflow/setRunRecord", workflowId: wf.id, record: next });
            setPublishNotice(null);
          }}
          onError={(errInfo: PublishErrorInfo) => {
            const latest = runRecordRef.current;
            if (!dispatch || !latest) return;
            const next = applyPublishErrorToRun(latest, publishModal.stepId, errInfo);
            runRecordRef.current = next;
            dispatch({ type: "workflow/setRunRecord", workflowId: wf.id, record: next });
            if (errInfo.isConflict) {
              const savedStep = next.steps.find((s) => s.stepId === publishModal.stepId);
              const savedKey = savedStep?.idempotencyKey ?? errInfo.idempotencyKey;
              const savedRecId = savedStep?.recordId ?? next.pendingPublish?.recordId;
              const acctLabel = errInfo.platform === "x" ? "X" : "Bluesky";
              setPublishNotice((prev) => ({
                kind: "conflict",
                message: `Idempotency key conflict detected (draft text or ${acctLabel} account changed); previous unknown-outcome record${savedRecId ? ` (${savedRecId})` : ""} is not yet reconciled. Sending with a new key was blocked to prevent duplicates; verify on ${acctLabel} or switch back to the original account/draft and retry reconciliation.`,
                record: prev?.record,
                reconcileKey: savedKey,
              }));
            }
          }}
          onPlatformError={(_platform, errInfo: PublishErrorInfo) => {
            const latest = runRecordRef.current;
            if (!dispatch || !latest) return;
            const next = applyPublishErrorToRun(latest, publishModal.stepId, errInfo);
            runRecordRef.current = next;
            dispatch({ type: "workflow/setRunRecord", workflowId: wf.id, record: next });
            if (errInfo.isConflict) {
              const savedStep = next.steps.find((s) => s.stepId === publishModal.stepId);
              const savedKey = savedStep?.idempotencyKey ?? errInfo.idempotencyKey;
              const savedRecId = savedStep?.recordId ?? next.pendingPublish?.recordId;
              const acctLabel = errInfo.platform === "x" ? "X" : "Bluesky";
              setPublishNotice((prev) => ({
                kind: "conflict",
                message: `Idempotency key conflict detected (draft text or ${acctLabel} account changed); previous unknown-outcome record${savedRecId ? ` (${savedRecId})` : ""} is not yet reconciled. Sending with a new key was blocked to prevent duplicates; verify on ${acctLabel} or switch back to the original account/draft and retry reconciliation.`,
                record: prev?.record,
                reconcileKey: savedKey,
              }));
            }
          }}
        />
      ) : null}

      <SecretUnlockModal
        engineId={unlockTarget?.id ?? null}
        targetKind={unlockTarget?.kind ?? "engine"}
        onCancel={() => setUnlockTarget(null)}
        onUnlocked={() => {
          setUnlockTarget(null);
          act({ type: "ui/toast", text: "Key unlocked. Click Retry on the step." });
        }}
      />
    </div>
  );

  return (
    <PageFrame id="workflows" title="Workflows" subtitle="01 Collect → 02 Analyze → 03 Draft (optional) → 04 Distribute (approval) → 05 Evolve">
      <PageStates
        {...stateFlags(state, ERROR)}
        emptyTitle="No workflows yet: create one, or promote selected canvas nodes into a workflow."
        emptyBody="No topic signals yet; add one manually. This stage has no steps; switch stages or add a step."
        emptyActions={<><ActionButton id="workflow-empty-new">New workflow</ActionButton></>}
        skeleton={<SkeletonWorkflows />}
      >
        {populated}
      </PageStates>
    </PageFrame>
  );
}
