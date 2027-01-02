import type { Campaign, Project } from "../bridge-contract.draft";
import type { DraftListResult, DraftRecordWire } from "../bridge";
import type { CalendarEventWithDraft } from "../components/state/types";
import { isScheduleRunLocked } from "./calendarScheduler";

/**
 * Forward-compatible extension: DraftRecordWire in core/store does not yet
 * persist `project_id`, so cross-project filtering only activates when present.
 */
export type DraftRecordWithOptionalProject = DraftRecordWire & {
  project_id?: string;
};

export interface OrphanReconcileOptions {
  knownDraftIds?: ReadonlySet<string>;
  draftProjectById?: Readonly<Record<string, string>>;
}

export interface OrphanReconcileResult {
  events: CalendarEventWithDraft[];
  removedIds: string[];
  removedEvents: CalendarEventWithDraft[];
  keptLockedOrphanIds: string[];
}

export interface CollectDraftsResult {
  complete: boolean;
  drafts: DraftRecordWithOptionalProject[];
  knownDraftIds: Set<string>;
  draftProjectById: Record<string, string>;
}

export type DerivedPlanStatus = "draft" | "prepared" | "published";

export type SlotDisplayStatusKey =
  | "published"
  | "needs_reconcile"
  | "executing"
  | "failed"
  | "awaiting_confirmation"
  | "missed"
  | "canceled"
  | "scheduled"
  | "draft";

export interface SlotDisplayStatus {
  key: SlotDisplayStatusKey;
  label: string;
  cls: string;
}

/**
 * Resolves a slot's draft strictly by exact `draftId` (never by index, title,
 * day position, or first/current draft fallback).
 */
export function resolveSlotDraft(
  slot: Pick<CalendarEventWithDraft, "draftId" | "projectId">,
  drafts: readonly DraftRecordWithOptionalProject[],
): DraftRecordWithOptionalProject | undefined {
  const draftId = slot.draftId?.trim();
  if (!draftId) return undefined;
  const hit = drafts.find((d) => d.draft_id === draftId);
  if (!hit) return undefined;
  const draftProjectId = hit.project_id?.trim();
  const slotProjectId = slot.projectId?.trim();
  if (draftProjectId && slotProjectId && draftProjectId !== slotProjectId) {
    return undefined;
  }
  return hit;
}

/**
 * Dropdown picker filter only: `status === "succeeded"` and excluding drafts
 * explicitly tagged for a different project. Never used for orphan deletion.
 */
export function eligibleDraftsForSlot(
  slot: Pick<CalendarEventWithDraft, "projectId">,
  drafts: readonly DraftRecordWithOptionalProject[],
): DraftRecordWithOptionalProject[] {
  const slotProjectId = slot.projectId?.trim();
  return drafts.filter((d) => {
    if (d.status !== "succeeded") return false;
    const draftProjectId = d.project_id?.trim();
    if (draftProjectId && slotProjectId && draftProjectId !== slotProjectId) {
      return false;
    }
    return true;
  });
}

/**
 * Exhaustively paginates draft listing across ALL statuses. Fails closed:
 * `complete` is true only when a page ends with no `next_cursor`, no error,
 * no repeated cursor, and without hitting `maxPages`.
 */
export async function collectAllDraftRecords(
  listPage: (params?: { cursor?: string }) => Promise<DraftListResult>,
  maxPages = 100,
): Promise<CollectDraftsResult> {
  const byId = new Map<string, DraftRecordWithOptionalProject>();
  const draftProjectById: Record<string, string> = {};
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    let page: DraftListResult;
    try {
      page = await listPage(cursor ? { cursor } : undefined);
    } catch {
      return {
        complete: false,
        drafts: Array.from(byId.values()),
        knownDraftIds: new Set(byId.keys()),
        draftProjectById,
      };
    }
    if (!page || !Array.isArray(page.drafts)) {
      return {
        complete: false,
        drafts: Array.from(byId.values()),
        knownDraftIds: new Set(byId.keys()),
        draftProjectById,
      };
    }
    for (const raw of page.drafts) {
      const rec = raw as DraftRecordWithOptionalProject;
      if (!rec?.draft_id) continue;
      byId.set(rec.draft_id, rec);
      if (rec.project_id?.trim()) {
        draftProjectById[rec.draft_id] = rec.project_id.trim();
      }
    }
    const nextCursor = page.next_cursor?.trim();
    if (!nextCursor) {
      return {
        complete: true,
        drafts: Array.from(byId.values()),
        knownDraftIds: new Set(byId.keys()),
        draftProjectById,
      };
    }
    if (seenCursors.has(nextCursor)) {
      return {
        complete: false,
        drafts: Array.from(byId.values()),
        knownDraftIds: new Set(byId.keys()),
        draftProjectById,
      };
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return {
    complete: false,
    drafts: Array.from(byId.values()),
    knownDraftIds: new Set(byId.keys()),
    draftProjectById,
  };
}

export function isOrphanSlot(
  ev: CalendarEventWithDraft,
  planIds: ReadonlySet<string>,
  projectIds: ReadonlySet<string>,
  options?: OrphanReconcileOptions,
): boolean {
  const planId = ev.planId?.trim();
  if (planId && !planIds.has(planId)) return true;

  const projectId = ev.projectId?.trim();
  if (projectIds.size > 0 && projectId && !projectIds.has(projectId)) return true;

  const draftId = ev.draftId?.trim();
  if (draftId && options?.knownDraftIds) {
    if (!options.knownDraftIds.has(draftId)) return true;
    const draftProjectId = options.draftProjectById?.[draftId]?.trim();
    if (draftProjectId && projectId && draftProjectId !== projectId) return true;
  }

  return false;
}

/**
 * Deterministically removes unlocked orphan slots without substituting another
 * draft. Locked slots (`executing` / `needsReconcile`) stay in place so active
 * publish reconciliation is never corrupted.
 */
export function reconcileCalendarEvents(
  events: readonly CalendarEventWithDraft[],
  plans: readonly Pick<Campaign, "id">[],
  projects: readonly Pick<Project, "id">[],
  options?: OrphanReconcileOptions,
): OrphanReconcileResult {
  const planIds = new Set(
    plans.filter((p): p is Pick<Campaign, "id"> => Boolean(p && typeof p.id === "string")).map((p) => p.id),
  );
  const projectIds = new Set(
    projects.filter((p): p is Pick<Project, "id"> => Boolean(p && typeof p.id === "string")).map((p) => p.id),
  );
  const nextEvents: CalendarEventWithDraft[] = [];
  const removedIds: string[] = [];
  const removedEvents: CalendarEventWithDraft[] = [];
  const keptLockedOrphanIds: string[] = [];

  for (const ev of events) {
    if (!ev) continue;
    if (!isOrphanSlot(ev, planIds, projectIds, options)) {
      nextEvents.push(ev);
      continue;
    }
    if (isScheduleRunLocked(ev.scheduleRun)) {
      keptLockedOrphanIds.push(ev.id);
      nextEvents.push(ev);
      continue;
    }
    removedIds.push(ev.id);
    removedEvents.push(ev);
  }

  return { events: nextEvents, removedIds, removedEvents, keptLockedOrphanIds };
}

/** Single source of truth for plan status derived from authoritative calendar events. */
export function derivePlanStatus(
  plan: Pick<Campaign, "id">,
  events: readonly Pick<CalendarEventWithDraft, "planId" | "status">[],
): DerivedPlanStatus {
  const slots = events.filter((ev) => ev.planId === plan.id);
  if (slots.length === 0) return "draft";
  if (slots.every((ev) => ev.status === "published")) return "published";
  if (slots.some((ev) => ev.status === "scheduled" || ev.status === "published")) return "prepared";
  return "draft";
}

export function derivePlanStatusBadge(status: string): [string, string] {
  if (status === "published") return ["badge-active", "Published"];
  if (status === "prepared") return ["badge-sky", "Prepared"];
  return ["badge-neutral", "Draft plan"];
}

/** Single source of truth for slot status across Campaigns and Calendar. */
export function deriveSlotDisplayStatus(
  ev: Pick<CalendarEventWithDraft, "status" | "scheduleRun">,
): SlotDisplayStatus {
  if (ev.status === "published") {
    return { key: "published", label: "sent", cls: "badge-active" };
  }
  const run = ev.scheduleRun;
  if (run?.needsReconcile) {
    return { key: "needs_reconcile", label: "Needs check", cls: "badge-amber" };
  }
  if (run?.state === "executing") {
    return { key: "executing", label: "Publishing…", cls: "badge-sky" };
  }
  if (run?.state === "failed") {
    return { key: "failed", label: "Failed", cls: "badge-amber" };
  }
  if (run?.state === "awaiting_confirmation") {
    return { key: "awaiting_confirmation", label: "Due", cls: "badge-amber" };
  }
  if (run?.state === "missed") {
    return { key: "missed", label: "Missed", cls: "badge-amber" };
  }
  if (run?.state === "canceled") {
    return { key: "canceled", label: "Canceled", cls: "badge-neutral" };
  }
  if (ev.status === "scheduled") {
    return { key: "scheduled", label: "scheduled", cls: "badge-sky" };
  }
  return { key: "draft", label: "draft", cls: "badge-neutral" };
}

/**
 * Recomputes `plan.status` (and resets `preparedAt`/`lastAction` when zero slots
 * remain) for the specified planIds.
 */
export function recomputeAffectedPlans(
  plans: Campaign[],
  events: readonly CalendarEventWithDraft[],
  affectedPlanIds: ReadonlySet<string>,
): Campaign[] {
  if (affectedPlanIds.size === 0) return plans;
  let changed = false;
  const next = plans.map((p) => {
    if (!affectedPlanIds.has(p.id)) return p;
    const slots = events.filter((ev) => ev.planId === p.id);
    const status = derivePlanStatus(p, events);
    if (slots.length === 0) {
      if (p.status === "draft" && p.preparedAt === "" && p.lastAction === "Not prepared yet") {
        return p;
      }
      changed = true;
      return { ...p, status: "draft", preparedAt: "", lastAction: "Not prepared yet" };
    }
    if (p.status === status) return p;
    changed = true;
    return { ...p, status };
  });
  return changed ? next : plans;
}
