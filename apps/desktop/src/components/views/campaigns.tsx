/**
 * campaigns.tsx — 批量计划页（原型 renderCampaigns() 默认态的原样移植）
 *
 * 负责：左 286px 计划列表（plan 卡 + section-sub）与右侧五段（计划头卡：名称
 * input / 状态与审批徽章 / plan-facts / plan-stepper；camp-grid 四卡 01 Sources /
 * 02 Planning / 03 Slot grid / 04 Channels；05 Finalise 卡），以及三态。
 * 不负责：样式（campaigns.css.ts）；批量计划的真实写入与发布确认、bridge、
 * 路由与三态机制。
 * 存在理由：原型对 !activePlan() 有显式空分支，骨架保留三态；populated 的 DOM
 * 与类名照搬原型，皮肤级联才一致。
 * 测试契约保留：campaign-shell / campaign-list / campaign-head / plan-stepper /
 * camp-grid / plan-day-row-N / campaigns-skeleton / 空态文案。
 * 数据全部来自 bridge-contract.draft.ts 的 mock（plans、personas.accounts、
 * calendar.events、library、settings），派生函数逐字照原型（L2836-2903）。
 */

import { useEffect, useState } from "react";
import {
  type CalendarEvent,
  type Campaign,
  getLocalTodayParts,
  MOCK_DESTINATIONS,
} from "../../bridge-contract.draft";
import { engineDisplayName, selectActiveEngine, useAvailableEngines } from "../../lib/engines";
import { defaultTitleFromText } from "../../lib/draftSync";
import { buildPlanSlotEvents, planDateList, planTimes } from "../../lib/planSlots";
import {
  collectAllDraftRecords,
  derivePlanStatus,
  derivePlanStatusBadge,
  deriveSlotDisplayStatus,
  eligibleDraftsForSlot,
  resolveSlotDraft,
  type DraftRecordWithOptionalProject,
} from "../../lib/slotReconcile";
import { createInitialWorkbenchData } from "../state/initial";
import { draftList } from "../../bridge";
import { layout, spacing } from "../../tokens";
import { useWorkbenchDataOptional, useWorkbenchDispatchOptional } from "../state/WorkbenchProvider";
import {
  countLiveConnectedChannels,
  isPlatformLiveConnectable,
  isPlatformLiveConnected,
  useBlueskyState,
  useSocialStatusOptional,
  useXState,
  type BlueskyConnectionState,
  type PlatformConnectionState,
  type XConnectionState,
} from "../state/socialStatus";
import type { WorkbenchAction } from "../state/actions";
import type { CalendarEventWithDraft } from "../state/types";
import { navigateTo } from "../navigate";
import { PageStates } from "../ui/PageStates";
import { PublishConfirmModal, type PublishSlotItem } from "../ui/PublishConfirmModal";
import { DarkSelect } from "../ui/DarkSelect";
import { PLATFORM_NAME, PLATFORM_SHORT, UiIcon, PlatformMark } from "../icons";
import { ActionButton, Block, PageFrame, stateFlags, type ViewState } from "./shared";

const ERROR = "Failed to load campaign plans: retry or restart the core";
const STEPS = ["Sources", "Planning", "Slot grid", "Channels", "Finalise"];

function SkeletonCampaigns() {
  return (
    <div data-testid="campaigns-skeleton" style={{ display: "grid", gridTemplateColumns: `${layout.campaignListWidth} 1fr`, gap: spacing.xl }}>
      <div style={{ display: "grid", gap: spacing.sm }}>
        {[0, 1, 2].map((i) => <Block key={i} w="100%" h={72} id={`skeleton-plan-${i}`} />)}
      </div>
      <div style={{ display: "grid", gap: spacing.lg }}>
        <Block w="60%" h={32} id="skeleton-plan-head" />
        <div style={{ display: "flex", gap: spacing.sm }}>{STEPS.map((s) => <Block key={s} w={88} h={24} />)}</div>
        {[0, 1, 2, 3, 4].map((i) => <Block key={i} w="100%" h={44} id={`skeleton-slot-${i}`} />)}
      </div>
    </div>
  );
}
/// 原型 planTotal()：perDay × days。
function planTotal(plan: Campaign): number {
  return Math.max(0, Number(plan.perDay) || 0) * Math.max(0, Number(plan.days) || 0);
}

function planChannelState(
  plan: Campaign,
  pid: string,
  bluesky: BlueskyConnectionState,
  x: XConnectionState,
  accounts?: Record<string, PlatformConnectionState>,
): { label: string; cls: string } {
  if (isPlatformLiveConnected(pid, bluesky, x, accounts)) {
    if (plan.dryRunAt) return { label: "Dry-run OK", cls: "badge-sky" };
    return { label: "Connected", cls: "badge-active" };
  }
  if (pid === "x") {
    if (x.status === "expired") return { label: "Expired", cls: "badge-amber" };
    return { label: x.status === "unreachable" ? "Unreachable" : "Ready to connect", cls: "badge-neutral" };
  }
  if (isPlatformLiveConnectable(pid)) {
    const acct = accounts?.[pid];
    if (acct?.status === "expired") return { label: "Expired", cls: "badge-amber" };
    if (acct?.status === "unreachable" || (pid === "bluesky" && bluesky.status === "unreachable")) {
      return { label: "Unreachable", cls: "badge-neutral" };
    }
    return { label: "Ready to connect", cls: "badge-neutral" };
  }
  return { label: "Coming soon", cls: "badge-soon" };
}

function planSlots(plan: Campaign, events: CalendarEvent[] = []) {
  return events.filter((ev) => ev.planId === plan.id);
}

function planSlotCounts(plan: Campaign, events?: CalendarEvent[]) {
  const slots = planSlots(plan, events);
  return {
    draft: slots.filter((s) => s.status === "draft").length,
    scheduled: slots.filter((s) => s.status === "scheduled").length,
    published: slots.filter((s) => s.status === "published").length,
    total: slots.length,
  };
}

/// 原型 planChannelSummary()。
function planChannelSummary(
  plan: Campaign,
  bluesky: BlueskyConnectionState,
  x: XConnectionState,
  accounts?: Record<string, PlatformConnectionState>,
) {
  const confirmed = (plan.platforms || []).filter((pid) => isPlatformLiveConnected(pid, bluesky, x, accounts)).length;
  return { confirmed, total: (plan.platforms || []).length };
}

/// 原型 planSpanLabel()。
function planSpanLabel(plan: Campaign): string {
  const dates = planDateList(plan);
  const a = dates[0];
  const b = dates[dates.length - 1];
  return a === b ? (a ?? "") : `${a} → ${b}`;
}

/// 原型 approvalBadgeLabel()（L2977）。
function approvalBadgeLabel(auto: boolean): string {
  return auto ? "Auto-approve on" : "Manual approval";
}

export function CampaignsView({ state = "populated" }: { state?: ViewState }) {
  // CV-50：有 Provider 读写 store；无 Provider 降级 MOCK，外观零漂移。
  const store = useWorkbenchDataOptional();
  const dispatch = useWorkbenchDispatchOptional();
  const socialCtx = useSocialStatusOptional();
  const bluesky = useBlueskyState();
  const xState = useXState();
  const emptyFallback = createInitialWorkbenchData();
  const wb = (store ?? emptyFallback) as unknown as typeof emptyFallback;
  const act = (a: WorkbenchAction) => dispatch?.(a);
  const go = (nav: Parameters<typeof navigateTo>[0]) => {
    act({ type: "nav/set", nav });
    navigateTo(nav);
  };
  const { engines } = useAvailableEngines();
  const activeEngine = selectActiveEngine(engines, wb.homeEngineId);
  const plans = store?.plans ?? [];
  const activePlanId = store?.activePlanId ?? "";
  const plan = plans.find((p) => p.id === activePlanId) ?? plans[0] ?? null;
  const per = plan
    ? (wb.personas.find((p) => p.id === plan.personaId) ?? wb.personas[0] ?? null)
    : (wb.personas[0] ?? null);
  const [savedDrafts, setSavedDrafts] = useState<DraftRecordWithOptionalProject[]>([]);
  const [publishSlots, setPublishSlots] = useState<PublishSlotItem[] | null>(null);
  const [dryRunOpen, setDryRunOpen] = useState(false);

  useEffect(() => {
    if (!plan) {
      setSavedDrafts([]);
      return;
    }
    let alive = true;
    collectAllDraftRecords((params) => draftList(params))
      .then((res) => {
        if (!alive) return;
        setSavedDrafts(res.drafts);
        // Fail-closed: only reconcile orphan slots when exhaustive pagination succeeded.
        if (res.complete && dispatch) {
          dispatch({
            type: "calendar/reconcileOrphans",
            knownDraftIds: Array.from(res.knownDraftIds),
            draftProjectById: res.draftProjectById,
          });
        }
      })
      .catch(() => {
        if (alive) setSavedDrafts([]);
      });
    return () => {
      alive = false;
    };
  }, [plan?.id]);

  const createBatchPlan = (options?: {
    name?: string;
    days?: number;
    perDay?: number;
    platforms?: string[];
    source?: string;
  }) => {
    const id = `plan-${Date.now()}`;
    act({
      type: "campaign/create",
      campaign: {
        id,
        name: options?.name ?? "New batch plan",
        kind: "batch",
        startDate: wb.calendar.todayIso || getLocalTodayParts().todayIso,
        days: options?.days ?? 7,
        perDay: options?.perDay ?? 2,
        platforms: options?.platforms ?? [],
        personaId: wb.activePersonaId || "",
        autoApprove: false,
        status: "draft",
        assetIds: [],
        source: options?.source ?? "",
        preparedAt: "",
        dryRunAt: "",
        expanded: false,
        lastAction: "Not prepared yet",
      },
    });
    act({ type: "campaign/setActive", planId: id });
  };

  const renderPlanList = (activeId: string | null) => (
    <aside className="campaign-list od-stack" style={{ "--od-gap": "8px" } as React.CSSProperties} data-testid="campaign-list">
      <div className="od-row" style={{ justifyContent: "space-between" }}>
        <strong style={{ fontSize: "12.5px" }}>Batch plans</strong>
        <button
          type="button"
          className="pill-btn pill-light pill-sm"
          id="planNewBtn"
          data-testid="campNewPlanBtn"
          aria-label="New campaign plan"
          title="New campaign plan"
          onClick={() => createBatchPlan()}
        >
          <UiIcon name="plus" size={12} />
        </button>
      </div>
      {plans.map((p) => {
        const derivedStatus = derivePlanStatus(p, store?.calendar.events ?? []);
        return (
        <button
          type="button"
          key={p.id}
          className={`camp-plan-card${p.id === activeId ? " active" : ""}`}
          data-testid={`campPlan-${p.id}`}
          onClick={() => act({ type: "campaign/setActive", planId: p.id })}
          aria-pressed={p.id === activeId}
          aria-label={`Select plan ${p.name}`}
        >
          <div className="od-row" style={{ justifyContent: "space-between", gap: "6px" }}>
            <strong className="od-truncate" style={{ fontSize: "13px" }}>{p.name}</strong>
            <span className={`badge-pill ${derivedStatus === "published" ? "badge-active" : derivedStatus === "prepared" ? "badge-sky" : "badge-neutral"}`} style={{ fontSize: "10.5px", padding: "1px 6px" }}>
              {derivedStatus === "published" ? "Sent" : derivedStatus === "prepared" ? "Prepared" : "Draft"}
            </span>
          </div>
          <span className="camp-plan-meta">{planTotal(p)} items · {p.days}d · {p.perDay}/day</span>
          <span className="camp-plan-meta">{planSpanLabel(p)}</span>
        </button>
        );
      })}
      <span className="section-sub" style={{ fontSize: "11px" }}>Batch a month of slots ahead of time. Single posts still go through Quick.</span>
    </aside>
  );

  if (!plan) {
    return (
      <PageFrame id="campaigns" title="Campaigns" subtitle="Batch plans · prepare weeks or months of slots, then finalise once">
        <PageStates
          {...stateFlags(state, ERROR)}
          emptyTitle="No campaign plans yet"
          emptyBody="Campaign plans help prepare weeks of scheduled content. Final publishing always requires your confirmation."
          emptyActions={<ActionButton id="plan-new">New campaign plan</ActionButton>}
          skeleton={<SkeletonCampaigns />}
        >
          <div className="campaign-shell" data-testid="campaign-shell">
            {renderPlanList(null)}
            <div className="card od-stack" data-testid="campaigns-empty-state" style={{ alignItems: "flex-start", gap: "12px", padding: "28px" }}>
              <strong style={{ fontSize: "16px" }}>No campaign plans yet</strong>
              <p className="section-sub" style={{ margin: 0 }}>Create a batch plan to prepare weeks of scheduled slots before confirming publish.</p>
              <button
                type="button"
                className="pill-btn pill-dark pill-sm"
                id="planEmptyNewBtn"
                data-testid="campEmptyNewPlanBtn"
                onClick={() =>
                  createBatchPlan({
                    name: "New campaign plan",
                    days: 15,
                    perDay: 3,
                    platforms: ["bluesky"],
                    source: "Studio drafts",
                  })
                }
              >
                <UiIcon name="plus" size={13} /> New campaign plan
              </button>
            </div>
          </div>
        </PageStates>
      </PageFrame>
    );
  }

  const total = planTotal(plan);
  const counts = planSlotCounts(plan, store?.calendar.events);
  const ch = planChannelSummary(plan, bluesky, xState, socialCtx?.accounts);
  const derivedPlanStatus = derivePlanStatus(plan, store?.calendar.events ?? []);
  const statusBadge = derivePlanStatusBadge(derivedPlanStatus);
  const dates = planDateList(plan);
  const visibleDays = plan.expanded ? Math.min(dates.length, 31) : Math.min(dates.length, 5);
  const slotsByDate: Record<string, CalendarEvent[]> = {};
  planSlots(plan, store?.calendar.events).forEach((sl) => {
    (slotsByDate[sl.date] = slotsByDate[sl.date] || []).push(sl);
  });
  const times = planTimes(plan);

  const openCampaignPublish = () => {
    const slots = planSlots(plan, store?.calendar.events) as CalendarEventWithDraft[];
    if (!slots.length) {
      act({
        type: "ui/toast",
        text: "No calendar slots yet. Prepare draft slots first, then bind saved drafts to publish.",
      });
      return;
    }
    const items: PublishSlotItem[] = slots.map((sl) => {
      const bound = resolveSlotDraft(sl, savedDrafts);
      const publishable = bound?.status === "succeeded" ? bound : undefined;
      return {
        slotId: sl.id,
        title: sl.title,
        date: sl.date,
        time: sl.time,
        platforms: sl.platforms?.length ? sl.platforms : [...(plan.platforms || [])],
        draftId: publishable?.draft_id,
        draftText: publishable?.text,
        draftUpdatedAt: publishable?.updated_at,
        mediaArtifacts: publishable?.artifacts?.length ? publishable.artifacts : undefined,
      };
    });
    setPublishSlots(items);
  };
  const runsOnName = engineDisplayName(activeEngine, "No engine configured");
  const personaConnectedCount = countLiveConnectedChannels(bluesky, xState, socialCtx?.accounts);
  const assetChips = (plan.assetIds || []).map((id) => {
    const it = wb.library.find((x) => x.id === id);
    return it ? (
      <span key={id} className="attach-chip">
        <UiIcon name={it.type === "write" ? "edit" : it.type === "picture" ? "image" : "film"} size={11} /> {it.title}
      </span>
    ) : null;
  }).filter((node): node is NonNullable<typeof node> => node !== null);

  const populated = (
    <div className="campaign-shell" data-testid="campaign-shell">
      {renderPlanList(plan.id)}

      <div className="od-stack" style={{ "--od-gap": "14px", minWidth: 0 } as React.CSSProperties}>
        <div className="card od-stack" style={{ "--od-gap": "10px" } as React.CSSProperties} data-testid="campaign-head">
          <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
            <div className="od-cluster" style={{ "--od-gap": "6px" } as React.CSSProperties}>
              <input className="input" id="planNameInput" data-testid="campPlanNameInput" type="text" value={plan.name} aria-label="Plan name" onChange={(e) => { if (e.target.value.trim()) act({ type: "plan/rename", planId: plan.id, name: e.target.value }); }} onBlur={() => act({ type: "ui/toast", text: `Renamed plan "${plan.name}"` })} style={{ fontSize: "15.5px", fontWeight: 700, padding: "4px 9px", minWidth: "240px" }} />
              <span className={`badge-pill ${statusBadge[0]}`}>{statusBadge[1]}</span>
              <span className={`badge-pill ${plan.autoApprove ? "badge-amber" : "badge-active"}`} data-testid="campApprovalBadge" title="Publishing always requires confirmation">
                <UiIcon name={plan.autoApprove ? "bolt" : "lock"} size={10} /> {approvalBadgeLabel(plan.autoApprove)}
              </span>
            </div>
            <div className="od-cluster" style={{ "--od-gap": "6px" } as React.CSSProperties}>
              <label className="pill-btn pill-light pill-sm" style={{ cursor: "pointer" }}>
                Auto-approve <input
                  type="checkbox"
                  data-testid="campAutoApprove"
                  style={{ marginLeft: "6px" }}
                  checked={plan.autoApprove}
                  aria-checked={plan.autoApprove}
                  onChange={(e) => act({ type: "campaign/setAutoApprove", planId: plan.id, value: e.target.checked })}
                />
              </label>
              <button
                type="button"
                className="pill-btn pill-danger pill-sm"
                id="planDeleteBtn"
                data-testid="campDeletePlanBtn"
                aria-label="Delete plan"
                onClick={() => act({ type: "campaign/delete", planId: plan.id })}
              >
                <UiIcon name="trash" size={12} />
              </button>
            </div>
          </div>
          <div className="plan-facts">
            <span><UiIcon name="calendar" size={11} /> {planSpanLabel(plan)}</span>
            <span><UiIcon name="film" size={11} /> {total} items</span>
            <span><UiIcon name="plug" size={11} /> {ch.confirmed}/{ch.total} planned channels confirmed</span>
            <span><UiIcon name="person" size={11} /> {per?.name ?? "No persona"} · {personaConnectedCount} connected</span>
          </div>
          <div className="plan-stepper" data-testid="plan-stepper">
            {([["01", "Sources"], ["02", "Planning"], ["03", "Slots"], ["04", "Channels"], ["05", "Finalise"]] as const).map(([n, l]) => (
              <span key={n} className={`plan-step${n === "03" && counts.total ? " done" : ""}`}>
                <span className="plan-step-num">{n}</span>
                {l}
              </span>
            ))}
          </div>
        </div>

        <div className="camp-grid" data-testid="camp-grid">
          <div className="card od-stack" style={{ "--od-gap": "10px" } as React.CSSProperties}>
            <div className="od-row" style={{ justifyContent: "space-between" }}>
              <strong style={{ fontSize: "13px" }}>01 · Sources &amp; assets</strong>
              <button type="button" className="pill-btn pill-light pill-sm" data-testid="campOpenLibraryBtn" onClick={() => { act({ type: "library/setProjectFilter", projectId: wb.activeProjectId }); go("library"); }}>Library ›</button>
            </div>
            <div className="od-cluster" style={{ "--od-gap": "5px" } as React.CSSProperties}>
              {assetChips.length ? (
                assetChips
              ) : (
                <span className="section-sub" style={{ fontSize: "12px" }}>No assets linked yet — pick from Library.</span>
              )}
            </div>
            <span style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>Runs on {runsOnName}.</span>
          </div>

          <div className="card od-stack" style={{ "--od-gap": "10px" } as React.CSSProperties}>
            <strong style={{ fontSize: "13px" }}>02 · Planning</strong>
            <div className="plan-inputs">
              <label>
                Start
                <input className="input" id="planStartDate" data-testid="campStartDate" type="date" value={plan.startDate} onChange={(e) => { if (e.target.value) act({ type: "campaign/setParams", planId: plan.id, patch: { startDate: e.target.value } }); }} />
              </label>
              <label>
                Days
                <DarkSelect className="select" id="planDays" data-testid="campDays" value={String(plan.days)} onChange={(e) => { const v = Number(e.target.value); if (Number.isFinite(v) && v > 0) act({ type: "campaign/setParams", planId: plan.id, patch: { days: v } }); }}>
                  {[3, 7, 15, 30, 60, 90].map((d) => (
                    <option key={d} value={d}>{d}</option>
                  ))}
                </DarkSelect>
              </label>
              <label>
                Per day
                <DarkSelect className="select" id="planPerDay" data-testid="campPerDay" value={String(plan.perDay)} onChange={(e) => { const v = Number(e.target.value); if (Number.isFinite(v) && v > 0) act({ type: "campaign/setParams", planId: plan.id, patch: { perDay: v } }); }}>
                  {[1, 2, 3, 4, 6].map((d) => (
                    <option key={d} value={d}>{d}</option>
                  ))}
                </DarkSelect>
              </label>
            </div>
            <div className="plan-cadence-line">
              <strong>{plan.perDay}/day × {plan.days} days = {total} items</strong>
              <span>{planSpanLabel(plan)}</span>
            </div>
            <span style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>Cadence expands into the slots below.</span>
          </div>

          <div className="card od-stack plan-grid-card" style={{ "--od-gap": "10px" } as React.CSSProperties}>
            <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "6px" }}>
              <strong style={{ fontSize: "13px" }}>03 · Slot grid ({counts.total ? counts.total : total} items)</strong>
              <div className="od-cluster" style={{ "--od-gap": "5px" } as React.CSSProperties}>
                {counts.total === 0 ? (
                  <span className="badge-pill badge-amber" data-testid="campSlotPreviewBadge">
                    {total} planned · not in Calendar yet
                  </span>
                ) : (
                  <>
                    <span className="badge-pill badge-neutral">{counts.draft} draft</span>
                    <span className="badge-pill badge-sky">{counts.scheduled} scheduled</span>
                    <span className="badge-pill badge-active">{counts.published} sent</span>
                  </>
                )}
                {dates.length > 5 ? (
                  <button type="button" className="pill-btn pill-light pill-sm" id="planExpandBtn" data-testid="campExpandBtn" data-expanded={plan.expanded ? "true" : "false"} onClick={() => act({ type: "campaign/toggleExpand", planId: plan.id })}>
                    {plan.expanded ? "Show less" : `Show all ${dates.length} days`}
                  </button>
                ) : null}
              </div>
            </div>
            <div className="plan-day-list">
              {dates.slice(0, visibleDays).map((iso, di) => {
                const slots = (slotsByDate[iso] || []).slice().sort((a, b) => String(a.time).localeCompare(String(b.time)));
                const slotCount = slots.length || times.length;
                return (
                  <div className="plan-day-row" key={iso} data-testid={`plan-day-row-${di}`}>
                    <div className="plan-day-label">
                      <strong>{iso.slice(5).replace("-", "·")}</strong>
                      <span>{slotCount} slot{slotCount === 1 ? "" : "s"}</span>
                    </div>
                    <div className="plan-day-slots">
                      {slots.length
                        ? slots.map((rawSl) => {
                            const sl = rawSl as CalendarEventWithDraft;
                            const slotStatus = deriveSlotDisplayStatus(sl);
                            const pickerDrafts = eligibleDraftsForSlot(sl, savedDrafts);
                            const boundDraft = resolveSlotDraft(sl, savedDrafts);
                            const selectValue = boundDraft ? boundDraft.draft_id : "";
                            return (
                              <span key={sl.id} className={`plan-slot ${sl.status === "published" ? "sent" : sl.status === "scheduled" ? "sched" : "draft"}`} style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                                {sl.time}
                                <em data-testid={`camp-slot-status-${sl.id}`}>{slotStatus.label}</em>
                                <DarkSelect
                                  aria-label={`Draft for ${sl.title}`}
                                  data-testid={`camp-slot-draft-${sl.id}`}
                                  value={selectValue}
                                  onChange={(e) =>
                                    act({
                                      type: "calendar/bindDraft",
                                      eventId: sl.id,
                                      draftId: e.target.value || undefined,
                                    })
                                  }
                                  style={{ fontSize: 10.5, padding: "1px 4px", maxWidth: 140 }}
                                >
                                  <option value="">No draft bound</option>
                                  {boundDraft && boundDraft.status !== "succeeded" ? (
                                    <option key={boundDraft.draft_id} value={boundDraft.draft_id}>
                                      {defaultTitleFromText(boundDraft.text, boundDraft.one_liner || boundDraft.draft_id).slice(0, 32)} ({boundDraft.status})
                                    </option>
                                  ) : null}
                                  {pickerDrafts.map((d) => (
                                    <option key={d.draft_id} value={d.draft_id}>
                                      {defaultTitleFromText(d.text, d.one_liner || d.draft_id).slice(0, 32)}
                                    </option>
                                  ))}
                                </DarkSelect>
                              </span>
                            );
                          })
                        : times.map((time) => (
                            <span key={time} className="plan-slot ghost">{time}</span>
                          ))}
                    </div>
                  </div>
                );
              })}
            </div>
            {dates.length > visibleDays ? (
              <span className="section-sub" style={{ fontSize: "11.5px" }}>
                + {dates.length - visibleDays} more day{dates.length - visibleDays === 1 ? "" : "s"} collapsed — {dates.length > 31 ? "the grid renders in windows to stay responsive" : `use “Show all ${dates.length} days”`}.
              </span>
            ) : null}
          </div>

          <div className="card od-stack" style={{ "--od-gap": "10px", gridColumn: "1 / -1" } as React.CSSProperties}>
            <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "6px" }}>
              <strong style={{ fontSize: "13px" }}>04 · Channels</strong>
              <div className="od-cluster" style={{ "--od-gap": "5px" } as React.CSSProperties}>
                <span className={`badge-pill ${ch.confirmed === ch.total && ch.total ? "badge-active" : "badge-amber"}`}>{ch.confirmed}/{ch.total} confirmed</span>
                {derivedPlanStatus === "prepared" && !plan.autoApprove ? (
                  <span className="badge-pill badge-amber"><UiIcon name="lock" size={10} /> Needs your confirmation</span>
                ) : null}
              </div>
            </div>
            <div className="plan-channel-grid">
              {(plan.platforms || []).map((pid) => {
                const st = planChannelState(plan, pid, bluesky, xState, socialCtx?.accounts);
                return (
                  <div className="od-row" key={pid} style={{ justifyContent: "space-between", gap: "8px", padding: "5px 8px", border: "1px solid var(--rule-light)", borderRadius: "8px" }}>
                    <div className="od-row" style={{ "--od-gap": "7px", minWidth: 0 } as React.CSSProperties}>
                      <PlatformMark id={pid} size={13} />
                      <span style={{ fontSize: "12.5px" }} className="od-truncate">{PLATFORM_NAME[pid] ?? pid}</span>
                    </div>
                    <div className="od-cluster" style={{ "--od-gap": "4px" } as React.CSSProperties}>
                      <span className={`badge-pill ${st.cls}`}>{st.label}</span>
                      <button type="button" className="pill-btn pill-light pill-sm" style={{ padding: "2px 7px" }} aria-label="Remove channel" data-testid={`campRemoveChannel-${pid}`} onClick={() => act({ type: "campaign/togglePlatform", planId: plan.id, platform: pid })}>×</button>
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="od-cluster" style={{ "--od-gap": "4px" } as React.CSSProperties}>
              {MOCK_DESTINATIONS.filter((p) => !(plan.platforms || []).includes(p.id) && isPlatformLiveConnected(p.id, bluesky, xState, socialCtx?.accounts))
                .slice(0, 6)
                .map((p) => (
                  <button type="button" key={p.id} className="pill-btn pill-light pill-sm" style={{ padding: "3px 8px", fontSize: "11px" }} title={PLATFORM_NAME[p.id] ?? p.id} data-testid={`campAddChannel-${p.id}`} onClick={() => act({ type: "campaign/togglePlatform", planId: plan.id, platform: p.id })}>
                    + <PlatformMark id={p.id} size={10} /> {PLATFORM_SHORT[p.id] ?? p.id}
                  </button>
                ))}
              <button type="button" className="pill-btn pill-outline pill-sm" style={{ padding: "3px 8px", fontSize: "11px" }} data-testid="campConnectMoreBtn" onClick={() => go("persona")}>Connect more ›</button>
            </div>
            <span style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>Connect additional supported channels from Persona. Channels without a shipped adapter are marked Coming soon.</span>
          </div>
        </div>

        <div className="card od-stack" style={{ "--od-gap": "9px", borderColor: derivedPlanStatus === "prepared" ? "var(--sky-selected)" : "var(--rule-light)" } as React.CSSProperties}>
          <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
            <div>
              <strong style={{ fontSize: "13px" }}>05 · Finalise</strong>
              <div style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>
                {total} items · {plan.days} days · {ch.confirmed}/{ch.total} channels · {plan.lastAction}
              </div>
            </div>
            <span className="badge-pill badge-active" title="Publishing always requires confirmation">
              <UiIcon name="lock" size={10} /> {approvalBadgeLabel(false)}
            </span>
          </div>
          <div className="od-cluster" style={{ "--od-gap": "6px" } as React.CSSProperties}>
            <button
              type="button"
              className="pill-btn pill-light pill-sm"
              id="planDryRunBtn"
              data-testid="campDryRunBtn"
              onClick={() => {
                setDryRunOpen((v) => !v);
                act({
                  type: "ui/toast",
                  text: `Dry run preview: ${total} slot(s) across ${plan.days} day(s) — nothing written to Calendar`,
                });
              }}
            >
              Dry run (no writes)
            </button>
            <button
              type="button"
              className="pill-btn pill-light pill-sm"
              id="planPrepareBtn"
              data-testid="campPrepareBtn"
              onClick={() => {
                if (total <= 0) {
                  act({ type: "ui/toast", text: "Set at least 1 day and 1 slot per day before preparing schedule" });
                  return;
                }
                const events = buildPlanSlotEvents(plan, `${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
                act({
                  type: "calendar/writePlanSlots",
                  planId: plan.id,
                  status: "draft",
                  events,
                  preparedAt: "Prepared just now",
                });
                act({ type: "ui/toast", text: `Added ${events.length} draft slot(s) to Calendar` });
              }}
            >
              <UiIcon name="calendar" size={12} /> Prepare schedule
            </button>
            {counts.draft > 0 ? (
              <button
                type="button"
                className="pill-btn pill-sky pill-sm"
                id="planScheduleDraftsBtn"
                data-testid="campScheduleDraftsBtn"
                onClick={() => {
                  const drafts = planSlots(plan, store?.calendar.events).filter((sl) => sl.status === "draft");
                  for (const sl of drafts) {
                    act({
                      type: "calendar/upsertEvent",
                      event: { ...sl, status: "scheduled" },
                      createLibraryAsset: false,
                    });
                  }
                  act({
                    type: "ui/toast",
                    text: `Scheduled ${drafts.length} slot(s) in Calendar`,
                  });
                }}
              >
                <UiIcon name="check" size={12} /> Schedule {counts.draft} draft{counts.draft === 1 ? "" : "s"}
              </button>
            ) : null}
            <button
              type="button"
              className="pill-btn pill-sky pill-sm"
              id="planSaveWorkflowBtn"
              data-testid="campSaveWorkflowBtn"
              disabled={total <= 0}
              title={total <= 0 ? "Add at least one scheduled slot before saving as a workflow" : "Save campaign cadence as a runnable workflow"}
              onClick={() => {
                if (total <= 0) {
                  act({ type: "ui/toast", text: "Cannot save empty campaign as workflow" });
                  return;
                }
                const baseId = `wf-plan-${plan.id}`;
                const exists = (wb.workflows ?? []).some((w) => w.id === baseId);
                const wfId = exists ? `${baseId}-${Date.now()}` : baseId;
                const steps: import("../../bridge-contract.draft").WorkflowStep[] = [
                  {
                    id: `cs-${Date.now()}-1`,
                    kind: "collect",
                    title: "Collect campaign brief",
                    tool: "Local step",
                    provider: "",
                    detail: plan.source ? `Source: ${plan.source}` : `${plan.days} days · ${plan.perDay}/day (${total} slots)`,
                    enabled: true,
                  },
                  {
                    id: `cs-${Date.now()}-2`,
                    kind: "craft",
                    title: `Draft ${plan.name}`,
                    tool: "Draft engine",
                    provider: activeEngine?.engine_id ?? "",
                    detail: `Prepare copy for ${total} slot(s) starting ${plan.startDate}`,
                    enabled: true,
                  },
                  {
                    id: `cs-${Date.now()}-3`,
                    kind: "publish",
                    title: "Distribute",
                    tool: "Pending confirmation",
                    provider: "",
                    detail: "Creates a pending confirmation before publishing",
                    enabled: true,
                  },
                  {
                    id: `cs-${Date.now()}-4`,
                    kind: "evolve",
                    title: "Record run summary",
                    tool: "Local step",
                    provider: "",
                    detail: "Record draft reference and publish status",
                    enabled: true,
                  },
                ];
                const wf: import("../../bridge-contract.draft").Workflow = {
                  id: wfId,
                  name: plan.name,
                  schedule: `${plan.perDay}/day × ${plan.days}d`,
                  platforms: [...(plan.platforms || [])],
                  autoApprove: plan.autoApprove,
                  paused: false,
                  steps,
                  lastRun: "Never",
                  frozenRules: plan.source ? [plan.source] : [],
                  sourceBoardId: "",
                  awaitingApproval: false,
                } as import("../../bridge-contract.draft").Workflow;
                act({ type: "workflow/create", workflow: wf });
                act({ type: "ui/toast", text: `Connected to Workflow: "${plan.name}"` });
                go("workflows");
              }}
            >
              <UiIcon name="workflow" size={12} /> Save as Workflow
            </button>
            <button type="button" className="pill-btn pill-dark pill-sm" id="planPublishBtn" data-testid="campPublishBtn" onClick={openCampaignPublish}><UiIcon name="bolt" size={12} /> Confirm &amp; Publish</button>
          </div>
          <span style={{ fontSize: "11px", color: "var(--ink-subtle)" }}>
            Confirm &amp; Publish always asks you to confirm each slot with a bound draft. {counts.total ? `${counts.total} slot(s) in Calendar.` : ""}
          </span>
          {dryRunOpen ? (
            <div
              className="card-subtle od-stack"
              data-testid="campDryRunPreview"
              style={{ "--od-gap": "4px", fontSize: "12px", marginTop: "6px" } as React.CSSProperties}
            >
              <strong>Preflight preview (no writes made)</strong>
              <div>
                {total} slot(s) planned across {plan.days} day(s) ({plan.perDay}/day) · {plan.platforms.length} destination(s)
              </div>
              <div style={{ color: "var(--ink-muted)" }}>
                Confirmed channels: {ch.confirmed}/{ch.total} · Nothing has been written to Calendar or sent externally.
              </div>
            </div>
          ) : null}
        </div>
      </div>
      {publishSlots ? (
        <PublishConfirmModal
          id="campaignPublishConfirm"
          title={`Confirm & Publish · ${plan.name}`}
          slots={publishSlots}
          onClose={() => setPublishSlots(null)}
          onSlotPublished={(slotId) => {
            act({ type: "calendar/publishEvent", eventId: slotId });
          }}
        />
      ) : null}
    </div>
  );

  return (
    <PageFrame id="campaigns" title="Campaigns" subtitle="Batch plans · prepare weeks or months of slots, then finalise once">
      <PageStates
        {...stateFlags(state, ERROR)}
        emptyTitle="No campaign plans yet"
        emptyBody="Campaign plans help prepare weeks of scheduled content. Final publishing always requires your confirmation."
        emptyActions={<ActionButton id="plan-new">New campaign plan</ActionButton>}
        skeleton={<SkeletonCampaigns />}
      >
        {populated}
      </PageStates>
    </PageFrame>
  );
}
