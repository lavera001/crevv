/**
 * calendarScheduler.ts — Local calendar scheduled-execution engine and reconcile helper.
 *
 * Strictly enforces:
 * - Never calls publish.post (even when autoApprove is true). Live publishing
 *   only happens in PublishConfirmModal after explicit user confirmation.
 * - Uses only existing core commands: publish.preflight, draft.read, publish.history.
 * - Fail-closed on errors, core unavailability, corrupt history, and 200-entry lookup caps.
 * - Injectable clock and timezone/DST resolver for deterministic unit tests.
 */

import {
  draftRead,
  publishHistory,
  publishPreflight,
  type PublishHistoryRecordWire,
  type PublishPreflightResult,
} from "../bridge";
import type { WorkbenchAction } from "../components/state/actions";
import type {
  CalendarEventWithDraft,
  CalendarScheduleRunLogEntry,
  CalendarScheduleRunPreflightSummary,
  CalendarScheduleRunState,
  CalendarScheduleRunTrigger,
} from "../components/state/types";
import { sanitizeWorkflowText } from "./workflowRunner";

export const SCHEDULE_GRACE_MS = 24 * 60 * 60 * 1000;
export const SCHEDULE_SCAN_INTERVAL_MS = 30 * 1000;
export const SCHEDULE_WALL_CLOCK_JUMP_MS = 90 * 1000;
export const MAX_SCHEDULE_RUN_LOG_ENTRIES = 500;
export const MAX_SCHEDULE_TEXT_LEN = 240;
export const MAX_SCHEDULE_PREFLIGHT_ITEMS = 10;
export const MAX_PUBLISH_HISTORY_LIMIT = 200;

export const LOCKED_SCHEDULE_MESSAGE =
  "This scheduled post is currently publishing or needs a publish history check before it can be changed.";

export const SCHEDULE_BADGE_LABELS: Record<string, string> = {
  due: "Checking…",
  awaiting_confirmation: "Due · needs confirmation",
  executing: "Publishing…",
  failed: "Failed",
  needs_reconcile: "Needs check",
  missed: "Missed",
  canceled: "Canceled",
  succeeded: "Published",
};

export const SCHEDULE_REASON_CODES = [
  "no_draft_bound",
  "platform_unsupported",
  "invalid_date",
  "draft_deleted",
  "draft_unreadable",
  "draft_not_ready",
  "not_connected",
  "auth_expired",
  "unreachable",
  "preflight_error",
  "history_corrupt",
  "interrupted_during_preflight",
  "publish_failed",
  "needs_reconcile",
] as const;

export type ScheduleReasonCode = (typeof SCHEDULE_REASON_CODES)[number];

export function formatScheduleRunBadge(run: CalendarScheduleRunState | undefined): string | null {
  if (!run) return null;
  if (run.needsReconcile) return SCHEDULE_BADGE_LABELS.needs_reconcile;
  return SCHEDULE_BADGE_LABELS[run.state] ?? null;
}

export function sanitizeScheduleText(value: unknown, maxLen = MAX_SCHEDULE_TEXT_LEN): string {
  return sanitizeWorkflowText(value, maxLen);
}

export function sanitizeSchedulePreflight(
  preflight: CalendarScheduleRunPreflightSummary | undefined,
): CalendarScheduleRunPreflightSummary | undefined {
  if (!preflight) return undefined;
  return {
    ok: Boolean(preflight.ok),
    blocking: (preflight.blocking ?? [])
      .slice(0, MAX_SCHEDULE_PREFLIGHT_ITEMS)
      .map((s) => sanitizeScheduleText(s))
      .filter(Boolean),
    warnings: (preflight.warnings ?? [])
      .slice(0, MAX_SCHEDULE_PREFLIGHT_ITEMS)
      .map((s) => sanitizeScheduleText(s))
      .filter(Boolean),
  };
}

export function sanitizeScheduleLogEntry(entry: CalendarScheduleRunLogEntry): CalendarScheduleRunLogEntry {
  const next: CalendarScheduleRunLogEntry = {
    ...entry,
    eventTitle: sanitizeScheduleText(entry.eventTitle) || "Untitled post",
    ...(entry.reason !== undefined ? { reason: sanitizeScheduleText(entry.reason) } : {}),
    ...(entry.preflight ? { preflight: sanitizeSchedulePreflight(entry.preflight) } : {}),
  };
  return next;
}

export function pruneScheduleRuns(
  runs: CalendarScheduleRunLogEntry[],
  limit = MAX_SCHEDULE_RUN_LOG_ENTRIES,
): CalendarScheduleRunLogEntry[] {
  if (runs.length <= limit) return runs;
  const indexed = runs.map((entry, idx) => ({ entry, idx, ms: Date.parse(entry.startedAt) || 0 }));
  indexed.sort((a, b) => (a.ms !== b.ms ? a.ms - b.ms : a.idx - b.idx));
  return indexed.slice(indexed.length - limit).map((item) => item.entry);
}

export function upsertScheduleRunLog(
  runs: CalendarScheduleRunLogEntry[] | undefined,
  entry: CalendarScheduleRunLogEntry,
): CalendarScheduleRunLogEntry[] {
  const sanitized = sanitizeScheduleLogEntry(entry);
  const existing = Array.isArray(runs) ? runs : [];
  const idx = existing.findIndex((r) => r.runId === sanitized.runId);
  const next =
    idx >= 0
      ? existing.map((r, i) => (i === idx ? sanitized : r))
      : [...existing, sanitized];
  return pruneScheduleRuns(next);
}

export function isScheduleRunLocked(run: CalendarScheduleRunState | undefined): boolean {
  if (!run) return false;
  return run.state === "executing" || run.needsReconcile === true;
}

function normalizePlatformsKey(platforms: string[] | undefined): string {
  return [...new Set((platforms ?? []).map((p) => p.trim().toLowerCase()).filter(Boolean))].sort().join(",");
}

export function hasScheduleAffectingChange(
  prev: CalendarEventWithDraft,
  next: CalendarEventWithDraft,
): boolean {
  if (prev.date !== next.date) return true;
  if (prev.time !== next.time) return true;
  if ((prev.draftId ?? "") !== (next.draftId ?? "")) return true;
  if (normalizePlatformsKey(prev.platforms) !== normalizePlatformsKey(next.platforms)) return true;
  if (prev.status !== "draft" && next.status === "draft") return true;
  return false;
}

/** Strict YYYY-MM-DD validator rejecting impossible calendar dates. */
export function isValidIsoDate(date: string): boolean {
  if (typeof date !== "string") return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date.trim());
  if (!match) return false;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** Mirrors sanitizeTimeHHMM while reporting whether normalization occurred. */
export function sanitizeScheduleTime(
  raw: string,
  fallback = "18:00",
): { time: string; normalized: boolean; note?: string } {
  const trimmed = String(raw ?? "").trim();
  const match = /^(\d{1,2}):(\d{2})$/.exec(trimmed);
  if (!match) {
    return {
      time: fallback,
      normalized: true,
      note: `Normalized invalid time "${trimmed || "(empty)"}" to ${fallback}.`,
    };
  }
  const rawH = Number(match[1]);
  const rawMin = Number(match[2]);
  const h = Math.min(23, Math.max(0, rawH));
  const min = Math.min(59, Math.max(0, rawMin));
  const time = `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
  if (rawH !== h || rawMin !== min || trimmed !== time) {
    return {
      time,
      normalized: true,
      note: `Normalized time "${trimmed}" to ${time}.`,
    };
  }
  return { time, normalized: false };
}

export function makeOccurrenceKey(ev: CalendarEventWithDraft): string {
  const { time } = sanitizeScheduleTime(ev.time, "18:00");
  return `${ev.id}|${ev.date}T${time}|${ev.draftId ?? ""}`;
}

export function makeScheduleRunId(eventId: string, nowIso: string): string {
  const c = typeof globalThis !== "undefined" ? (globalThis as { crypto?: Crypto }).crypto : undefined;
  const suffix =
    c && typeof c.randomUUID === "function"
      ? c.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  const stamp = nowIso.replace(/[^0-9]/g, "").slice(0, 14) || String(Date.now());
  return `srun-${eventId}-${stamp}-${suffix}`;
}

export function makeScheduleIdempotencyKey(eventId: string): string {
  const c = typeof globalThis !== "undefined" ? (globalThis as { crypto?: Crypto }).crypto : undefined;
  if (c && typeof c.randomUUID === "function") {
    return `cal-${eventId}-${c.randomUUID()}`;
  }
  return `cal-${eventId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface CalendarSchedulerClock {
  nowMs: () => number;
  nowIso: () => string;
  timeZone?: string;
  resolveLocalDueMs?: (date: string, time: string) => number | null;
}

export function createDefaultSchedulerClock(): CalendarSchedulerClock {
  return {
    nowMs: () => Date.now(),
    nowIso: () => new Date().toISOString(),
  };
}

function getZoneParts(utcMs: number, timeZone: string): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
} {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = fmt.formatToParts(new Date(utcMs));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const rawHour = get("hour");
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: rawHour === 24 ? 0 : rawHour,
    minute: get("minute"),
  };
}

function zoneLocalAsUtcMs(utcMs: number, timeZone: string): number {
  const p = getZoneParts(utcMs, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0, 0);
}

/**
 * Resolve local YYYY-MM-DD + HH:MM to UTC epoch ms inside `timeZone`.
 * - Fall-back repeated times resolve to the earliest UTC instant (occurrenceKey dedupes).
 * - Spring-forward nonexistent gap times resolve to the first valid local instant after the gap.
 */
export function resolveLocalDateTimeInTimeZone(
  date: string,
  time: string,
  timeZone?: string,
): number | null {
  if (!isValidIsoDate(date)) return null;
  const { time: normTime } = sanitizeScheduleTime(time, "18:00");
  const [year, month, day] = date.trim().split("-").map(Number);
  const [hour, minute] = normTime.split(":").map(Number);

  if (!timeZone) {
    const dt = new Date(year, month - 1, day, hour, minute, 0, 0);
    if (
      dt.getFullYear() === year &&
      dt.getMonth() === month - 1 &&
      dt.getDate() === day &&
      dt.getHours() === hour &&
      dt.getMinutes() === minute
    ) {
      return dt.getTime();
    }
    // System local DST gap: fall through to Intl resolution with system timezone.
    const resolvedTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (!resolvedTz) return dt.getTime();
    return resolveLocalDateTimeInTimeZone(date, normTime, resolvedTz);
  }

  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const offsetAt = (ms: number) => zoneLocalAsUtcMs(ms, timeZone) - ms;

  const offMid = offsetAt(targetAsUtc);
  const offBefore = offsetAt(targetAsUtc - 12 * 3600_000);
  const offAfter = offsetAt(targetAsUtc + 12 * 3600_000);
  const candidateOffsets = [...new Set([offBefore, offMid, offAfter])];

  const exactMatches: number[] = [];
  for (const off of candidateOffsets) {
    const utcCandidate = targetAsUtc - off;
    if (zoneLocalAsUtcMs(utcCandidate, timeZone) === targetAsUtc) {
      exactMatches.push(utcCandidate);
    }
  }
  if (exactMatches.length > 0) {
    return Math.min(...exactMatches);
  }

  // Nonexistent local time (spring-forward gap): find the earliest UTC minute whose local time >= target.
  let lo = targetAsUtc - Math.max(...candidateOffsets) - 4 * 3600_000;
  let hi = targetAsUtc - Math.min(...candidateOffsets) + 4 * 3600_000;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2 / 60_000) * 60_000;
    if (zoneLocalAsUtcMs(mid, timeZone) >= targetAsUtc) {
      hi = mid;
    } else {
      lo = mid + 60_000;
    }
  }
  return lo;
}

export function resolveEventDueMs(
  ev: CalendarEventWithDraft,
  clock: CalendarSchedulerClock,
): number | null {
  if (!isValidIsoDate(ev.date)) return null;
  const { time } = sanitizeScheduleTime(ev.time, "18:00");
  if (clock.resolveLocalDueMs) return clock.resolveLocalDueMs(ev.date, time);
  return resolveLocalDateTimeInTimeZone(ev.date, time, clock.timeZone);
}

export interface SchedulePreflightDeps {
  preflightFn?: (params: {
    platform: string;
    draft_id?: string;
    text?: string;
  }) => Promise<PublishPreflightResult>;
  draftReadFn?: (params: { draft_id: string }) => Promise<{ draft_id: string; text: string; updated_at: string }>;
}

export interface SchedulePreflightEvaluation {
  outcome: "awaiting_confirmation" | "failed";
  reasonCode?: ScheduleReasonCode;
  reason?: string;
  failureKind?: string;
  preflight?: CalendarScheduleRunPreflightSummary;
}

function extractErrorMeta(err: unknown): { kind?: string; message: string; isHistoryCorrupt: boolean } {
  const data = (err as { data?: { kind?: unknown } } | null)?.data;
  const kind = typeof data?.kind === "string" ? data.kind : undefined;
  const rawMessage =
    (err as { rawMessage?: string } | null)?.rawMessage ||
    (err instanceof Error ? err.message : String(err ?? ""));
  return {
    kind,
    message: sanitizeScheduleText(rawMessage) || "Preflight check failed.",
    isHistoryCorrupt: kind === "history_corrupt",
  };
}

function isNotFoundError(err: unknown): boolean {
  const data = (err as { data?: { kind?: unknown } } | null)?.data;
  if (data?.kind === "not_found" || data?.kind === "draft_not_found") return true;
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /not[\s_-]?found|does not exist|missing|deleted/i.test(msg);
}

/**
 * Execute preflight checks for a due scheduled event and map the result
 * strictly according to the state machine mapping rules.
 */
export async function evaluateSchedulePreflight(
  ev: CalendarEventWithDraft,
  deps: SchedulePreflightDeps = {},
): Promise<SchedulePreflightEvaluation> {
  if (!isValidIsoDate(ev.date)) {
    return {
      outcome: "failed",
      reasonCode: "invalid_date",
      reason: `Invalid schedule date "${sanitizeScheduleText(ev.date, 40)}".`,
    };
  }
  if (!ev.draftId || !ev.draftId.trim()) {
    return {
      outcome: "failed",
      reasonCode: "no_draft_bound",
      reason: "No saved draft is bound to this scheduled post.",
    };
  }
  const liveTargets = Array.from(
    new Set((ev.platforms ?? []).filter((p) => p === "bluesky" || p === "x")),
  );
  if (liveTargets.length === 0) {
    return {
      outcome: "failed",
      reasonCode: "platform_unsupported",
      reason: "Live publishing is not yet available for this platform.",
    };
  }

  const runPreflight = deps.preflightFn ?? publishPreflight;
  const runDraftRead = deps.draftReadFn ?? draftRead;

  const blocking: string[] = [];
  const warnings: string[] = [];
  let allOk = true;
  let anyReady = false;
  let firstFailure: { reasonCode: ScheduleReasonCode; reason: string; failureKind?: string } | null = null;

  for (const platform of liveTargets) {
    const platLabel = platform === "x" ? "X" : "Bluesky";
    let pf: PublishPreflightResult;
    try {
      pf = await runPreflight({ platform, draft_id: ev.draftId });
    } catch (err) {
      const meta = extractErrorMeta(err);
      if (meta.isHistoryCorrupt) {
        return {
          outcome: "failed",
          reasonCode: "history_corrupt",
          reason: "Publish history is corrupted. Repair publish history before continuing.",
          failureKind: "history_corrupt",
        };
      }
      if (!firstFailure) {
        firstFailure = {
          reasonCode: "preflight_error",
          reason: meta.message || "Preflight check could not be completed.",
        };
      }
      blocking.push(`${platLabel}: ${meta.message || "Preflight check could not be completed."}`);
      allOk = false;
      continue;
    }

    if (!pf.ok) allOk = false;
    for (const c of pf.checks) {
      const txt = sanitizeScheduleText(c.message || c.id);
      if (!txt) continue;
      if (c.level === "block" && !c.ok) blocking.push(liveTargets.length > 1 ? `${platLabel}: ${txt}` : txt);
      if (c.level === "warn") warnings.push(liveTargets.length > 1 ? `${platLabel}: ${txt}` : txt);
    }

    const draftExistsCheck = pf.checks.find((c) => c.id === "draft_exists");
    if (draftExistsCheck && !draftExistsCheck.ok) {
      let deleted = /not[\s_-]?found|missing|deleted/i.test(draftExistsCheck.message ?? "");
      try {
        await runDraftRead({ draft_id: ev.draftId });
      } catch (readErr) {
        deleted = deleted || isNotFoundError(readErr);
      }
      return {
        outcome: "failed",
        reasonCode: deleted ? "draft_deleted" : "draft_unreadable",
        reason: deleted
          ? "The bound draft was deleted."
          : "The bound draft could not be read.",
        preflight: sanitizeSchedulePreflight({ ok: false, blocking, warnings }),
      };
    }

    const draftStatusCheck = pf.checks.find((c) => c.id === "draft_status");
    if (draftStatusCheck && !draftStatusCheck.ok) {
      return {
        outcome: "failed",
        reasonCode: "draft_not_ready",
        reason: sanitizeScheduleText(draftStatusCheck.message) || "The bound draft is not ready to publish.",
        preflight: sanitizeSchedulePreflight({ ok: false, blocking, warnings }),
      };
    }

    if (pf.connection === "disconnected") {
      if (!firstFailure) {
        firstFailure = {
          reasonCode: "not_connected",
          reason: `${platLabel} account is not connected.`,
        };
      }
      continue;
    }
    if (pf.connection === "expired") {
      // Fail closed on expired credentials — never enter awaiting_confirmation for this platform.
      if (!firstFailure || liveTargets.length === 1) {
        firstFailure = {
          reasonCode: "auth_expired",
          reason: `${platLabel} authorization expired. Reconnect ${platLabel} in Persona.`,
          failureKind: "auth_expired",
        };
      }
      continue;
    }
    if (pf.connection === "unreachable") {
      if (!firstFailure) {
        firstFailure = {
          reasonCode: "unreachable",
          reason: `${platLabel} service is currently unreachable.`,
        };
      }
      continue;
    }
    if (pf.connection === "unsupported") {
      if (!firstFailure) {
        firstFailure = {
          reasonCode: "platform_unsupported",
          reason: "This platform is not supported for live publishing.",
        };
      }
      continue;
    }

    anyReady = true;
  }

  const preflightSummary = sanitizeSchedulePreflight({
    ok: allOk && !firstFailure,
    blocking,
    warnings,
  });

  // Fail closed when expired (single or multi-platform) or when no target platform is ready.
  if (firstFailure && (firstFailure.reasonCode === "auth_expired" || !anyReady)) {
    return {
      outcome: "failed",
      reasonCode: firstFailure.reasonCode,
      reason: firstFailure.reason,
      ...(firstFailure.failureKind ? { failureKind: firstFailure.failureKind } : {}),
      preflight: preflightSummary,
    };
  }

  // At least one target platform is connected and draft exists & is ready; any remaining
  // check issues stay in preflight summary and are enforced inside PublishConfirmModal.
  return {
    outcome: "awaiting_confirmation",
    preflight: preflightSummary,
  };
}

export type CalendarReconcileResult =
  | { status: "published"; record: PublishHistoryRecordWire; publishedUrl?: string }
  | { status: "confirmed_failed"; record: PublishHistoryRecordWire }
  | {
      status: "blocked";
      reasonCode: "history_corrupt" | "needs_reconcile";
      failureKind: string;
      needsReconcile: true;
      record?: PublishHistoryRecordWire;
      message: string;
    };

/**
 * Fail-closed publish.history reconciliation for executing or needsReconcile runs.
 */
export async function reconcileCalendarScheduleRun(
  ev: CalendarEventWithDraft,
  historyFn?: (params: {
    draft_id?: string;
    platform?: string;
    limit?: number;
  }) => Promise<{ records: PublishHistoryRecordWire[] }>,
): Promise<CalendarReconcileResult> {
  if (!ev.draftId) {
    return {
      status: "blocked",
      reasonCode: "needs_reconcile",
      failureKind: "unknown_outcome",
      needsReconcile: true,
      message: "No draft is bound to reconcile against publish history.",
    };
  }
  const liveTargets = Array.from(
    new Set((ev.platforms ?? []).filter((p) => p === "bluesky" || p === "x")),
  );
  const queryPlatform = liveTargets.length === 1 ? liveTargets[0] : undefined;
  const fetchHistory = historyFn ?? publishHistory;
  let records: PublishHistoryRecordWire[];
  try {
    const res = await fetchHistory({
      draft_id: ev.draftId,
      ...(queryPlatform ? { platform: queryPlatform } : {}),
      limit: MAX_PUBLISH_HISTORY_LIMIT,
    });
    if (!res || !Array.isArray(res.records)) {
      return {
        status: "blocked",
        reasonCode: "needs_reconcile",
        failureKind: "unknown_outcome",
        needsReconcile: true,
        message: "Unexpected publish history response; blocked to avoid duplicate posts.",
      };
    }
    const allowedSet = liveTargets.length > 0 ? new Set<string>(liveTargets) : null;
    records = res.records
      .filter((r) => !allowedSet || allowedSet.has(r.platform))
      .sort((a, b) =>
        a.created_at !== b.created_at
          ? b.created_at.localeCompare(a.created_at)
          : b.record_id.localeCompare(a.record_id),
      );
  } catch (err) {
    const meta = extractErrorMeta(err);
    if (meta.isHistoryCorrupt) {
      return {
        status: "blocked",
        reasonCode: "history_corrupt",
        failureKind: "history_corrupt",
        needsReconcile: true,
        message: "Publish history is corrupted; blocked to avoid duplicate posts.",
      };
    }
    return {
      status: "blocked",
      reasonCode: "needs_reconcile",
      failureKind: "unknown_outcome",
      needsReconcile: true,
      message: `Unable to verify publish history: ${meta.message}`,
    };
  }

  const run = ev.scheduleRun;
  const exact =
    (run?.idempotencyKey
      ? records.find((r) => r.idempotency_key === run.idempotencyKey)
      : undefined) ??
    (run?.recordId ? records.find((r) => r.record_id === run.recordId) : undefined);

  if (exact) {
    if (exact.status === "published") {
      return { status: "published", record: exact, publishedUrl: exact.url };
    }
    if (exact.status === "failed") {
      return { status: "confirmed_failed", record: exact };
    }
    return {
      status: "blocked",
      reasonCode: "needs_reconcile",
      failureKind: "unknown_outcome",
      needsReconcile: true,
      record: exact,
      message:
        exact.status === "sending"
          ? "A publish attempt is still in progress. Check publish history again before retrying."
          : `The previous publish outcome is still uncertain. Verify on ${exact.platform === "x" ? "X" : "Bluesky"} before retrying.`,
    };
  }

  if (records.length >= MAX_PUBLISH_HISTORY_LIMIT) {
    return {
      status: "blocked",
      reasonCode: "needs_reconcile",
      failureKind: "unknown_outcome",
      needsReconcile: true,
      message: "Publish history reached the 200-record lookup limit; blocked to avoid duplicate posts.",
    };
  }

  const targetHint = liveTargets.length === 1 && liveTargets[0] === "x" ? "X" : "Bluesky or X";
  return {
    status: "blocked",
    reasonCode: "needs_reconcile",
    failureKind: "unknown_outcome",
    needsReconcile: true,
    message: `No matching record found in publish history yet. Verify on ${targetHint} before retrying.`,
  };
}

/** True if the event signature matches what was captured when preflight started. */
export function matchesExpectedOccurrence(
  ev: CalendarEventWithDraft | undefined,
  expected: {
    date: string;
    time: string;
    draftId?: string;
    platforms: string[];
    status: string;
  },
): boolean {
  if (!ev) return false;
  if (ev.status !== expected.status) return false;
  if (ev.date !== expected.date) return false;
  if (ev.time !== expected.time) return false;
  if ((ev.draftId ?? "") !== (expected.draftId ?? "")) return false;
  if (normalizePlatformsKey(ev.platforms) !== normalizePlatformsKey(expected.platforms)) return false;
  return true;
}

export interface RunScheduleEventParams {
  ev: CalendarEventWithDraft;
  existingLog?: CalendarScheduleRunLogEntry;
  trigger: CalendarScheduleRunTrigger;
  clock: CalendarSchedulerClock;
  dispatch: (action: WorkbenchAction) => void;
  getLatestEvent: (eventId: string) => CalendarEventWithDraft | undefined;
  preflightDeps?: SchedulePreflightDeps;
}

/**
 * Transitions a single event through `due` -> `awaiting_confirmation` | `failed`.
 * Manual retries/reviews update the existing run record in place (attempts + 1, append manualActions).
 */
export async function executeSchedulePreflightForEvent({
  ev,
  existingLog,
  trigger,
  clock,
  dispatch,
  getLatestEvent,
  preflightDeps,
}: RunScheduleEventParams): Promise<CalendarScheduleRunState | null> {
  const nowIso = clock.nowIso();
  const timeCheck = sanitizeScheduleTime(ev.time, "18:00");
  const dueAtLocal = `${ev.date}T${timeCheck.time}`;
  const occurrenceKey = makeOccurrenceKey(ev);
  const isManual = trigger === "manual_retry" || trigger === "manual_review";
  const expectedOccurrence = {
    date: ev.date,
    time: ev.time,
    draftId: ev.draftId,
    platforms: [...(ev.platforms ?? [])],
    status: ev.status,
  };

  const prevRun = ev.scheduleRun;
  const runId = isManual && prevRun?.runId ? prevRun.runId : makeScheduleRunId(ev.id, nowIso);
  const attempts = isManual ? (prevRun?.attempts ?? existingLog?.attempts ?? 0) + 1 : 1;
  const manualActions = isManual
    ? [
        ...(existingLog?.manualActions ?? []),
        { trigger, at: nowIso },
      ]
    : existingLog?.manualActions;
  const idempotencyKey = prevRun?.idempotencyKey;

  const dueState: CalendarScheduleRunState = {
    state: "due",
    occurrenceKey,
    dueAtLocal,
    updatedAt: nowIso,
    attempts,
    runId,
    ...(idempotencyKey ? { idempotencyKey } : {}),
    ...(timeCheck.normalized && timeCheck.note ? { reason: timeCheck.note } : {}),
  };

  const dueLog: CalendarScheduleRunLogEntry = {
    runId,
    eventId: ev.id,
    eventTitle: ev.title,
    occurrenceKey,
    dueAtLocal,
    trigger: isManual && existingLog ? existingLog.trigger : trigger,
    startedAt: isManual && existingLog ? existingLog.startedAt : nowIso,
    outcome: "due",
    attempts,
    ...(manualActions ? { manualActions } : {}),
    ...(timeCheck.normalized && timeCheck.note ? { reason: timeCheck.note } : {}),
  };

  const isBackground = !isManual;
  dispatch({
    type: "calendar/scheduleUpdate",
    eventId: ev.id,
    runState: dueState,
    logEntry: dueLog,
    expectedOccurrence,
    ...(isBackground ? { markDirty: false } : {}),
  });

  const evaluation = await evaluateSchedulePreflight(ev, preflightDeps);

  // Skip writing stale preflight result if the user edited the event during check.
  const latest = getLatestEvent(ev.id);
  if (!matchesExpectedOccurrence(latest, expectedOccurrence)) {
    return null;
  }

  const finishedIso = clock.nowIso();
  const combinedReason = [
    evaluation.reason,
    timeCheck.normalized ? timeCheck.note : undefined,
  ]
    .filter(Boolean)
    .join(" ");

  const finalState: CalendarScheduleRunState = {
    state: evaluation.outcome,
    occurrenceKey,
    dueAtLocal,
    updatedAt: finishedIso,
    attempts,
    runId,
    ...(idempotencyKey ? { idempotencyKey } : {}),
    ...(evaluation.reasonCode ? { reasonCode: evaluation.reasonCode } : {}),
    ...(combinedReason ? { reason: sanitizeScheduleText(combinedReason) } : {}),
    ...(evaluation.failureKind ? { failureKind: evaluation.failureKind } : {}),
  };

  const finalLog: CalendarScheduleRunLogEntry = {
    ...dueLog,
    finishedAt: finishedIso,
    outcome: evaluation.outcome,
    ...(evaluation.preflight ? { preflight: evaluation.preflight } : {}),
    ...(evaluation.failureKind ? { failureKind: evaluation.failureKind } : {}),
    ...(evaluation.reasonCode ? { reasonCode: evaluation.reasonCode } : {}),
    ...(combinedReason ? { reason: sanitizeScheduleText(combinedReason) } : {}),
  };

  dispatch({
    type: "calendar/scheduleUpdate",
    eventId: ev.id,
    runState: finalState,
    logEntry: finalLog,
    expectedOccurrence,
    ...(isBackground ? { markDirty: false } : {}),
  });

  return finalState;
}

export interface ScanDueEventsParams {
  events: CalendarEventWithDraft[];
  scheduleRuns?: CalendarScheduleRunLogEntry[];
  clock: CalendarSchedulerClock;
  trigger: "on_time" | "startup_catch_up";
  graceMs?: number;
  postImportOnly?: boolean;
  coreAvailable?: boolean;
  dispatch: (action: WorkbenchAction) => void;
  getLatestEvent: (eventId: string) => CalendarEventWithDraft | undefined;
  preflightDeps?: SchedulePreflightDeps;
}

/**
 * Scan calendar events once. Returns the number of events processed.
 */
export async function scanDueCalendarEvents({
  events,
  scheduleRuns = [],
  clock,
  trigger,
  graceMs = SCHEDULE_GRACE_MS,
  postImportOnly = false,
  coreAvailable = true,
  dispatch,
  getLatestEvent,
  preflightDeps,
}: ScanDueEventsParams): Promise<number> {
  const nowMs = clock.nowMs();
  let processed = 0;

  for (const ev of events) {
    if (ev.status !== "scheduled") continue;

    // Already in `due` when core is unavailable: fail closed with preflight_error.
    if (!coreAvailable && ev.scheduleRun?.state === "due") {
      const nowIso = clock.nowIso();
      const prevRun = ev.scheduleRun;
      const existingLog = scheduleRuns.find((r) => r.runId === prevRun.runId);
      dispatch({
        type: "calendar/scheduleUpdate",
        eventId: ev.id,
        runState: {
          ...prevRun,
          state: "failed",
          updatedAt: nowIso,
          reasonCode: "preflight_error",
          reason: "Core service is unavailable. Retry when core is running.",
        },
        logEntry: existingLog
          ? {
              ...existingLog,
              finishedAt: nowIso,
              outcome: "failed",
              reasonCode: "preflight_error",
              reason: "Core service is unavailable. Retry when core is running.",
            }
          : undefined,
        markDirty: false,
      });
      processed += 1;
      continue;
    }

    const occurrenceKey = makeOccurrenceKey(ev);
    // Already handled for this occurrenceKey (automatic trigger runs at most once per occurrence).
    if (ev.scheduleRun?.occurrenceKey === occurrenceKey) continue;
    const existingAutoLog = scheduleRuns.find(
      (r) => r.occurrenceKey === occurrenceKey && r.outcome !== "superseded",
    );
    if (existingAutoLog) continue;

    // Invalid date: fail immediately without treating as 1970-01-01.
    if (!isValidIsoDate(ev.date)) {
      if (postImportOnly) continue;
      const nowIso = clock.nowIso();
      const runId = makeScheduleRunId(ev.id, nowIso);
      const timeCheck = sanitizeScheduleTime(ev.time, "18:00");
      const dueAtLocal = `${ev.date}T${timeCheck.time}`;
      const reason = `Invalid schedule date "${sanitizeScheduleText(ev.date, 40)}".`;
      dispatch({
        type: "calendar/scheduleUpdate",
        eventId: ev.id,
        runState: {
          state: "failed",
          occurrenceKey,
          dueAtLocal,
          updatedAt: nowIso,
          attempts: 1,
          reasonCode: "invalid_date",
          reason,
          runId,
        },
        logEntry: {
          runId,
          eventId: ev.id,
          eventTitle: ev.title,
          occurrenceKey,
          dueAtLocal,
          trigger,
          startedAt: nowIso,
          finishedAt: nowIso,
          outcome: "failed",
          reasonCode: "invalid_date",
          reason,
          attempts: 1,
        },
        markDirty: false,
      });
      processed += 1;
      continue;
    }

    const dueMs = resolveEventDueMs(ev, clock);
    if (dueMs === null || nowMs < dueMs) continue;

    const overdueMs = nowMs - dueMs;
    const isMissed = (trigger === "startup_catch_up" || postImportOnly) && overdueMs > graceMs;

    if (isMissed) {
      const nowIso = clock.nowIso();
      const timeCheck = sanitizeScheduleTime(ev.time, "18:00");
      const dueAtLocal = `${ev.date}T${timeCheck.time}`;
      const runId = makeScheduleRunId(ev.id, nowIso);
      const reason = timeCheck.normalized && timeCheck.note
        ? `Missed while app was closed (past 24h grace window). ${timeCheck.note}`
        : "Missed while app was closed (past 24h grace window).";
      dispatch({
        type: "calendar/scheduleUpdate",
        eventId: ev.id,
        runState: {
          state: "missed",
          occurrenceKey,
          dueAtLocal,
          updatedAt: nowIso,
          attempts: 0,
          reason,
          runId,
        },
        logEntry: {
          runId,
          eventId: ev.id,
          eventTitle: ev.title,
          occurrenceKey,
          dueAtLocal,
          trigger: postImportOnly ? "startup_catch_up" : trigger,
          startedAt: nowIso,
          finishedAt: nowIso,
          outcome: "missed",
          reason,
          attempts: 0,
        },
        markDirty: false,
      });
      processed += 1;
      continue;
    }

    // After backup import, do not run automatic network preflights on the first scan.
    if (postImportOnly) continue;

    // Leave unprocessed events untouched when core is unavailable; retry next scan.
    if (!coreAvailable) continue;

    const latest = getLatestEvent(ev.id);
    if (!latest || latest.status !== "scheduled" || makeOccurrenceKey(latest) !== occurrenceKey) {
      continue;
    }

    await executeSchedulePreflightForEvent({
      ev: latest,
      trigger,
      clock,
      dispatch,
      getLatestEvent,
      preflightDeps,
    });
    processed += 1;
  }

  return processed;
}

// ── Post-import one-shot flag (suppresses auto network preflight on first scan) ──

let postImportScanPending = false;
let postImportReviewNotice = false;

export function markPostImportScanPending(pending = true): void {
  postImportScanPending = pending;
}

export function consumePostImportScanPending(): boolean {
  const val = postImportScanPending;
  postImportScanPending = false;
  return val;
}

export function isPostImportScanPending(): boolean {
  return postImportScanPending;
}

export function setPostImportReviewNotice(visible: boolean): void {
  postImportReviewNotice = visible;
}

export function hasPostImportReviewNotice(): boolean {
  return postImportReviewNotice;
}

export function resetCalendarSchedulerFlagsForTests(): void {
  postImportScanPending = false;
  postImportReviewNotice = false;
}

/** Build the `calendar/scheduleUpdate` action for transitioning an event into `executing` before publish.post. */
export function buildExecutingTransition(params: {
  ev: CalendarEventWithDraft;
  existingLog?: CalendarScheduleRunLogEntry;
  idempotencyKey: string;
  nowIso: string;
}): { runState: CalendarScheduleRunState; logEntry: CalendarScheduleRunLogEntry } {
  const { ev, existingLog, idempotencyKey, nowIso } = params;
  const prevRun = ev.scheduleRun;
  const timeCheck = sanitizeScheduleTime(ev.time, "18:00");
  const dueAtLocal = prevRun?.dueAtLocal ?? `${ev.date}T${timeCheck.time}`;
  const occurrenceKey = prevRun?.occurrenceKey ?? makeOccurrenceKey(ev);
  const runId = prevRun?.runId ?? makeScheduleRunId(ev.id, nowIso);
  const attempts = prevRun ? Math.max(1, prevRun.attempts) : 1;

  const runState: CalendarScheduleRunState = {
    state: "executing",
    occurrenceKey,
    dueAtLocal,
    updatedAt: nowIso,
    attempts,
    runId,
    idempotencyKey,
    ...(prevRun?.recordId ? { recordId: prevRun.recordId } : {}),
    needsReconcile: false,
  };

  const logEntry: CalendarScheduleRunLogEntry = {
    runId,
    eventId: ev.id,
    eventTitle: ev.title,
    occurrenceKey,
    dueAtLocal,
    trigger: existingLog?.trigger ?? "on_time",
    startedAt: existingLog?.startedAt ?? nowIso,
    outcome: "executing",
    attempts,
    ...(existingLog?.preflight ? { preflight: existingLog.preflight } : {}),
    ...(existingLog?.manualActions ? { manualActions: existingLog.manualActions } : {}),
  };

  return { runState, logEntry };
}

/** Build the `calendar/scheduleUpdate` payload after a publish.post failure. */
export function buildPublishErrorTransition(params: {
  ev: CalendarEventWithDraft;
  existingLog?: CalendarScheduleRunLogEntry;
  error: {
    kind?: string;
    message: string;
    recordId?: string;
    idempotencyKey: string;
    isConflict?: boolean;
  };
  nowIso: string;
}): {
  runState: CalendarScheduleRunState;
  logEntry: CalendarScheduleRunLogEntry;
  needsImmediatePersist: boolean;
} {
  const { ev, existingLog, error, nowIso } = params;
  const prevRun = ev.scheduleRun;
  const timeCheck = sanitizeScheduleTime(ev.time, "18:00");
  const dueAtLocal = prevRun?.dueAtLocal ?? `${ev.date}T${timeCheck.time}`;
  const occurrenceKey = prevRun?.occurrenceKey ?? makeOccurrenceKey(ev);
  const runId = prevRun?.runId ?? makeScheduleRunId(ev.id, nowIso);
  const attempts = prevRun ? Math.max(1, prevRun.attempts) : 1;
  const mustReconcile = error.kind === "unknown_outcome" || error.isConflict === true;
  const failureKind = error.isConflict
    ? "idempotency_conflict"
    : error.kind || "publish_failed";
  const reasonCode: ScheduleReasonCode = mustReconcile ? "needs_reconcile" : "publish_failed";
  const reason = error.isConflict
    ? "Idempotency key conflict detected. Check publish history before retrying."
    : mustReconcile
      ? sanitizeScheduleText(error.message) || "Publish outcome is uncertain. Check publish history before retrying."
      : sanitizeScheduleText(error.message) || "Publish failed.";

  const runState: CalendarScheduleRunState = {
    state: "failed",
    occurrenceKey,
    dueAtLocal,
    updatedAt: nowIso,
    attempts,
    runId,
    idempotencyKey: error.idempotencyKey || prevRun?.idempotencyKey,
    ...(error.recordId ?? prevRun?.recordId ? { recordId: error.recordId ?? prevRun?.recordId } : {}),
    failureKind,
    reasonCode,
    reason,
    needsReconcile: mustReconcile,
  };

  const logEntry: CalendarScheduleRunLogEntry = {
    runId,
    eventId: ev.id,
    eventTitle: ev.title,
    occurrenceKey,
    dueAtLocal,
    trigger: existingLog?.trigger ?? "on_time",
    startedAt: existingLog?.startedAt ?? nowIso,
    finishedAt: nowIso,
    outcome: "failed",
    attempts,
    failureKind,
    reasonCode,
    reason,
    ...(existingLog?.preflight ? { preflight: existingLog.preflight } : {}),
    ...(existingLog?.manualActions ? { manualActions: existingLog.manualActions } : {}),
  };

  return { runState, logEntry, needsImmediatePersist: mustReconcile };
}

/** Build the resolved `calendar/scheduleUpdate` payload after a reconcile check. */
export function buildReconcileBlockedTransition(params: {
  ev: CalendarEventWithDraft;
  existingLog?: CalendarScheduleRunLogEntry;
  result: Extract<CalendarReconcileResult, { status: "blocked" }>;
  nowIso: string;
}): { runState: CalendarScheduleRunState; logEntry: CalendarScheduleRunLogEntry } {
  const { ev, existingLog, result, nowIso } = params;
  const prevRun = ev.scheduleRun;
  const timeCheck = sanitizeScheduleTime(ev.time, "18:00");
  const dueAtLocal = prevRun?.dueAtLocal ?? `${ev.date}T${timeCheck.time}`;
  const occurrenceKey = prevRun?.occurrenceKey ?? makeOccurrenceKey(ev);
  const runId = prevRun?.runId ?? makeScheduleRunId(ev.id, nowIso);
  const attempts = prevRun ? Math.max(1, prevRun.attempts) : 1;

  const runState: CalendarScheduleRunState = {
    state: "failed",
    occurrenceKey,
    dueAtLocal,
    updatedAt: nowIso,
    attempts,
    runId,
    ...(prevRun?.idempotencyKey ? { idempotencyKey: prevRun.idempotencyKey } : {}),
    ...(result.record?.record_id ?? prevRun?.recordId
      ? { recordId: result.record?.record_id ?? prevRun?.recordId }
      : {}),
    failureKind: result.failureKind,
    reasonCode: result.reasonCode,
    reason: sanitizeScheduleText(result.message),
    needsReconcile: true,
  };

  const logEntry: CalendarScheduleRunLogEntry = {
    runId,
    eventId: ev.id,
    eventTitle: ev.title,
    occurrenceKey,
    dueAtLocal,
    trigger: existingLog?.trigger ?? "on_time",
    startedAt: existingLog?.startedAt ?? nowIso,
    finishedAt: nowIso,
    outcome: "failed",
    attempts,
    failureKind: result.failureKind,
    reasonCode: result.reasonCode,
    reason: sanitizeScheduleText(result.message),
    ...(existingLog?.preflight ? { preflight: existingLog.preflight } : {}),
    ...(existingLog?.manualActions ? { manualActions: existingLog.manualActions } : {}),
  };

  return { runState, logEntry };
}

/** Build a cleared-for-retry state after publish history confirms a previous attempt failed. */
export function buildReconcileConfirmedFailedTransition(params: {
  ev: CalendarEventWithDraft;
  existingLog?: CalendarScheduleRunLogEntry;
  recordId?: string;
  nowIso: string;
}): { runState: CalendarScheduleRunState; logEntry: CalendarScheduleRunLogEntry } {
  const { ev, existingLog, recordId, nowIso } = params;
  const prevRun = ev.scheduleRun;
  const timeCheck = sanitizeScheduleTime(ev.time, "18:00");
  const dueAtLocal = prevRun?.dueAtLocal ?? `${ev.date}T${timeCheck.time}`;
  const occurrenceKey = prevRun?.occurrenceKey ?? makeOccurrenceKey(ev);
  const runId = prevRun?.runId ?? makeScheduleRunId(ev.id, nowIso);
  const attempts = prevRun ? Math.max(1, prevRun.attempts) : 1;
  const reason = "Publish history confirmed the previous attempt failed. Safe to retry.";

  const runState: CalendarScheduleRunState = {
    state: "failed",
    occurrenceKey,
    dueAtLocal,
    updatedAt: nowIso,
    attempts,
    runId,
    ...(prevRun?.idempotencyKey ? { idempotencyKey: prevRun.idempotencyKey } : {}),
    ...(recordId ?? prevRun?.recordId ? { recordId: recordId ?? prevRun?.recordId } : {}),
    failureKind: "publish_failed",
    reasonCode: "publish_failed",
    reason,
    needsReconcile: false,
  };

  const logEntry: CalendarScheduleRunLogEntry = {
    runId,
    eventId: ev.id,
    eventTitle: ev.title,
    occurrenceKey,
    dueAtLocal,
    trigger: existingLog?.trigger ?? "on_time",
    startedAt: existingLog?.startedAt ?? nowIso,
    finishedAt: nowIso,
    outcome: "failed",
    attempts,
    failureKind: "publish_failed",
    reasonCode: "publish_failed",
    reason,
    ...(existingLog?.preflight ? { preflight: existingLog.preflight } : {}),
    ...(existingLog?.manualActions ? { manualActions: existingLog.manualActions } : {}),
  };

  return { runState, logEntry };
}
