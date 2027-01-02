/**
 * workflowRunner.ts — Sequential user-initiated workflow execution & publish reconciliation.
 *
 * Strictly enforces:
 * - No background timer scheduling, no unattended auto-publish, no media generation.
 * - Single active run across the entire app (persists across view navigation).
 * - Publish steps only produce a pending confirmation; publish.post runs exclusively
 *   from PublishConfirmModal after explicit user confirmation.
 * - Unknown publish outcomes reuse the original idempotency_key across reopen/restart
 *   via fail-closed publish.history (limit: 200) checks with exact matching and UTC
 *   whole-second window semantics.
 * - Conflict while an earlier attempt remains Unknown is strict fail-closed.
 */

import type { ClosedLoopSignal, WorkflowStep } from "../bridge-contract.draft";
import {
  draftRead,
  publishHistory,
  type EngineListRow,
  type PublishHistoryRecordWire,
  type PublishPostResult,
} from "../bridge";
import { resolveEngineReference } from "./engines";
import { normalizeWorkflowStepKind } from "./workflowMeta";
import { createDraftSession, tightestPlatformTarget, type DraftSessionController, type DraftTransport } from "./draftSession";
import {
  effectiveStepForm,
  isMediaForm,
  topoSortSteps,
  unconfiguredMediaMessage,
  type DraftArtifactWire,
  type DraftForm,
  type MediaProviderConfigEntry,
  type UpstreamRefWire,
} from "./draftMedia";
import type { PublishErrorInfo } from "../components/ui/PublishConfirmModal";
import type { WorkbenchAction } from "../components/state/actions";
import type {
  CanvasBoardWithFrame,
  WorkflowPendingPublish,
  WorkflowRunRecord,
  WorkflowRunStatus,
  WorkflowStepRunRecord,
  WorkflowStepWithMedia,
  WorkflowWithRun,
} from "../components/state/types";

export const MAX_WORKFLOW_TEXT_LEN = 240;
export const BLUESKY_GRAPHEME_LIMIT = 300;
export const BLUESKY_BYTE_LIMIT = 3000;

/** Only these four post-attempt kinds mean core persisted record.status = Failed. */
export const POST_ATTEMPT_FINAL_FAILURE_KINDS: ReadonlySet<string> = new Set([
  "network",
  "auth_expired",
  "rate_limited",
  "content_rejected",
]);

export interface ActiveRunHandle {
  workflowId: string;
  runId: string;
  cancelled: boolean;
  session: DraftSessionController | null;
}

let activeRun: ActiveRunHandle | null = null;
const activeRunListeners = new Set<(workflowId: string | null) => void>();

function emitActiveRun(): void {
  const id = activeRun?.workflowId ?? null;
  activeRunListeners.forEach((fn) => fn(id));
}

export function getActiveWorkflowRunId(): string | null {
  return activeRun?.workflowId ?? null;
}

export function subscribeActiveWorkflowRun(listener: (workflowId: string | null) => void): () => void {
  activeRunListeners.add(listener);
  return () => {
    activeRunListeners.delete(listener);
  };
}

export function canDeleteWorkflow(workflowId: string): boolean {
  return activeRun?.workflowId !== workflowId;
}

export function resetWorkflowRunnerForTests(): void {
  if (activeRun?.session) activeRun.session.dispose();
  activeRun = null;
  emitActiveRun();
}

export async function cancelActiveWorkflowRun(): Promise<void> {
  const current = activeRun;
  if (!current) return;
  current.cancelled = true;
  if (current.session) {
    try {
      await current.session.cancel();
    } catch {
      // Cancellation is idempotent on core.
    }
  }
}

/** Redact secrets/tokens/URLs and clamp length before persisting in workbench data. */
export function sanitizeWorkflowText(value: unknown, maxLen = MAX_WORKFLOW_TEXT_LEN): string {
  const raw = typeof value === "string" ? value : value instanceof Error ? value.message : "";
  if (!raw.trim()) return "";
  const cleaned = raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "[redacted]")
    .replace(/\b(?:sk-|AIza|xoxb-|ghp_)[A-Za-z0-9_-]{8,}\b/g, "[redacted]")
    .replace(/\bnsec1[0-9a-z]{16,}\b/gi, "[redacted]")
    .replace(/bunker:\/\/[^\s"'<>]+/gi, "[redacted]")
    .replace(/bot\d{8,10}:[A-Za-z0-9_-]{35}/g, "[redacted]")
    .replace(/\b\d{8,10}:[A-Za-z0-9_-]{35}\b/g, "[redacted]")
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[url]")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

export function isEngineRunnable(engine: EngineListRow | null | undefined): boolean {
  if (!engine) return false;
  if (engine.kind === "cli") return engine.installed === true;
  if (engine.kind === "api") return engine.keyless === true || engine.key_configured === true;
  return false;
}

export function findFirstRunnableEngine(engines: EngineListRow[]): EngineListRow | null {
  return engines.find((e) => isEngineRunnable(e)) ?? null;
}

/** Floor ISO timestamp to UTC whole seconds (matches core adapter_config::rfc3339_now()). */
export function floorToSecondsMs(iso?: string | null): number | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return null;
  return Math.floor(parsed / 1000) * 1000;
}

/** Count Unicode graphemes safely across environments. */
export function countGraphemes(text: string): number {
  const segCtor = (Intl as unknown as { Segmenter?: new (loc: string, opts: { granularity: string }) => { segment: (s: string) => Iterable<unknown> } }).Segmenter;
  if (typeof segCtor === "function") {
    const seg = new segCtor("en", { granularity: "grapheme" });
    let count = 0;
    for (const _ of seg.segment(text)) count += 1;
    return count;
  }
  return Array.from(text).length;
}

export function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

export const STEP_PAUSED_SENTINEL = "Step paused";
export const LEGACY_STEP_PAUSED_SENTINEL = "步骤已暂停";

export function isStepPausedError(error?: string): boolean {
  return error === STEP_PAUSED_SENTINEL || error === LEGACY_STEP_PAUSED_SENTINEL;
}

export function checkDraftLocally(text: string): { ok: boolean; error?: string; warning?: string } {
  if (!text || !text.trim()) {
    return { ok: false, error: "Draft is empty" };
  }
  const graphemes = countGraphemes(text);
  const bytes = utf8Bytes(text);
  if (graphemes > BLUESKY_GRAPHEME_LIMIT || bytes > BLUESKY_BYTE_LIMIT) {
    return {
      ok: true,
      warning: `Post exceeds Bluesky limits (${graphemes}/${BLUESKY_GRAPHEME_LIMIT} graphemes, ${bytes}/${BLUESKY_BYTE_LIMIT} bytes); publish preflight will decide whether to block`,
    };
  }
  return { ok: true };
}

/** Compute overall run status strictly following spec §8 priority rules. */
export function computeRunStatus(
  steps: WorkflowStepRunRecord[],
  userCancelled = false,
): WorkflowRunStatus {
  if (steps.some((s) => s.status === "running")) return "running";
  const hasFailed = steps.some((s) => s.status === "failed");
  if (!hasFailed && steps.some((s) => s.status === "waiting" && (s.kind === "approval" || s.kind === "publish"))) {
    return "waiting_confirmation";
  }
  if (hasFailed) return "failed";
  if (userCancelled) return "cancelled";
  const allResolved = steps.every((s) => s.status === "succeeded" || (s.status === "cancelled" && isStepPausedError(s.error)));
  if (allResolved && steps.some((s) => s.status === "succeeded")) return "succeeded";
  if (steps.some((s) => s.status === "cancelled" && !isStepPausedError(s.error))) return "cancelled";
  return "waiting_confirmation";
}

export function pickTopicForCollect(
  workflowName: string,
  stepDetail: string | undefined,
  signals: ClosedLoopSignal[],
  selectedSignalId: string | undefined,
): string {
  const picked = signals.find((s) => s.id === selectedSignalId);
  const fromSignal = picked ? [picked.title, picked.angle].filter((x) => x && x.trim()).join(" — ").trim() : "";
  if (fromSignal) return fromSignal;
  const fromDetail = (stepDetail ?? "").trim();
  if (fromDetail) return fromDetail;
  return (workflowName ?? "").trim();
}

/** Only returns the latest succeeded text/default-form craft draft id. */
export function pickLatestCraftDraftId(steps: WorkflowStepRunRecord[]): string | undefined {
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const s = steps[i];
    if (s.kind === "craft" && s.status === "succeeded" && s.draftId && !isMediaForm(s.form)) {
      return s.draftId;
    }
  }
  return undefined;
}

/** Returns all succeeded media artifacts in execution order. */
export function pickAllSucceededMediaArtifacts(steps: WorkflowStepRunRecord[]): DraftArtifactWire[] {
  const out: DraftArtifactWire[] = [];
  for (const s of steps) {
    if (s.kind === "craft" && s.status === "succeeded" && isMediaForm(s.form) && s.artifacts?.length) {
      out.push(...s.artifacts);
    }
  }
  return out;
}

export type PublishHistoryCheckResult =
  | { action: "error"; message: string; kind?: string }
  | { action: "sending"; record: PublishHistoryRecordWire; message: string }
  | { action: "published"; record: PublishHistoryRecordWire }
  | {
      action: "reconcile_unknown";
      idempotencyKey: string;
      record?: PublishHistoryRecordWire;
      olderOnly?: boolean;
      unknownCount: number;
      missingFromHistory?: boolean;
      message?: string;
    }
  | { action: "open_fresh"; clearedStaleUnknown?: boolean };

function sortRecordsNewestFirst(records: PublishHistoryRecordWire[]): PublishHistoryRecordWire[] {
  return [...records].sort((a, b) => {
    if (a.created_at !== b.created_at) return b.created_at.localeCompare(a.created_at);
    return b.record_id.localeCompare(a.record_id);
  });
}

function isInOrAfterWindow(recordCreatedAt: string, windowFloorMs: number | null): boolean {
  if (windowFloorMs === null) return true;
  const recMs = floorToSecondsMs(recordCreatedAt);
  if (recMs === null) return false;
  return recMs >= windowFloorMs;
}

/**
 * Fail-closed publish.history check before mounting PublishConfirmModal (§7.6.5).
 */
export async function reconcilePublishHistory(params: {
  draftId: string;
  platforms?: string[];
  localKey?: string;
  localRecordId?: string;
  localFailureKind?: string;
  windowStartIso?: string;
  expectedUnknownKey?: string;
  historyFn?: (args: { draft_id: string; platform?: string; limit: number }) => Promise<{ records: PublishHistoryRecordWire[] }>;
}): Promise<PublishHistoryCheckResult> {
  const fetchHistory = params.historyFn ?? publishHistory;
  const targetPlats =
    params.platforms && params.platforms.length > 0
      ? Array.from(new Set(params.platforms.filter((p) => p === "bluesky" || p === "x")))
      : ["bluesky"];
  const queryPlatform = targetPlats.length === 1 ? targetPlats[0] : undefined;
  let records: PublishHistoryRecordWire[];
  try {
    const res = await fetchHistory({
      draft_id: params.draftId,
      ...(queryPlatform ? { platform: queryPlatform } : {}),
      limit: 200,
    });
    if (!res || !Array.isArray(res.records)) {
      return { action: "error", message: "Unexpected publish history format; blocked publish confirmation to avoid duplicate posts" };
    }
    const allowed = new Set(targetPlats);
    records = sortRecordsNewestFirst(res.records.filter((r) => allowed.has(r.platform)));
  } catch (err) {
    const data = (err as { data?: { kind?: unknown } } | null)?.data;
    const kind = typeof data?.kind === "string" ? data.kind : undefined;
    const msg =
      kind === "history_corrupt"
        ? "Publish history is corrupted; blocked publish confirmation to avoid duplicate posts"
        : `Unable to read publish history; blocked publish confirmation: ${sanitizeWorkflowText(err) || "core query failed"}`;
    return { action: "error", message: msg, kind };
  }

  const windowFloorMs = floorToSecondsMs(params.windowStartIso);
  let clearedStaleUnknown = false;

  // If the user explicitly asked to reconcile a previously surfaced unknown key,
  // check for any concurrent sending record or whether that exact key is now published.
  if (params.expectedUnknownKey) {
    const anySending = records.find((r) => r.status === "sending");
    if (anySending) {
      return {
        action: "sending",
        record: anySending,
        message: "Publishing is in progress; please wait and re-check status",
      };
    }
    const expectedRec = records.find((r) => r.idempotency_key === params.expectedUnknownKey);
    if (expectedRec?.status === "published") {
      return { action: "published", record: expectedRec };
    }
  }

  // Step 1: Exact match against saved idempotencyKey (preferred) or recordId.
  const exact =
    (params.localKey ? records.find((r) => r.idempotency_key === params.localKey) : undefined) ??
    (params.localRecordId ? records.find((r) => r.record_id === params.localRecordId) : undefined);

  if (exact) {
    if (exact.status === "published") {
      return { action: "published", record: exact };
    }
    if (exact.status === "sending") {
      return {
        action: "sending",
        record: exact,
        message: "Publishing is in progress; please wait and re-check status",
      };
    }
    if (exact.status === "unknown") {
      const anySending = records.find((r) => r.status === "sending");
      if (anySending) {
        return {
          action: "sending",
          record: anySending,
          message: "Publishing is in progress; please wait and re-check status",
        };
      }
      const unknownCount = records.filter((r) => r.status === "unknown").length;
      return {
        action: "reconcile_unknown",
        idempotencyKey: exact.idempotency_key,
        record: exact,
        unknownCount: Math.max(1, unknownCount),
        message: unknownCount > 1
          ? `Found ${unknownCount} unresolved publish record(s); reconciling with original idempotency key`
          : "Previous publish outcome was uncertain; reconciling with Bluesky using the original idempotency key to prevent duplicates",
      };
    }
    if (exact.status === "failed" && params.localFailureKind === "unknown_outcome") {
      // Core confirmed the exact attempt failed; clear stale local unknown flag and continue scanning.
      clearedStaleUnknown = true;
    }
  } else if (params.localFailureKind === "unknown_outcome" && params.localKey) {
    const anySending = records.find((r) => r.status === "sending");
    if (anySending) {
      return {
        action: "sending",
        record: anySending,
        message: "Publishing is in progress; please wait and re-check status",
      };
    }
    return {
      action: "reconcile_unknown",
      idempotencyKey: params.localKey,
      missingFromHistory: true,
      unknownCount: records.filter((r) => r.status === "unknown").length,
      message: "Original unknown-outcome record was not found in publish history (may exceed 200 entries or history was reset). Check Bluesky first to avoid duplicates; original idempotency key was preserved.",
    };
  }

  // Step 2: Scan ALL returned records (never only records[0]).
  const sendingRec = records.find((r) => r.status === "sending");
  if (sendingRec) {
    return {
      action: "sending",
      record: sendingRec,
      message: "Publishing is in progress; please wait and re-check status",
    };
  }

  const unknowns = records.filter((r) => r.status === "unknown");
  if (unknowns.length > 0) {
    const inWindow = unknowns.find((r) => isInOrAfterWindow(r.created_at, windowFloorMs));
    if (inWindow) {
      return {
        action: "reconcile_unknown",
        idempotencyKey: inWindow.idempotency_key,
        record: inWindow,
        unknownCount: unknowns.length,
        message:
          unknowns.length > 1
            ? `Found ${unknowns.length} unknown-outcome record(s); selected the newest entry in this run window for reconciliation`
            : "Found an uncertain publish record; reconciling with the original idempotency key to prevent duplicates",
      };
    }
    const latestOlder = unknowns[0];
    return {
      action: "reconcile_unknown",
      idempotencyKey: latestOlder.idempotency_key,
      record: latestOlder,
      olderOnly: true,
      unknownCount: unknowns.length,
      message: `Found ${unknowns.length} unknown-outcome record(s) earlier than this run (${latestOlder.record_id}); verify on Bluesky or reconcile with the original key`,
    };
  }

  if (!params.localKey) {
    const publishedInWindow = records.find(
      (r) => r.status === "published" && isInOrAfterWindow(r.created_at, windowFloorMs),
    );
    if (publishedInWindow) {
      return { action: "published", record: publishedInWindow };
    }
  }

  return { action: "open_fresh", clearedStaleUnknown };
}

/**
 * Update lastRunRecord on publish.post failure strictly obeying v0.9 §7.6.5:
 * only clear a saved unknown_outcome when recordId is non-empty (and matches the
 * saved recordId if one exists) AND kind is one of the four post-attempt terminal
 * failure classes. Preserve unknown_outcome, idempotencyKey, and recordId on all
 * pre-attempt, Conflict, in_progress, already_published, and transport/IPC errors.
 */
export function applyPublishErrorToRun(
  record: WorkflowRunRecord,
  stepId: string,
  errInfo: PublishErrorInfo,
  nowIso = new Date().toISOString(),
): WorkflowRunRecord {
  const safeMsg = sanitizeWorkflowText(errInfo.message) || "Publish failed. Check settings and retry.";
  const prevStep = record.steps.find((s) => s.stepId === stepId);
  const savedUnknown =
    prevStep?.failureKind === "unknown_outcome" || record.pendingPublish?.failureKind === "unknown_outcome";
  const savedKey = prevStep?.idempotencyKey ?? record.pendingPublish?.idempotencyKey;
  const savedRecordId = prevStep?.recordId ?? record.pendingPublish?.recordId;

  let nextFailureKind = prevStep?.failureKind ?? record.pendingPublish?.failureKind;
  let nextKey = savedKey;
  let nextRecordId = savedRecordId;

  if (errInfo.kind === "unknown_outcome") {
    nextFailureKind = "unknown_outcome";
    nextKey = errInfo.idempotencyKey || savedKey;
    nextRecordId = errInfo.recordId || savedRecordId;
  } else if (savedUnknown) {
    const matchesSavedId =
      Boolean(errInfo.recordId) && (!savedRecordId || errInfo.recordId === savedRecordId);
    const isTerminalPostFailure = Boolean(errInfo.kind && POST_ATTEMPT_FINAL_FAILURE_KINDS.has(errInfo.kind));
    if (matchesSavedId && isTerminalPostFailure) {
      nextFailureKind = errInfo.kind;
      nextKey = errInfo.idempotencyKey || savedKey;
      nextRecordId = errInfo.recordId;
    } else {
      // Strictly preserve unknown_outcome metadata on all non-terminal / unmatched errors.
      nextFailureKind = "unknown_outcome";
      nextKey = savedKey;
      nextRecordId = savedRecordId;
    }
  } else {
    nextFailureKind = errInfo.kind;
    if (errInfo.recordId) nextRecordId = errInfo.recordId;
    if (errInfo.idempotencyKey) nextKey = errInfo.idempotencyKey;
  }

  const steps = record.steps.map((s) => {
    if (s.stepId !== stepId) return s;
    return {
      ...s,
      status: "failed" as const,
      error: safeMsg,
      finishedAt: nowIso,
      ...(nextFailureKind ? { failureKind: nextFailureKind } : { failureKind: undefined }),
      ...(nextKey ? { idempotencyKey: nextKey } : {}),
      ...(nextRecordId ? { recordId: nextRecordId } : {}),
    };
  });

  const pendingPublish: WorkflowPendingPublish | null = record.pendingPublish
    ? {
        ...record.pendingPublish,
        ...(nextFailureKind ? { failureKind: nextFailureKind } : { failureKind: undefined }),
        ...(nextKey ? { idempotencyKey: nextKey } : {}),
        ...(nextRecordId ? { recordId: nextRecordId } : {}),
      }
    : null;

  return {
    ...record,
    status: "failed",
    finishedAt: nowIso,
    steps,
    pendingPublish,
  };
}

/** Clear stale unknown_outcome marker after publish.history confirms exact attempt failed. */
export function clearStaleUnknownInRun(
  record: WorkflowRunRecord,
  stepId: string,
): WorkflowRunRecord {
  const steps = record.steps.map((s) => {
    if (s.stepId !== stepId) return s;
    const { failureKind: _drop, idempotencyKey: _dropKey, recordId: _dropRec, ...rest } = s;
    return s.failureKind === "unknown_outcome" ? rest : s;
  });
  const pendingPublish: WorkflowPendingPublish | null = record.pendingPublish
    ? (() => {
        if (record.pendingPublish.failureKind !== "unknown_outcome") return record.pendingPublish;
        const { failureKind: _drop, idempotencyKey: _dropKey, recordId: _dropRec, ...rest } = record.pendingPublish;
        return rest;
      })()
    : null;
  return { ...record, steps, pendingPublish };
}

/** Record immediate publish success (called from onPublished or history reconciliation). */
export function applyPublishSuccessToRun(
  record: WorkflowRunRecord,
  stepId: string,
  res: Pick<PublishPostResult, "record_id" | "url" | "uri"> & { draft_id?: string },
  nowIso = new Date().toISOString(),
): WorkflowRunRecord {
  const publishedUrl = (res.url && res.url.trim()) || (res.uri && res.uri.trim()) || undefined;
  let steps = record.steps.map((s) => {
    if (s.stepId !== stepId) return s;
    return {
      ...s,
      status: "succeeded" as const,
      error: undefined,
      failureKind: undefined,
      recordId: res.record_id,
      ...(publishedUrl ? { publishedUrl } : {}),
      finishedAt: nowIso,
      output: publishedUrl ? `Published: ${publishedUrl}` : `Published (${res.record_id})`,
    };
  });

  // Finalize waiting evolve steps once publish succeeds.
  const latestDraftId = pickLatestCraftDraftId(steps) ?? res.draft_id ?? record.pendingPublish?.draftId;
  steps = steps.map((s) => {
    if (s.kind !== "evolve" || s.status !== "waiting") return s;
    return {
      ...s,
      status: "succeeded" as const,
      startedAt: s.startedAt ?? nowIso,
      finishedAt: nowIso,
      output: sanitizeWorkflowText(`Draft ${latestDraftId ?? "none"} · Published`),
    };
  });

  const status = computeRunStatus(steps, false);
  return {
    ...record,
    status,
    finishedAt: status === "waiting_confirmation" ? undefined : nowIso,
    steps,
    pendingPublish: null,
  };
}

/** Cancel pending publish and finalize subsequent waiting evolve steps. */
export function cancelPendingPublishInRun(
  record: WorkflowRunRecord,
  stepId: string,
  reason = "Publish cancelled",
  nowIso = new Date().toISOString(),
): WorkflowRunRecord {
  const idx = record.steps.findIndex((s) => s.stepId === stepId);
  const latestDraftId = pickLatestCraftDraftId(record.steps) ?? record.pendingPublish?.draftId;
  const steps = record.steps.map((s, i) => {
    if (i === idx) {
      return {
        ...s,
        status: "cancelled" as const,
        error: reason,
        finishedAt: nowIso,
      };
    }
    if (i > idx && s.kind === "evolve" && s.status === "waiting") {
      return {
        ...s,
        status: "succeeded" as const,
        startedAt: s.startedAt ?? nowIso,
        finishedAt: nowIso,
        output: sanitizeWorkflowText(`Draft ${latestDraftId ?? "none"} · Not published`),
      };
    }
    return s;
  });
  const status = computeRunStatus(steps, true);
  return {
    ...record,
    status,
    finishedAt: nowIso,
    steps,
    pendingPublish: null,
  };
}

export interface RunWorkflowDeps {
  workflow: WorkflowWithRun;
  engines: EngineListRow[];
  homeEngineId?: string;
  mediaConfigs?: Record<string, MediaProviderConfigEntry>;
  /** Optional getter returning the latest canvas boards so post-run attachment skips deleted nodes. */
  getLatestBoards?: () => CanvasBoardWithFrame[];
  signals: ClosedLoopSignal[];
  selectedSignalId?: string;
  personaName?: string;
  personaId?: string;
  memoryEnabled?: boolean;
  activeProjectId?: string;
  currentProjectHasBoundDraft: boolean;
  dispatch: React.Dispatch<WorkbenchAction>;
  draftTransport?: DraftTransport;
  draftReadFn?: (params: { draft_id: string }) => Promise<{ text: string; updated_at: string; form?: DraftForm; artifacts?: DraftArtifactWire[] }>;
  onSecretLocked?: (
    engineId: string,
    stepId: string,
    info?: { isMedia: boolean; form?: DraftForm },
  ) => void;
  now?: () => string;
}

function makeRunId(): string {
  return `run-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

function buildInitialSteps(steps: WorkflowStepWithMedia[]): WorkflowStepRunRecord[] {
  return steps.map((st) => {
    const kind = normalizeWorkflowStepKind(st.kind, st.title);
    return {
      stepId: st.id,
      kind,
      title: st.title,
      status: st.enabled ? "waiting" : "cancelled",
      ...(kind === "craft" ? { form: effectiveStepForm(st) } : {}),
      ...(st.sourceNodeId ? { sourceNodeId: st.sourceNodeId } : {}),
      ...(st.enabled ? {} : { error: STEP_PAUSED_SENTINEL }),
    };
  });
}

function hasPendingEnabledApproval(steps: WorkflowStepRunRecord[], rawSteps: WorkflowStep[]): boolean {
  const enabledIds = new Set(rawSteps.filter((s) => s.enabled).map((s) => s.id));
  return steps.some(
    (s) =>
      normalizeWorkflowStepKind(s.kind, s.title) === "approval" &&
      enabledIds.has(s.stepId) &&
      s.status !== "succeeded",
  );
}

async function runCraftStep(params: {
  stepDef: WorkflowStepWithMedia;
  prompt: string;
  upstreamRefs: UpstreamRefWire[];
  deps: RunWorkflowDeps;
  handle: ActiveRunHandle;
}): Promise<
  | { ok: true; draftId: string; form: DraftForm; artifacts: DraftArtifactWire[]; text: string }
  | { ok: false; cancelled?: boolean; error: string; secretLockedEngineId?: string }
> {
  const { stepDef, prompt, upstreamRefs, deps, handle } = params;
  const form = effectiveStepForm(stepDef);
  const savedProvider = (stepDef.provider ?? "").trim();

  let engineKind: "cli" | "api" = "api";
  let engineId = savedProvider;

  if (isMediaForm(form)) {
    const configs = deps.mediaConfigs ?? {};
    const selected = savedProvider ? configs[savedProvider] : undefined;
    const match =
      selected && selected.form === form && selected.configured && Boolean(selected.key_mask)
        ? selected
        : Object.values(configs).find((c) => c.form === form && c.configured && Boolean(c.key_mask));
    if (!match) {
      return { ok: false, error: unconfiguredMediaMessage(form) };
    }
    engineKind = "api";
    engineId = match.provider_id;
  } else {
    const engineRow = resolveEngineReference(savedProvider, deps.engines, deps.homeEngineId);
    if (!savedProvider || !engineRow) {
      return { ok: false, error: "Selected writing engine is unavailable. Choose another engine." };
    }
    if (engineRow.kind === "cli" && engineRow.installed !== true) {
      return { ok: false, error: "Selected writing engine is unavailable. Choose another engine." };
    }
    if (engineRow.kind === "api" && engineRow.keyless !== true && engineRow.key_configured !== true) {
      return { ok: false, error: "Configure an API key in Settings" };
    }
    engineKind = engineRow.kind === "api" ? "api" : "cli";
    engineId = engineRow.engine_id;
  }

  return await new Promise((resolve) => {
    let settled = false;
    const finish = (
      res:
        | { ok: true; draftId: string; form: DraftForm; artifacts: DraftArtifactWire[]; text: string }
        | { ok: false; cancelled?: boolean; error: string; secretLockedEngineId?: string },
    ) => {
      if (settled) return;
      settled = true;
      handle.session = null;
      session.dispose();
      resolve(res);
    };

    const session = createDraftSession({
      engine: engineKind,
      engineId,
      oneLiner: prompt,
      // CV-133: workflow entrance gets the same core output contract; the
      // runner never strips, core settle clean is the single point.
      ...(isMediaForm(form) ? {} : tightestPlatformTarget(deps.workflow.platforms)),
      // Never prepend persona to media prompts (avoids TTS reading persona).
      persona: isMediaForm(form) ? undefined : (deps.personaName || undefined),
      personaId: isMediaForm(form) ? undefined : deps.personaId,
      projectId: isMediaForm(form) ? undefined : deps.activeProjectId,
      memoryEnabled: isMediaForm(form) ? undefined : deps.memoryEnabled,
      form,
      sourceNodeId: stepDef.sourceNodeId,
      upstreamRefs: upstreamRefs.length > 0 ? upstreamRefs : undefined,
      transport: deps.draftTransport,
      onSecretLocked: (lockedEngineId, info) => {
        const id = lockedEngineId || engineId;
        const isMedia = info?.isMedia ?? isMediaForm(form);
        deps.onSecretLocked?.(id, stepDef.id, { isMedia, form: info?.form ?? form });
        finish({
          ok: false,
          error: isMedia ? "Media provider key is locked. Unlock it and retry." : "API key is locked. Unlock it and retry.",
          secretLockedEngineId: id,
        });
      },
      onError: (hint) => {
        finish({
          ok: false,
          error: sanitizeWorkflowText(hint) || "Generation step failed. Check settings and retry.",
        });
      },
      onTerminal: (snap) => {
        if (snap.phase === "succeeded" && snap.draftId) {
          const arts = snap.artifacts ?? [];
          if (isMediaForm(form) && arts.length === 0) {
            finish({ ok: false, error: "No valid media file was produced" });
            return;
          }
          finish({ ok: true, draftId: snap.draftId, form: snap.form ?? form, artifacts: arts, text: snap.text });
        } else if (snap.phase === "cancelled") {
          finish({ ok: false, cancelled: true, error: "Cancelled" });
        } else {
          finish({
            ok: false,
            error: sanitizeWorkflowText(snap.error) || "Generation step failed. Check settings and retry.",
          });
        }
      },
    });

    handle.session = session;
    void session.start();
  });
}

async function runStepsLoop(params: {
  deps: RunWorkflowDeps;
  record: WorkflowRunRecord;
  startIndex: number;
  handle: ActiveRunHandle;
}): Promise<WorkflowRunRecord> {
  const { deps, handle } = params;
  const nowFn = deps.now ?? (() => new Date().toISOString());
  const rawSteps = deps.workflow.steps;
  let record: WorkflowRunRecord = {
    ...params.record,
    steps: params.record.steps.map((s) => ({ ...s })),
  };
  const commit = () => {
    deps.dispatch({
      type: "workflow/setRunRecord",
      workflowId: deps.workflow.id,
      record: { ...record, steps: record.steps.map((s) => ({ ...s })) },
    });
  };

  let collectedTopic = "";
  let analyzedPrompt = "";
  // Recover outputs from already-succeeded earlier steps (for retry / post-approval resume).
  for (let k = 0; k < params.startIndex; k += 1) {
    const prev = record.steps[k];
    if (prev?.status === "succeeded" && prev.kind === "collect" && prev.output) collectedTopic = prev.output;
    if (prev?.status === "succeeded" && prev.kind === "analyze" && prev.output) analyzedPrompt = prev.output;
  }

  const topo = topoSortSteps(rawSteps);
  const orderedIds = topo.ok ? topo.ordered.map((s) => s.id) : rawSteps.map((s) => s.id);
  const indexById = new Map(rawSteps.map((s, idx) => [s.id, idx]));
  const execIndices = orderedIds
    .map((id) => indexById.get(id)!)
    .filter((idx) => idx >= params.startIndex);

  for (const i of execIndices) {
    const stepDef = rawSteps[i];
    const stepRec = record.steps[i];
    if (!stepDef || !stepRec) continue;

    if (!stepDef.enabled) {
      record.steps[i] = { ...stepRec, status: "cancelled", error: STEP_PAUSED_SENTINEL };
      commit();
      continue;
    }

    if (handle.cancelled) {
      for (let j = i; j < rawSteps.length; j += 1) {
        if (rawSteps[j].enabled && record.steps[j].status === "waiting") {
          record.steps[j] = { ...record.steps[j], status: "cancelled", error: "Cancelled", finishedAt: nowFn() };
        }
      }
      record.status = computeRunStatus(record.steps, true);
      record.finishedAt = nowFn();
      commit();
      return record;
    }

    const effectiveKind = normalizeWorkflowStepKind(stepDef.kind, stepDef.title);
    if (effectiveKind === "collect") {
      const started = nowFn();
      record.steps[i] = { ...stepRec, status: "running", startedAt: started, error: undefined };
      commit();
      const topic = pickTopicForCollect(deps.workflow.name, stepDef.detail, deps.signals, deps.selectedSignalId);
      if (!topic) {
        record.steps[i] = { ...record.steps[i], status: "failed", error: "No topics available", finishedAt: nowFn() };
        record.status = computeRunStatus(record.steps, false);
        record.finishedAt = nowFn();
        commit();
        return record;
      }
      collectedTopic = topic;
      record.steps[i] = {
        ...record.steps[i],
        status: "succeeded",
        output: sanitizeWorkflowText(topic),
        finishedAt: nowFn(),
      };
      commit();
      continue;
    }

    if (effectiveKind === "analyze") {
      const started = nowFn();
      record.steps[i] = { ...stepRec, status: "running", startedAt: started, error: undefined };
      commit();
      const base = collectedTopic || (stepDef.detail ?? "").trim() || (deps.workflow.name ?? "").trim();
      if (!base) {
        record.steps[i] = { ...record.steps[i], status: "failed", error: "No topics to analyze", finishedAt: nowFn() };
        record.status = computeRunStatus(record.steps, false);
        record.finishedAt = nowFn();
        commit();
        return record;
      }
      const detail = (stepDef.detail ?? "").trim();
      analyzedPrompt = detail && detail !== base ? `${base}\n${detail}` : base;
      record.steps[i] = {
        ...record.steps[i],
        status: "succeeded",
        output: sanitizeWorkflowText(analyzedPrompt),
        finishedAt: nowFn(),
      };
      commit();
      continue;
    }

    if (effectiveKind === "craft") {
      const started = nowFn();
      const stepForm = effectiveStepForm(stepDef);
      const stepById = new Map(rawSteps.map((st) => [st.id, st]));
      const recByStepId = new Map(record.steps.map((r) => [r.stepId, r]));

      // Validate direct enabled upstreams before running this step.
      const upstreamRefs: UpstreamRefWire[] = [];
      let upstreamMissing = false;
      for (const upId of stepDef.upstreamStepIds ?? []) {
        const upDef = stepById.get(upId);
        if (!upDef || !upDef.enabled || normalizeWorkflowStepKind(upDef.kind, upDef.title) === "check") continue;
        const upRec = recByStepId.get(upId);
        if (!upRec || upRec.status !== "succeeded") {
          record.steps[i] = {
            ...record.steps[i],
            status: "failed",
            error: `Upstream step "${upDef.title}" failed or was cancelled; cannot continue`,
            finishedAt: nowFn(),
          };
          upstreamMissing = true;
          commit();
          break;
        }
        if (isMediaForm(upRec.form)) {
          const art = upRec.artifacts?.[0];
          if (!art) {
            record.steps[i] = {
              ...record.steps[i],
              status: "failed",
              error: `Upstream step "${upDef.title}" is missing an artifact file`,
              finishedAt: nowFn(),
            };
            upstreamMissing = true;
            commit();
            break;
          }
          upstreamRefs.push({
            source_type: "artifact",
            source_node_id: upDef.sourceNodeId,
            artifact_id: art.artifact_id,
            form: art.form,
            mime: art.mime,
          });
        } else if (upRec.output) {
          upstreamRefs.push({
            source_type: "text",
            source_node_id: upDef.sourceNodeId,
            text: upRec.output,
            form: "text",
          });
        }
      }
      if (upstreamMissing) {
        continue;
      }

      record.steps[i] = { ...stepRec, status: "running", startedAt: started, error: undefined, form: stepForm };
      record.status = "running";
      commit();

      const promptParts = [
        (stepDef.detail ?? "").trim(),
        analyzedPrompt || collectedTopic || (isMediaForm(stepForm) ? "" : deps.workflow.name),
      ].filter(Boolean);
      const prompt = promptParts.join("\n").trim() || deps.workflow.name;

      const res = await runCraftStep({ stepDef, prompt, upstreamRefs, deps, handle });
      if (!res.ok) {
        if (res.cancelled || handle.cancelled) {
          record.steps[i] = { ...record.steps[i], status: "cancelled", error: "Cancelled", finishedAt: nowFn() };
          for (let j = i + 1; j < rawSteps.length; j += 1) {
            if (rawSteps[j].enabled && record.steps[j].status === "waiting") {
              record.steps[j] = { ...record.steps[j], status: "cancelled", error: "Cancelled", finishedAt: nowFn() };
            }
          }
          record.status = computeRunStatus(record.steps, true);
          record.finishedAt = nowFn();
          commit();
          return record;
        }
        record.steps[i] = {
          ...record.steps[i],
          status: "failed",
          error: sanitizeWorkflowText(res.error) || "Generation step failed",
          failureKind: res.secretLockedEngineId ? "secret_locked" : undefined,
          finishedAt: nowFn(),
        };
        commit();
        // Sibling branches that do not depend on this failed step continue.
        continue;
      }

      record.steps[i] = {
        ...record.steps[i],
        status: "succeeded",
        draftId: res.draftId,
        form: res.form,
        ...(res.artifacts.length > 0 ? { artifacts: res.artifacts } : {}),
        ...(stepDef.sourceNodeId ? { sourceNodeId: stepDef.sourceNodeId } : {}),
        output: sanitizeWorkflowText(
          isMediaForm(res.form)
            ? `Generated ${res.form} artifact: ${res.artifacts[0]?.artifact_id ?? res.draftId}`
            : (res.text || `Generated draft: ${res.draftId}`),
        ),
        finishedAt: nowFn(),
      };
      commit();

      // Attach artifact back to source node if it still exists on the LATEST board snapshot.
      if (isMediaForm(res.form) && stepDef.sourceNodeId && stepDef.sourceBoardId && deps.getLatestBoards) {
        const latestBoard = deps.getLatestBoards().find((b) => b.id === stepDef.sourceBoardId);
        const stillExists = latestBoard?.nodes?.some((n) => n.id === stepDef.sourceNodeId);
        if (stillExists) {
          deps.dispatch({
            type: "canvas/updateNode",
            boardId: stepDef.sourceBoardId,
            nodeId: stepDef.sourceNodeId,
            patch: {
              draftId: res.draftId,
              form: res.form,
              artifacts: res.artifacts,
            },
          });
        }
      }

      // Only text/default craft steps bind to the active project as its writing draft.
      if (!isMediaForm(res.form) && deps.activeProjectId && !deps.currentProjectHasBoundDraft) {
        deps.dispatch({
          type: "studio/bindDraft",
          draftId: res.draftId,
          projectId: deps.activeProjectId,
        });
      }
      continue;
    }

    if (effectiveKind === "check") {
      const started = nowFn();
      record.steps[i] = { ...stepRec, status: "running", startedAt: started, error: undefined, warning: undefined };
      commit();
      // Check all succeeded craft steps prior to this check (both text & media).
      const priorSucceeded = record.steps
        .slice(0, i)
        .filter((s) => s.kind === "craft" && s.status === "succeeded" && s.draftId);
      if (priorSucceeded.length === 0) {
        record.steps[i] = { ...record.steps[i], status: "failed", error: "No draft available to check", finishedAt: nowFn() };
        record.status = computeRunStatus(record.steps, false);
        record.finishedAt = nowFn();
        commit();
        return record;
      }
      try {
        const readFn = deps.draftReadFn ?? draftRead;
        const warnings: string[] = [];
        let lastDraftId = "";
        for (const s of priorSucceeded) {
          lastDraftId = s.draftId!;
          if (isMediaForm(s.form)) {
            if (!s.artifacts || s.artifacts.length === 0) {
              record.steps[i] = { ...record.steps[i], status: "failed", error: `Media step "${s.title}" is missing an artifact file`, finishedAt: nowFn() };
              record.status = computeRunStatus(record.steps, false);
              record.finishedAt = nowFn();
              commit();
              return record;
            }
          } else {
            const draft = await readFn({ draft_id: s.draftId! });
            const checked = checkDraftLocally(draft.text ?? "");
            if (!checked.ok) {
              record.steps[i] = { ...record.steps[i], status: "failed", error: checked.error ?? "Draft is empty", finishedAt: nowFn() };
              record.status = computeRunStatus(record.steps, false);
              record.finishedAt = nowFn();
              commit();
              return record;
            }
            if (checked.warning) warnings.push(checked.warning);
          }
        }
        record.steps[i] = {
          ...record.steps[i],
          status: "succeeded",
          draftId: lastDraftId,
          ...(warnings.length > 0 ? { warning: sanitizeWorkflowText(warnings.join("; ")) } : {}),
          output: warnings.length > 0 ? "Draft and artifact checks passed (with length warning)" : "Draft and artifact checks passed",
          finishedAt: nowFn(),
        };
        commit();
      } catch (err) {
        record.steps[i] = {
          ...record.steps[i],
          status: "failed",
          error: sanitizeWorkflowText(err) || "Unable to read draft",
          finishedAt: nowFn(),
        };
        record.status = computeRunStatus(record.steps, false);
        record.finishedAt = nowFn();
        commit();
        return record;
      }
      continue;
    }

    if (effectiveKind === "approval") {
      record.steps[i] = { ...stepRec, status: "waiting", error: undefined };
      record.status = "waiting_confirmation";
      record.finishedAt = undefined;
      commit();
      return record;
    }

    if (effectiveKind === "publish") {
      if (hasPendingEnabledApproval(record.steps, rawSteps)) {
        // An enabled approval step has not yet succeeded; keep publish waiting and do not expose confirm.
        const hasLaterPendingApproval = rawSteps.some(
          (st, j) =>
            j > i &&
            st.enabled &&
            normalizeWorkflowStepKind(st.kind, st.title) === "approval" &&
            record.steps[j]?.status !== "succeeded",
        );
        if (hasLaterPendingApproval) {
          record.steps[i] = { ...stepRec, status: "waiting", error: undefined };
          commit();
          continue;
        }
        record.steps[i] = { ...stepRec, status: "waiting", error: undefined };
        record.status = "waiting_confirmation";
        record.finishedAt = undefined;
        commit();
        return record;
      }
      const textDraftId = pickLatestCraftDraftId(record.steps);
      const mediaArtifacts = pickAllSucceededMediaArtifacts(record.steps);
      if (!textDraftId && mediaArtifacts.length === 0) {
        record.steps[i] = { ...stepRec, status: "failed", error: "No draft available to publish", finishedAt: nowFn() };
        record.status = computeRunStatus(record.steps, false);
        record.finishedAt = nowFn();
        commit();
        return record;
      }
      const pureMedia = !textDraftId && mediaArtifacts.length > 0;
      record.steps[i] = {
        ...record.steps[i],
        status: "waiting",
        error: undefined,
        ...(textDraftId ? { draftId: textDraftId } : {}),
        ...(mediaArtifacts.length > 0 ? { artifacts: mediaArtifacts } : {}),
      };
      const wfPlatforms = deps.workflow.platforms ?? [];
      const primaryPlatform: string =
        wfPlatforms.find((p) => p === "bluesky" || p === "x") ?? wfPlatforms[0] ?? "bluesky";
      record.pendingPublish = {
        draftId: textDraftId ?? "",
        platform: primaryPlatform,
        createdAt: nowFn(),
        ...(mediaArtifacts.length > 0 ? { artifacts: mediaArtifacts } : {}),
        ...(pureMedia ? { pureMedia: true } : {}),
      };
      record.status = "waiting_confirmation";
      record.finishedAt = undefined;
      commit();
      return record;
    }

    if (effectiveKind === "evolve") {
      const hasWaitingOrFailedPublish = record.steps.some(
        (s) => s.kind === "publish" && (s.status === "waiting" || s.status === "failed"),
      );
      if (hasWaitingOrFailedPublish) {
        record.steps[i] = { ...stepRec, status: "waiting", error: undefined };
        commit();
        continue;
      }
      const draftId = pickLatestCraftDraftId(record.steps);
      const published = record.steps.some((s) => s.kind === "publish" && s.status === "succeeded");
      record.steps[i] = {
        ...record.steps[i],
        status: "succeeded",
        startedAt: nowFn(),
        finishedAt: nowFn(),
        output: sanitizeWorkflowText(`Draft ${draftId ?? "none"} · ${published ? "Published" : "Not published"}`),
      };
      commit();
      continue;
    }
  }

  record.status = computeRunStatus(record.steps, false);
  if (record.status !== "waiting_confirmation") {
    record.finishedAt = nowFn();
  }
  commit();
  return record;
}

export type RunStartResult =
  | { ok: true; record: WorkflowRunRecord }
  | { ok: false; reason: string };

export async function startWorkflowRun(deps: RunWorkflowDeps): Promise<RunStartResult> {
  if (deps.workflow.paused) {
    return { ok: false, reason: "Workflow is paused. Resume it before running." };
  }
  if (activeRun) {
    return { ok: false, reason: "A workflow run is already in progress. Wait for it to finish or cancel it." };
  }
  if (!deps.workflow.steps.some((s) => s.enabled)) {
    const nowIso = (deps.now ?? (() => new Date().toISOString()))();
    const emptyRecord: WorkflowRunRecord = {
      runId: makeRunId(),
      startedAt: nowIso,
      finishedAt: nowIso,
      status: "failed",
      steps: buildInitialSteps(deps.workflow.steps),
      pendingPublish: null,
    };
    deps.dispatch({ type: "workflow/setRunRecord", workflowId: deps.workflow.id, record: emptyRecord });
    return { ok: false, reason: "This workflow has no runnable steps" };
  }
  const topo = topoSortSteps(deps.workflow.steps);
  if (!topo.ok) {
    const names = topo.cycleStepIds
      .map((id) => deps.workflow.steps.find((s) => s.id === id)?.title ?? id)
      .join(", ");
    return { ok: false, reason: `Workflow has a cycle dependency and cannot run: ${names}` };
  }

  const nowIso = (deps.now ?? (() => new Date().toISOString()))();
  const initialRecord: WorkflowRunRecord = {
    runId: makeRunId(),
    startedAt: nowIso,
    status: "running",
    steps: buildInitialSteps(deps.workflow.steps),
    pendingPublish: null,
  };
  const handle: ActiveRunHandle = {
    workflowId: deps.workflow.id,
    runId: initialRecord.runId,
    cancelled: false,
    session: null,
  };
  activeRun = handle;
  emitActiveRun();
  deps.dispatch({ type: "workflow/setRunRecord", workflowId: deps.workflow.id, record: initialRecord });
  try {
    const finalRec = await runStepsLoop({ deps, record: initialRecord, startIndex: 0, handle });
    return { ok: true, record: finalRec };
  } finally {
    if (activeRun === handle) {
      activeRun = null;
      emitActiveRun();
    }
  }
}

export async function retryWorkflowFromStep(
  deps: RunWorkflowDeps,
  stepId: string,
): Promise<RunStartResult> {
  if (deps.workflow.paused) {
    return { ok: false, reason: "Workflow is paused. Resume it before retrying." };
  }
  if (activeRun) {
    return { ok: false, reason: "A workflow run is already in progress. Wait for it to finish or cancel it." };
  }
  const existing = deps.workflow.lastRunRecord;
  if (!existing) {
    return startWorkflowRun(deps);
  }
  // Also guard retry against cycles.
  const retryTopo = topoSortSteps(deps.workflow.steps);
  if (!retryTopo.ok) {
    const names = retryTopo.cycleStepIds
      .map((id) => deps.workflow.steps.find((s) => s.id === id)?.title ?? id)
      .join(", ");
    return { ok: false, reason: `Workflow has a cycle dependency and cannot run: ${names}` };
  }
  const idx = deps.workflow.steps.findIndex((s) => s.id === stepId);
  if (idx < 0) {
    return { ok: false, reason: "Step to retry was not found" };
  }

  const steps: WorkflowStepRunRecord[] = deps.workflow.steps.map((st, i) => {
    const prev = existing.steps.find((r) => r.stepId === st.id);
    if (i < idx && prev) return { ...prev };
    const kind = normalizeWorkflowStepKind(st.kind, st.title);
    // Never wipe an unresolved unknown_outcome on a publish step during retry.
    if (prev && kind === "publish" && prev.failureKind === "unknown_outcome") {
      return { ...prev };
    }
    return {
      stepId: st.id,
      kind,
      title: st.title,
      status: st.enabled ? "waiting" : "cancelled",
      ...(st.enabled ? {} : { error: STEP_PAUSED_SENTINEL }),
    };
  });

  const record: WorkflowRunRecord = {
    ...existing,
    status: "running",
    finishedAt: undefined,
    steps,
    pendingPublish: null,
  };
  const handle: ActiveRunHandle = {
    workflowId: deps.workflow.id,
    runId: record.runId,
    cancelled: false,
    session: null,
  };
  activeRun = handle;
  emitActiveRun();
  deps.dispatch({ type: "workflow/setRunRecord", workflowId: deps.workflow.id, record });
  try {
    const finalRec = await runStepsLoop({ deps, record, startIndex: idx, handle });
    return { ok: true, record: finalRec };
  } finally {
    if (activeRun === handle) {
      activeRun = null;
      emitActiveRun();
    }
  }
}

export async function approveWorkflowStep(
  deps: RunWorkflowDeps,
  stepId: string,
): Promise<RunStartResult> {
  if (activeRun) {
    return { ok: false, reason: "A workflow run is already in progress. Wait for it to finish or cancel it." };
  }
  const existing = deps.workflow.lastRunRecord;
  if (!existing) return { ok: false, reason: "No run is waiting for approval" };
  // Also guard retry against cycles.
  const retryTopo = topoSortSteps(deps.workflow.steps);
  if (!retryTopo.ok) {
    const names = retryTopo.cycleStepIds
      .map((id) => deps.workflow.steps.find((s) => s.id === id)?.title ?? id)
      .join(", ");
    return { ok: false, reason: `Workflow has a cycle dependency and cannot run: ${names}` };
  }
  const idx = deps.workflow.steps.findIndex((s) => s.id === stepId);
  if (idx < 0) return { ok: false, reason: "Approval step not found" };
  const nowIso = (deps.now ?? (() => new Date().toISOString()))();
  const steps = existing.steps.map((s, i) =>
    i === idx
      ? { ...s, status: "succeeded" as const, error: undefined, finishedAt: nowIso, output: "Approved to continue" }
      : { ...s },
  );
  const record: WorkflowRunRecord = {
    ...existing,
    approvedAt: nowIso,
    status: "running",
    steps,
  };
  const handle: ActiveRunHandle = {
    workflowId: deps.workflow.id,
    runId: record.runId,
    cancelled: false,
    session: null,
  };
  activeRun = handle;
  emitActiveRun();
  deps.dispatch({ type: "workflow/setRunRecord", workflowId: deps.workflow.id, record });
  const earlierWaitingPublishIdx =
    !hasPendingEnabledApproval(steps, deps.workflow.steps)
      ? deps.workflow.steps.findIndex(
        (st, i) =>
          i < idx &&
          st.enabled &&
          normalizeWorkflowStepKind(st.kind, st.title) === "publish" &&
          steps[i]?.status === "waiting",
        )
      : -1;
  const startIndex = earlierWaitingPublishIdx >= 0 ? earlierWaitingPublishIdx : idx + 1;

  try {
    const finalRec = await runStepsLoop({ deps, record, startIndex, handle });
    return { ok: true, record: finalRec };
  } finally {
    if (activeRun === handle) {
      activeRun = null;
      emitActiveRun();
    }
  }
}

export function keepWorkflowDrafts(
  workflow: WorkflowWithRun,
  dispatch: React.Dispatch<WorkbenchAction>,
  nowIso = new Date().toISOString(),
): WorkflowRunRecord | null {
  const existing = workflow.lastRunRecord;
  if (!existing) return null;
  const approvalIdx = existing.steps.findIndex((s) => s.kind === "approval" && s.status === "waiting");
  const startCancelIdx = approvalIdx >= 0 ? approvalIdx : existing.steps.findIndex((s) => s.status === "waiting");
  const steps = existing.steps.map((s, i) => {
    if (
      (startCancelIdx >= 0 && i >= startCancelIdx && (s.status === "waiting" || s.status === "failed")) ||
      (approvalIdx >= 0 && i < approvalIdx && s.status === "waiting" && (s.kind === "publish" || s.kind === "evolve"))
    ) {
      return { ...s, status: "cancelled" as const, error: "Kept as draft", finishedAt: nowIso };
    }
    return s;
  });
  const next: WorkflowRunRecord = {
    ...existing,
    status: computeRunStatus(steps, true),
    finishedAt: nowIso,
    steps,
    pendingPublish: null,
  };
  dispatch({ type: "workflow/setRunRecord", workflowId: workflow.id, record: next });
  return next;
}
