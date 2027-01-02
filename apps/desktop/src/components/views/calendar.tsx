/**
 * calendar.tsx — Calendar 页（原型 renderCalendar() 默认态的原样移植）
 *
 * 负责：Distribution plans 计划条（两条 plan 行）、三张 KPI、视图/筛选控件行、
 * month 视图 7 列日历格（含 Today 高亮与事件 chip：时间 / 平台标 / 标题 /
 * 悬停操作行），以及三态。
 * 不负责：样式（calendar.css.ts）；week / agenda 视图、真实排期写入与 bridge；
 * 三态机制、路由与外壳。
 * 存在理由：日历格是排期的空间坐标，DOM 与类名照搬原型，皮肤级联才一致。
 * 测试契约保留：cal-plan-strip / cal-kpi-strip / cal-month-grid / cal-event-1 /
 * calendar-skeleton / 空态文案；触发器：calNewPostBtn（calendarDialog）。
 * 数据全部来自 bridge-contract.draft.ts 的 mock（日历事件 + 两条 plan）。
 */

import { useEffect, useRef, useState } from "react";
import { MOCK_DESTINATIONS, type Campaign, type CalendarEvent } from "../../bridge-contract.draft";
import { createInitialWorkbenchData, createInitialWorkbenchUi } from "../state/initial";
import {
  MARKETING_CALENDAR_DEFAULT_SELECTION,
  MARKETING_CALENDAR_STORAGE_KEY,
  type MarketingCalendarEventDto,
  type MarketingCalendarListResult,
} from "../../bridge-contract.draft";
import { callBridge } from "../../bridge";
import { parseSelection } from "../../marketingCalendarSelection";
import {
  useWorkbenchDataOptional,
  useWorkbenchDispatchOptional,
} from "../state/WorkbenchProvider";
import {
  isPlatformLiveConnectable,
  isPlatformLiveConnected,
  useBlueskyState,
  useSocialStatusOptional,
  useXState,
  type BlueskyConnectionState,
  type PlatformConnectionState,
  type XConnectionState,
} from "../state/socialStatus";
import { persistWorkbenchNow } from "../state/localSave";
import { workbenchReducer } from "../state/reducer";
import type { WorkbenchAction } from "../state/actions";
import type {
  CalendarEventWithDraft,
  CalendarScheduleRunLogEntry,
  WorkbenchData,
} from "../state/types";
import {
  buildExecutingTransition,
  buildPublishErrorTransition,
  buildReconcileBlockedTransition,
  buildReconcileConfirmedFailedTransition,
  createDefaultSchedulerClock,
  executeSchedulePreflightForEvent,
  formatScheduleRunBadge,
  hasPostImportReviewNotice,
  isScheduleRunLocked,
  makeScheduleIdempotencyKey,
  reconcileCalendarScheduleRun,
  setPostImportReviewNotice,
} from "../../lib/calendarScheduler";
import { PageStates } from "../ui/PageStates";
import { PublishConfirmModal, type PublishErrorInfo, type PublishSlotItem } from "../ui/PublishConfirmModal";
import { DarkSelect } from "../ui/DarkSelect";
import { DialogTrigger } from "../dialogs/Trigger";
import { PLATFORM_NAME, PlatformMark, UiIcon } from "../icons";
import { navigateTo, navigateWithStore } from "../navigate";
import { buildPlanSlotEvents, planDateList } from "../../lib/planSlots";
import { derivePlanStatus, derivePlanStatusBadge } from "../../lib/slotReconcile";
import { ActionButton, Block, PageFrame, stateFlags, type ViewState } from "./shared";

const ERROR = "Failed to load calendar data: make sure crevv-core is running";

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const WEEK_DAY_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/// 原型 planTotal() / planSpanLabel() / planChannelSummary()。
const planTotal = (plan: Campaign) => Math.max(0, Number(plan.perDay) || 0) * Math.max(0, Number(plan.days) || 0);

function planSpanLabel(plan: Campaign): string {
  const dates = planDateList(plan);
  const a = dates[0];
  const b = dates[dates.length - 1];
  return a === b ? a : `${a} → ${b}`;
}

function planChannelSummary(
  plan: Campaign,
  bluesky: BlueskyConnectionState,
  x: XConnectionState,
  accounts?: Record<string, PlatformConnectionState>,
): { confirmed: number; total: number } {
  const confirmed = (plan.platforms || []).filter((pid) => isPlatformLiveConnected(pid, bluesky, x, accounts)).length;
  return { confirmed, total: (plan.platforms || []).length };
}

/// 原型 formatDisplayTime()：默认 24 小时制。
function formatDisplayTime(timeStr: string): string {
  if (!timeStr) return "";
  const m = String(timeStr).trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return String(timeStr);
  return `${String(Number(m[1])).padStart(2, "0")}:${m[2]}`;
}

/// CV-75 C09：原型 addDaysIso()（+1d 与 week 翻周共用，跨月/跨年 ISO 合法）。
function addDaysIso(iso: string, days: number): string {
  const [y, m, d] = String(iso || "").split("-").map(Number);
  const dt = new Date(y || 1970, (m || 1) - 1, (d || 1) + Number(days || 0));
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
}

/// CV-75 C02：week 视图 7 列（Mon–Sun，首日 = anchor 所在周周一）。
function getDynamicWeekDates(anchorIso: string): string[] {
  const parts = String(anchorIso || "").split("-").map(Number);
  const base = new Date(parts[0] || 1970, (parts[1] || 1) - 1, parts[2] || 1);
  const start = new Date(base);
  const offset = (base.getDay() + 6) % 7;
  start.setDate(base.getDate() - offset);
  return Array.from({ length: 7 }, (_, i) => {
    const d = new Date(start);
    d.setDate(start.getDate() + i);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  });
}

/// 原型 buildCalendarKpiHtml()：三张状态卡。
function KpiStrip({ events, statusFilter, onFilter }: { events: CalendarEvent[]; statusFilter: string; onFilter?: (key: string) => void }) {
  const cnt = (st: string) => events.filter((e) => e.status === st).length;
  const cards: Array<{ key: string; label: string; value: number; badgeCls: string; badge: string }> = [
    { key: "scheduled", label: "Scheduled Queue", value: cnt("scheduled"), badgeCls: "badge-sky", badge: statusFilter === "scheduled" ? "Filtered" : "Upcoming" },
    { key: "published", label: "Published Live", value: cnt("published"), badgeCls: "badge-active", badge: statusFilter === "published" ? "Filtered" : "Analytics Synced" },
    { key: "draft", label: "Draft Slots", value: cnt("draft"), badgeCls: "badge-neutral", badge: statusFilter === "draft" ? "Filtered" : "Drag to move" },
  ];
  return (
    <>
      {cards.map((c) => (
        <button type="button" key={c.key} data-testid={`calKpi-${c.key}`} className={`card cal-kpi-btn od-row${statusFilter === c.key ? " active" : ""}`} style={{ justifyContent: "space-between", padding: "12px 16px" }} onClick={() => onFilter?.(c.key)}>
          <div>
            <div style={{ fontSize: "11.5px", color: "var(--ink-muted)", fontWeight: 600 }}>{c.label}</div>
            <strong style={{ fontSize: "20px" }}>{c.value}</strong>
          </div>
          <span className={`badge-pill ${c.badgeCls}`}>{c.badge}</span>
        </button>
      ))}
    </>
  );
}

function scheduleBadgeClass(ev: CalendarEventWithDraft): string {
  const run = ev.scheduleRun;
  if (!run) return "badge-neutral";
  if (run.needsReconcile) return "badge-amber";
  if (run.state === "awaiting_confirmation") return "badge-amber";
  if (run.state === "executing") return "badge-sky";
  if (run.state === "failed" || run.state === "missed") return "badge-danger";
  if (run.state === "succeeded") return "badge-active";
  return "badge-neutral";
}

function scheduleRunFilterKey(ev: CalendarEventWithDraft): "awaiting" | "failed" | "missed" | "needs_check" | null {
  const run = ev.scheduleRun;
  if (!run || ev.status === "published") return null;
  if (run.state === "executing" || run.needsReconcile) return "needs_check";
  if (run.state === "awaiting_confirmation") return "awaiting";
  if (run.state === "failed") return "failed";
  if (run.state === "missed") return "missed";
  return null;
}

/// 原型 month 视图的事件 chip。
function EventChip({
  ev,
  testid,
  onOpen,
  onPublish,
  onMove,
  onStudio,
  onCopy,
  onDragDay,
  onReconcile,
  onRetry,
  onReviewNow,
  onDismiss,
}: {
  ev: CalendarEventWithDraft;
  testid: string;
  onOpen?: () => void;
  onPublish?: () => void;
  onMove?: () => void;
  onStudio?: () => void;
  onCopy?: () => void;
  onDragDay?: (iso: string) => void;
  onReconcile?: () => void;
  onRetry?: () => void;
  onReviewNow?: () => void;
  onDismiss?: () => void;
}) {
  const published = ev.status === "published";
  const run = ev.scheduleRun;
  const runBadge = !published ? formatScheduleRunBadge(run) : null;
  const locked = isScheduleRunLocked(run);
  return (
    <div
      className={`cal-ev-chip ${ev.status}`}
      draggable={!locked}
      data-testid={testid}
      data-cal-drag-ev={ev.id}
      onClick={onOpen}
      onDragStart={(e) => {
        if (locked) {
          e.preventDefault();
          return;
        }
        e.dataTransfer.setData("text/plain", ev.id);
        e.dataTransfer.effectAllowed = "move";
      }}
      onDragEnd={(e) => {
        if (locked) return;
        const iso = e.dataTransfer.getData("application/x-crevv-calendar-date");
        if (iso && iso !== ev.date) onDragDay?.(iso);
      }}
    >
      <div className="od-row" style={{ justifyContent: "space-between", gap: "4px", width: "100%" }}>
        <span style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontFamily: "var(--font-mono)", fontSize: "10px" }}>
          <span className="dot-status" style={{ background: published ? "rgba(255,255,255,0.38)" : "var(--sky-accent)" }}></span>
          {formatDisplayTime(ev.time)}
        </span>
        <span className="od-cluster" style={{ "--od-gap": "2px" } as React.CSSProperties}>
          {(ev.platforms || []).slice(0, 2).map((pid) => (
            <PlatformMark key={pid} id={pid} size={8} />
          ))}
        </span>
      </div>
      <button type="button" className="od-truncate" data-testid={`${testid}-title`} style={{ width: "100%", textAlign: "left", fontWeight: 700 }} onClick={(e) => { e.stopPropagation(); onOpen?.(); }}>
        {ev.title}
      </button>
      {runBadge ? (
        <span
          className={`badge-pill ${scheduleBadgeClass(ev)}`}
          data-testid={`${testid}-schedule-badge`}
          title={run?.reason || runBadge}
          style={{ fontSize: "9.5px", padding: "1px 5px", alignSelf: "flex-start" }}
        >
          {runBadge}
        </span>
      ) : null}
      <div className="cal-chip-actions">
        {published ? (
          <span style={{ fontSize: "10.5px", opacity: 0.75 }}>Live</span>
        ) : locked ? (
          <button type="button" style={{ fontSize: "10px", fontWeight: 700, textDecoration: "underline" }} data-testid={`${testid}-check-history`} onClick={(e) => { e.stopPropagation(); onReconcile?.(); }}>
            Check publish history
          </button>
        ) : run?.state === "awaiting_confirmation" ? (
          <button type="button" style={{ fontSize: "10px", fontWeight: 700, textDecoration: "underline" }} data-testid={`${testid}-publish`} onClick={(e) => { e.stopPropagation(); onPublish?.(); }}>
            Review &amp; Publish
          </button>
        ) : run?.state === "failed" ? (
          <button type="button" style={{ fontSize: "10px", fontWeight: 700, textDecoration: "underline" }} data-testid={`${testid}-retry`} onClick={(e) => { e.stopPropagation(); onRetry?.(); }}>
            Retry
          </button>
        ) : run?.state === "missed" ? (
          <>
            <button type="button" style={{ fontSize: "10px", fontWeight: 700, textDecoration: "underline" }} data-testid={`${testid}-review-now`} onClick={(e) => { e.stopPropagation(); onReviewNow?.(); }}>
              Review now
            </button>
            <button type="button" style={{ fontSize: "10px", fontWeight: 700 }} data-testid={`${testid}-dismiss`} onClick={(e) => { e.stopPropagation(); onDismiss?.(); }}>
              Dismiss
            </button>
          </>
        ) : (
          <button type="button" style={{ fontSize: "10.5px", fontWeight: 700, textDecoration: "underline" }} data-testid={`${testid}-publish`} onClick={(e) => { e.stopPropagation(); onPublish?.(); }}>
            Publish
          </button>
        )}
        <button type="button" style={{ fontSize: "10.5px", fontWeight: 700 }} title="Move +1 day" data-testid={`${testid}-move`} onClick={(e) => { e.stopPropagation(); onMove?.(); }}>+1d</button>
        <button type="button" style={{ fontSize: "10.5px", fontWeight: 700 }} data-testid={`${testid}-copy`} title="Copy event" onClick={(e) => { e.stopPropagation(); onCopy?.(); }}>Copy</button>
        <button type="button" style={{ fontSize: "10.5px", fontWeight: 700 }} data-testid={`${testid}-studio`} onClick={(e) => { e.stopPropagation(); onStudio?.(); }}>Studio ›</button>
      </div>
    </div>
  );
}

function SkeletonCalendar() {
  return (
    <div data-testid="calendar-skeleton" className="od-stack" style={{ gap: 14 }}>
      <Block w="100%" h={28} id="skeleton-cal-plan" />
      <div className="cal-kpi-strip" data-testid="skeleton-cal-kpis">
        {[0, 1, 2].map((i) => (
          <Block key={i} w="100%" h={56} />
        ))}
      </div>
      <div className="od-row" style={{ gap: 8 }}>
        <Block w={100} h={24} />
        <Block w={100} h={24} />
        <Block w={140} h={24} />
      </div>
      <div data-testid="skeleton-cal-grid" className="cal-grid">
        {Array.from({ length: 35 }, (_, i) => (
          <div key={i} className="cal-cell" />
        ))}
      </div>
    </div>
  );
}

export function CalendarView({ state = "populated" }: { state?: ViewState }) {
  // CV-50：有 Provider 读写 store；无 Provider 降级 MOCK，外观零漂移。
  // CV-58 营销标记热区（marksByDate / bridge_marketing_calendar_list / 地区多选）本卡不改。
  const store = useWorkbenchDataOptional();
  const dispatch = useWorkbenchDispatchOptional();
  const socialCtx = useSocialStatusOptional();
  const bluesky = useBlueskyState();
  const xState = useXState();
  const emptyFallback = createInitialWorkbenchData();
  const wb = (store ?? emptyFallback) as unknown as typeof emptyFallback;
  const dataRef = useRef<WorkbenchData>(wb as unknown as WorkbenchData);
  dataRef.current = wb as unknown as WorkbenchData;
  const act = (a: WorkbenchAction) => dispatch?.(a);
  const cal = wb.calendar;
  const scheduleRuns: CalendarScheduleRunLogEntry[] = Array.isArray(cal.scheduleRuns)
    ? cal.scheduleRuns
    : [];
  const plans = store?.plans ?? [];
  const stamp = () => Date.now().toString(36);
  const [publishEventTarget, setPublishEventTarget] = useState<CalendarEventWithDraft | null>(null);
  const [publishPlanSlots, setPublishPlanSlots] = useState<PublishSlotItem[] | null>(null);
  const [scheduleFilter, setScheduleFilter] = useState<"all" | "awaiting" | "failed" | "missed" | "needs_check">("all");
  const [activityOpen, setActivityOpen] = useState(false);
  const [dragOverIso, setDragOverIso] = useState<string | null>(null);
  const [importPromptVisible, setImportPromptVisible] = useState(() => hasPostImportReviewNotice());

  const applyAndPersist = async (action: WorkbenchAction): Promise<{ ok: boolean; error?: string }> => {
    const nextStore = workbenchReducer(
      {
        data: dataRef.current,
        ui: createInitialWorkbenchUi(),
        past: [],
        future: [],
        dirty: false,
        hydrated: true,
      },
      action,
    );
    dataRef.current = nextStore.data;
    act(action);
    return persistWorkbenchNow(nextStore.data);
  };

  const handleReconcileEvent = async (ev: CalendarEventWithDraft) => {
    const result = await reconcileCalendarScheduleRun(ev);
    const nowIso = new Date().toISOString();
    const existingLog = ev.scheduleRun
      ? scheduleRuns.find((r) => r.runId === ev.scheduleRun?.runId)
      : undefined;
    if (result.status === "published") {
      await applyAndPersist({
        type: "calendar/scheduleMarkPublished",
        eventId: ev.id,
        nowIso,
        publishedUrl: result.publishedUrl,
        recordId: result.record.record_id,
        idempotencyKey: result.record.idempotency_key,
      });
      act({ type: "ui/toast", text: `Verified "${ev.title}" is already published on ${result.record.platform === "x" ? "X" : "Bluesky"}.` });
      return;
    }
    if (result.status === "confirmed_failed") {
      const cleared = buildReconcileConfirmedFailedTransition({
        ev,
        existingLog,
        recordId: result.record.record_id,
        nowIso,
      });
      await applyAndPersist({
        type: "calendar/scheduleUpdate",
        eventId: ev.id,
        runState: cleared.runState,
        logEntry: cleared.logEntry,
      });
      act({ type: "ui/toast", text: `Confirmed previous attempt failed for "${ev.title}". You can retry now.` });
      return;
    }
    const blocked = buildReconcileBlockedTransition({
      ev,
      existingLog,
      result,
      nowIso,
    });
    await applyAndPersist({
      type: "calendar/scheduleUpdate",
      eventId: ev.id,
      runState: blocked.runState,
      logEntry: blocked.logEntry,
    });
    act({ type: "ui/toast", text: result.message });
  };

  const handleRetryOrReview = async (ev: CalendarEventWithDraft, trigger: "manual_retry" | "manual_review") => {
    if (isScheduleRunLocked(ev.scheduleRun)) {
      await handleReconcileEvent(ev);
      return;
    }
    const existingLog = ev.scheduleRun
      ? scheduleRuns.find((r) => r.runId === ev.scheduleRun?.runId)
      : undefined;
    await executeSchedulePreflightForEvent({
      ev,
      existingLog,
      trigger,
      clock: createDefaultSchedulerClock(),
      dispatch: act,
      getLatestEvent: (eventId) => dataRef.current.calendar.events.find((x) => x.id === eventId),
    });
  };

  const handleCancelScheduleRun = (ev: CalendarEventWithDraft) => {
    if (isScheduleRunLocked(ev.scheduleRun)) {
      act({ type: "ui/toast", text: "Check publish history before canceling this run." });
      return;
    }
    act({ type: "calendar/scheduleCancel", eventId: ev.id, nowIso: new Date().toISOString() });
    act({ type: "ui/toast", text: `Canceled schedule run for "${ev.title}".` });
  };

  const openPublishModalForEvent = (ev: CalendarEventWithDraft) => {
    if (!ev.scheduleRun?.idempotencyKey) {
      const idempotencyKey = makeScheduleIdempotencyKey(ev.id);
      const nextEv: CalendarEventWithDraft = {
        ...ev,
        scheduleRun: ev.scheduleRun
          ? { ...ev.scheduleRun, idempotencyKey }
          : {
              state: "awaiting_confirmation",
              occurrenceKey: `${ev.id}|${ev.date}T${ev.time}|${ev.draftId ?? ""}`,
              dueAtLocal: `${ev.date}T${ev.time}`,
              updatedAt: new Date().toISOString(),
              attempts: 1,
              runId: `srun-${ev.id}-${stamp()}`,
              idempotencyKey,
            },
      };
      setPublishEventTarget(nextEv);
      return;
    }
    setPublishEventTarget(ev);
  };

  const openPlanPublish = (plan: Campaign) => {
    const slots = cal.events.filter((ev) => ev.planId === plan.id) as CalendarEventWithDraft[];
    const lockedSlots = slots.filter((sl) => isScheduleRunLocked(sl.scheduleRun));
    const eligibleSlots = slots.filter((sl) => !isScheduleRunLocked(sl.scheduleRun));
    if (lockedSlots.length > 0) {
      act({
        type: "ui/toast",
        text: `Skipped ${lockedSlots.length} slot(s) that are publishing or need a publish history check. Check them individually first.`,
      });
    }
    const hasPublishable = eligibleSlots.some(
      (sl) => sl.draftId && (sl.platforms ?? []).some((p) => isPlatformLiveConnectable(p)),
    );
    if (!hasPublishable) {
      if (lockedSlots.length === 0) {
        act({
          type: "ui/toast",
          text: "Not yet published — bind saved drafts in Campaigns or open in Studio to publish.",
        });
      }
      return;
    }
    setPublishPlanSlots(
      eligibleSlots.map((sl) => ({
        slotId: sl.id,
        title: sl.title,
        date: sl.date,
        time: sl.time,
        platforms: sl.platforms?.length ? sl.platforms : [...(plan.platforms || [])],
        draftId: sl.draftId,
      })),
    );
  };
  const scopedEvents = cal.events.filter((ev) => {
    const perOk = (cal.personaFilter ?? "all") === "all" || ev.personaId === cal.personaFilter;
    const platOk = !cal.platformFilter || cal.platformFilter === "all" || (ev.platforms || []).includes(cal.platformFilter);
    const q = (cal.searchQuery ?? "").trim().toLowerCase();
    const qOk = !q || `${ev.title} ${ev.body} ${(ev.hashtags || []).join(" ")}`.toLowerCase().includes(q);
    return perOk && platOk && qOk;
  });
  const statusFilteredEvents = cal.statusFilter && cal.statusFilter !== "all" ? scopedEvents.filter((ev) => ev.status === cal.statusFilter) : scopedEvents;
  const filteredEvents =
    scheduleFilter === "all"
      ? statusFilteredEvents
      : statusFilteredEvents.filter((ev) => scheduleRunFilterKey(ev as CalendarEventWithDraft) === scheduleFilter);

  const runCounts = {
    awaiting: cal.events.filter((ev) => scheduleRunFilterKey(ev as CalendarEventWithDraft) === "awaiting").length,
    failed: cal.events.filter((ev) => scheduleRunFilterKey(ev as CalendarEventWithDraft) === "failed").length,
    missed: cal.events.filter((ev) => scheduleRunFilterKey(ev as CalendarEventWithDraft) === "missed").length,
    needs_check: cal.events.filter((ev) => scheduleRunFilterKey(ev as CalendarEventWithDraft) === "needs_check").length,
  };
  const hasAnyRunAttention =
    runCounts.awaiting > 0 || runCounts.failed > 0 || runCounts.missed > 0 || runCounts.needs_check > 0;
  const sortedScheduleRuns = [...scheduleRuns].sort((a, b) =>
    a.startedAt !== b.startedAt ? b.startedAt.localeCompare(a.startedAt) : b.runId.localeCompare(a.runId),
  );

  // CV-58: read the persisted region selection and fetch marketing marks
  // read-only. A malformed stored value falls back to the default selection
  // before the request; a failed bridge call leaves the page unchanged.
  const [marketingEvents, setMarketingEvents] = useState<MarketingCalendarEventDto[]>([]);
  useEffect(() => {
    let alive = true;
    const stored =
      typeof localStorage !== "undefined"
        ? localStorage.getItem(MARKETING_CALENDAR_STORAGE_KEY)
        : null;
    const selection =
      stored && parseSelection(stored) ? stored : MARKETING_CALENDAR_DEFAULT_SELECTION;
    callBridge("bridge_marketing_calendar_list", {
      params: { year: cal.year, selection },
    })
      .then((response) => {
        if (!alive) return;
        const result = response as MarketingCalendarListResult;
        setMarketingEvents(result && Array.isArray(result.events) ? result.events : []);
      })
      .catch(() => {
        if (alive) setMarketingEvents([]);
      });
    return () => {
      alive = false;
    };
  }, [cal.year]);
  const marksByDate = new Map<string, MarketingCalendarEventDto[]>();
  for (const event of marketingEvents) {
    const bucket = marksByDate.get(event.date);
    if (bucket) bucket.push(event);
    else marksByDate.set(event.date, [event]);
  }

  // 原型 month 视图：首日偏移 + 每日格（含 Today 高亮与按时间排序的事件 chip）。
  const firstDay = new Date(cal.year, cal.month, 1).getDay();
  const daysInMonth = new Date(cal.year, cal.month + 1, 0).getDate();
  const cells: Array<{ iso: string; day: number; wdIdx: number; dayEvs: CalendarEvent[] } | null> = [];
  for (let i = 0; i < firstDay; i++) cells.push(null);
  for (let d = 1; d <= daysInMonth; d++) {
    const iso = `${cal.year}-${String(cal.month + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    const wdIdx = (firstDay + d - 1) % 7;
    const dayEvs = filteredEvents
      .filter((e) => e.date === iso)
      .sort((a, b) => String(a.time || "").localeCompare(String(b.time || "")));
    cells.push({ iso, day: d, wdIdx, dayEvs });
  }

  // ── CV-75 C02/C06/C09 视图层处理器（全部只写共享 store，零网络） ────────────
  const weekDates = getDynamicWeekDates(cal.focusedDate || cal.todayIso);
  const monthPrefix = `${cal.year}-${String(cal.month + 1).padStart(2, "0")}`;
  const agendaList = (cal.agendaScope === "all"
    ? filteredEvents
    : filteredEvents.filter((ev) => String(ev.date || "").startsWith(monthPrefix))
  ).slice().sort((a, b) => `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`));

  /// C02：header 文案按视图切换（原型 renderCalendar）。
  const headerLabel =
    cal.viewMode === "week" ? `Week of ${weekDates[0]}`
    : cal.viewMode === "agenda" && cal.agendaScope === "all" ? "All Scheduled & Published"
    : `${MONTH_NAMES[cal.month]} ${cal.year}`;

  /// Write draft slots for a plan. Never fabricates "published" status without a real publish.
  const writePlanSlots = (plan: Campaign, status: "draft") => {
    const events = buildPlanSlotEvents(plan, stamp());
    act({ type: "calendar/writePlanSlots", planId: plan.id, status, events, preparedAt: "Prepared just now" });
  };

  /// Only open real publish modal when bound to a saved draft and targeting Bluesky.
  /// Always reconcile via publish.history first when executing or needsReconcile is set.
  const onPublish = (rawEv: CalendarEvent) => {
    const ev = rawEv as CalendarEventWithDraft;
    if (isScheduleRunLocked(ev.scheduleRun)) {
      void handleReconcileEvent(ev);
      return;
    }
    if (ev.draftId && (ev.platforms ?? []).some((p) => isPlatformLiveConnectable(p))) {
      openPublishModalForEvent(ev);
      return;
    }
    act({
      type: "ui/toast",
      text: "Not yet published — open in Studio to save a draft and publish to Bluesky or X.",
    });
  };
  /// C09：+1d 写回 date+1（跨月/跨年合法）+ 原型 toast。
  const onMove = (ev: CalendarEvent) => {
    const iso = addDaysIso(ev.date, 1);
    act({ type: "calendar/moveEvent", eventId: ev.id, date: iso });
    act({ type: "ui/toast", text: `Moved "${ev.title}" to ${iso}` });
  };
  /// C09：Studio › 断线修补（不再开 calendarDialog；原型 :8952-8970）。
  const onStudio = (rawEv: CalendarEvent) => {
    const ev = rawEv as CalendarEventWithDraft;
    const targetProjectExists = Boolean(ev.projectId && wb.projects.some((p) => p.id === ev.projectId));
    const targetProjectId = targetProjectExists ? ev.projectId : wb.activeProjectId;
    if (targetProjectExists && ev.projectId !== wb.activeProjectId) {
      act({ type: "project/switch", projectId: ev.projectId, nav: "studio" });
    }
    if (ev.draftId) {
      act({
        type: "studio/bindDraft",
        draftId: ev.draftId,
        projectId: targetProjectId,
        title: ev.title,
        body: ev.body,
      });
    } else {
      act({ type: "studio/clearDraftBinding" });
      act({ type: "studio/setTitle", title: ev.title });
      act({ type: "studio/setBody", body: ev.body });
    }
    const types = new Set(
      (ev.assetIds ?? []).map((id) => wb.library.find((a) => a.id === id)?.type).filter(Boolean) as string[],
    );
    const summary = String(ev.bundleSummary || "").toLowerCase();
    act({ type: "studio/setHashtags", hashtags: [...(ev.hashtags ?? [])] });
    act({ type: "studio/setPlatforms", platforms: [...(ev.platforms ?? [])] });
    (["write", "picture", "video", "audio", "music"] as const).forEach((layer) => {
      const bySummary = layer === "video" ? summary.includes("video")
        : layer === "picture" ? summary.includes("pic") || !summary.includes("text only")
        : false;
      act({ type: "studio/setLayer", layer, value: types.has(layer) || bySummary });
    });
    act({ type: "studio/setRightTab", tab: "distribute" });
    act({ type: "studio/setLastChecks", checks: null });
    act({ type: "nav/set", nav: "studio" });
    navigateTo("studio");
    act({ type: "ui/toast", text: `Loaded "${ev.title}" into Studio › Distribute` });
  };
  const onCopy = (ev: CalendarEvent) =>
    act({ type: "calendar/copyEvent", eventId: ev.id, newId: `ev-copy-${ev.id.replace(/^ev-/, "")}-${stamp()}` });
  const onOpenEvent = (ev: CalendarEvent) =>
    act({ type: "ui/openDialog", id: "calendarDialog", payload: { editingId: ev.id } });
  const onDragDay = (ev: CalendarEvent, iso: string) => act({ type: "calendar/moveEvent", eventId: ev.id, date: iso });
  const onApprove = (ev: CalendarEvent) => {
    act({ type: "calendar/upsertEvent", event: { ...ev, status: "scheduled" }, createLibraryAsset: false });
    act({ type: "ui/toast", text: `Approved "${ev.title}" — scheduled for ${ev.date}` });
  };

  /// C02：翻页语义按视图区分（原型 :8959-8975；month 保持 cv50 C01 既有行为）。
  const prevPeriod = () => {
    if (cal.viewMode === "week") {
      const d = addDaysIso(cal.focusedDate || cal.todayIso, -7);
      act({ type: "calendar/setFocusedDate", date: d });
      act({ type: "calendar/setMonth", year: Number(d.slice(0, 4)), month: Number(d.slice(5, 7)) - 1 });
      return;
    }
    if (cal.viewMode === "agenda") act({ type: "calendar/setAgendaScope", scope: "month" });
    act({ type: "calendar/setMonth", year: cal.month === 0 ? cal.year - 1 : cal.year, month: cal.month === 0 ? 11 : cal.month - 1 });
  };
  const nextPeriod = () => {
    if (cal.viewMode === "week") {
      const d = addDaysIso(cal.focusedDate || cal.todayIso, 7);
      act({ type: "calendar/setFocusedDate", date: d });
      act({ type: "calendar/setMonth", year: Number(d.slice(0, 4)), month: Number(d.slice(5, 7)) - 1 });
      return;
    }
    if (cal.viewMode === "agenda") act({ type: "calendar/setAgendaScope", scope: "month" });
    act({ type: "calendar/setMonth", year: cal.month === 11 ? cal.year + 1 : cal.year, month: cal.month === 11 ? 0 : cal.month + 1 });
  };
  const goToday = () => {
    act({ type: "calendar/setMonth", year: Number(cal.todayIso.slice(0, 4)), month: Number(cal.todayIso.slice(5, 7)) - 1 });
    act({ type: "calendar/setFocusedDate", date: cal.todayIso });
  };

  /// C06（D-2 选项 A）：Auto-Slot 走纯 reducer（drafts → scheduled / studio bundle 落库）。
  const runAutoSlot = () => {
    const drafts = cal.events.filter((e) => e.status === "draft");
    act({ type: "calendar/autoSlot", newAssetId: `lib-auto-${Date.now()}`, newEventId: `ev-auto-${Date.now()}` });
    act({
      type: "ui/toast",
      text: drafts.length
        ? `Auto-scheduled ${drafts.length} draft(s)`
        : "Auto-slotted the Studio bundle — it is saved to Library as scheduled",
    });
  };

  const resetFilters = () => {
    act({ type: "calendar/setFilter", key: "personaFilter", value: "all" });
    act({ type: "calendar/setFilter", key: "platformFilter", value: "all" });
    act({ type: "calendar/setFilter", key: "statusFilter", value: "all" });
    act({ type: "calendar/setFilter", key: "searchQuery", value: "" });
  };

  const populated = (
    <div className="od-stack" style={{ "--od-gap": "14px" } as React.CSSProperties}>
      <div className="card cal-plan-strip od-stack" style={{ "--od-gap": "10px" } as React.CSSProperties} data-testid="cal-plan-strip">
        <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
          <div>
            <strong style={{ fontSize: "13.5px" }}>Distribution plans</strong>
            <div style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>Prepare schedule writes draft slots below. Confirm &amp; Publish is the only live action.</div>
          </div>
          <button type="button" className="pill-btn pill-light pill-sm" onClick={() => navigateTo("campaigns")}>
            Open batch planner ›
          </button>
        </div>
        {plans.map((plan) => {
          const planSlots = cal.events.filter((ev) => ev.planId === plan.id);
          const derivedStatus = derivePlanStatus(plan, cal.events);
          const [planStatusCls, planStatusLabel] = derivePlanStatusBadge(derivedStatus);
          const counts = {
            draft: planSlots.filter((ev) => ev.status === "draft").length,
            scheduled: planSlots.filter((ev) => ev.status === "scheduled").length,
            published: planSlots.filter((ev) => ev.status === "published").length,
            total: planSlots.length,
          };
          const ch = planChannelSummary(plan, bluesky, xState, socialCtx?.accounts);
          return (
            <div className="cal-plan-row" key={plan.id} data-testid={`cal-plan-${plan.id}`}>
              <div className="od-stack" style={{ "--od-gap": "3px", minWidth: 0 } as React.CSSProperties}>
                <div className="od-cluster" style={{ "--od-gap": "6px" } as React.CSSProperties}>
                  <button
                    type="button"
                    className="od-truncate"
                    data-testid={`cal-plan-open-${plan.id}`}
                    style={{ fontSize: "13px", fontWeight: 700, textAlign: "left" }}
                    onClick={() => {
                      act({ type: "campaign/setActive", planId: plan.id });
                      navigateWithStore(dispatch, "campaigns");
                    }}
                  >
                    {plan.name}
                  </button>
                  <span className={`badge-pill ${planStatusCls}`} data-testid={`cal-plan-status-${plan.id}`} style={{ fontSize: "10.5px", padding: "1px 6px" }}>
                    {planStatusLabel}
                  </span>
                  <span className={`badge-pill ${plan.autoApprove ? "badge-amber" : "badge-active"}`} style={{ fontSize: "10.5px", padding: "1px 6px" }}>
                    {plan.autoApprove ? "Auto-approve on" : "Manual approval"}
                  </span>
                  <span className="badge-pill badge-neutral" style={{ fontSize: "10.5px", padding: "1px 6px" }}>{plan.perDay}/day × {plan.days}d</span>
                </div>
                <div className="od-cluster" style={{ "--od-gap": "4px" } as React.CSSProperties}>
                  <span style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>
                    {planTotal(plan)} items · {planSpanLabel(plan)} · {ch.confirmed}/{ch.total} channels
                  </span>
                  {(plan.platforms || []).slice(0, 5).map((pid) => (
                    <PlatformMark key={pid} id={pid} size={11} />
                  ))}
                  {counts.total ? (
                    <span className={`badge-pill ${counts.published ? "badge-active" : "badge-sky"}`} data-testid={`cal-plan-counts-${plan.id}`} style={{ fontSize: "10.5px", padding: "1px 6px" }}>
                      {counts.draft} draft · {counts.scheduled} scheduled · {counts.published} sent
                    </span>
                  ) : (
                    <span className="badge-pill badge-neutral" style={{ fontSize: "10.5px", padding: "1px 6px" }}>no slots written</span>
                  )}
                </div>
              </div>
              <div className="od-cluster" style={{ "--od-gap": "5px" } as React.CSSProperties}>
                <button type="button" className="pill-btn pill-light pill-sm" data-testid={`cal-plan-prepare-${plan.id}`} onClick={() => writePlanSlots(plan, "draft")}>Prepare schedule</button>
                <button type="button" className="pill-btn pill-dark pill-sm" data-testid={`cal-plan-publish-${plan.id}`} onClick={() => openPlanPublish(plan)}>Confirm &amp; Publish</button>
              </div>
            </div>
          );
        })}
      </div>
      <div className="cal-kpi-strip" data-testid="cal-kpi-strip">
        <KpiStrip events={cal.events} statusFilter={cal.statusFilter ?? "all"} onFilter={(key) => act({ type: "calendar/setFilter", key: "statusFilter", value: key })} />
      </div>
      {(hasAnyRunAttention || importPromptVisible || scheduleRuns.length > 0) ? (
        <div className="card od-stack" data-testid="cal-schedule-banner" style={{ padding: "10px 14px", "--od-gap": "8px" } as React.CSSProperties}>
          <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
            <div className="od-cluster" style={{ "--od-gap": "6px", flexWrap: "wrap" } as React.CSSProperties}>
              <strong style={{ fontSize: "12.5px" }}>Schedule execution</strong>
              {runCounts.awaiting > 0 ? (
                <button
                  type="button"
                  className={`badge-pill ${scheduleFilter === "awaiting" ? "badge-dark" : "badge-amber"}`}
                  data-testid="cal-banner-filter-awaiting"
                  onClick={() => setScheduleFilter((cur) => (cur === "awaiting" ? "all" : "awaiting"))}
                >
                  {runCounts.awaiting} Due · needs confirmation
                </button>
              ) : null}
              {runCounts.failed > 0 ? (
                <button
                  type="button"
                  className={`badge-pill ${scheduleFilter === "failed" ? "badge-dark" : "badge-danger"}`}
                  data-testid="cal-banner-filter-failed"
                  onClick={() => setScheduleFilter((cur) => (cur === "failed" ? "all" : "failed"))}
                >
                  {runCounts.failed} Failed
                </button>
              ) : null}
              {runCounts.needs_check > 0 ? (
                <button
                  type="button"
                  className={`badge-pill ${scheduleFilter === "needs_check" ? "badge-dark" : "badge-amber"}`}
                  data-testid="cal-banner-filter-needs-check"
                  onClick={() => setScheduleFilter((cur) => (cur === "needs_check" ? "all" : "needs_check"))}
                >
                  {runCounts.needs_check} Needs check
                </button>
              ) : null}
              {runCounts.missed > 0 ? (
                <button
                  type="button"
                  className={`badge-pill ${scheduleFilter === "missed" ? "badge-dark" : "badge-danger"}`}
                  data-testid="cal-banner-filter-missed"
                  onClick={() => setScheduleFilter((cur) => (cur === "missed" ? "all" : "missed"))}
                >
                  {runCounts.missed} Missed
                </button>
              ) : null}
              {scheduleFilter !== "all" ? (
                <button
                  type="button"
                  className="pill-btn pill-light pill-sm"
                  data-testid="cal-banner-filter-clear"
                  onClick={() => setScheduleFilter("all")}
                >
                  Clear filter
                </button>
              ) : null}
            </div>
            <button
              type="button"
              className="pill-btn pill-outline pill-sm"
              data-testid="cal-schedule-activity-toggle"
              onClick={() => setActivityOpen((prev) => !prev)}
            >
              Schedule activity ({scheduleRuns.length})
            </button>
          </div>
          {importPromptVisible ? (
            <div className="od-row" data-testid="cal-post-import-banner" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "8px", fontSize: "12px", color: "var(--ink-muted)" }}>
              <span>Backup imported. Overdue scheduled posts were not auto-checked — review them manually before publishing.</span>
              <button
                type="button"
                className="pill-btn pill-light pill-sm"
                data-testid="cal-post-import-dismiss"
                onClick={() => {
                  setPostImportReviewNotice(false);
                  setImportPromptVisible(false);
                }}
              >
                Dismiss
              </button>
            </div>
          ) : null}
          {activityOpen ? (
            <div className="od-stack" data-testid="cal-schedule-activity-panel" style={{ "--od-gap": "6px", maxHeight: "260px", overflowY: "auto", borderTop: "1px solid var(--rule-soft)", paddingTop: "8px" } as React.CSSProperties}>
              {sortedScheduleRuns.length ? (
                sortedScheduleRuns.map((entry) => {
                  const safeUrl = entry.publishedUrl && /^https:\/\//.test(entry.publishedUrl) ? entry.publishedUrl : null;
                  return (
                    <div
                      key={entry.runId}
                      className="card-subtle od-row"
                      data-testid={`cal-activity-row-${entry.runId}`}
                      style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "8px", fontSize: "12px", padding: "8px 10px" }}
                    >
                      <div className="od-stack" style={{ "--od-gap": "2px", minWidth: 0 } as React.CSSProperties}>
                        <div className="od-cluster" style={{ "--od-gap": "6px", flexWrap: "wrap" } as React.CSSProperties}>
                          <strong>{entry.eventTitle}</strong>
                          <span className="badge-pill badge-neutral" style={{ fontSize: "10px" }}>{entry.outcome}</span>
                          <span style={{ fontSize: "11px", color: "var(--ink-muted)" }}>{entry.trigger}</span>
                          {entry.eventDeleted ? (
                            <span className="badge-pill badge-neutral" style={{ fontSize: "10px" }}>Event deleted</span>
                          ) : null}
                        </div>
                        <div style={{ fontSize: "11px", color: "var(--ink-muted)" }}>
                          Due {entry.dueAtLocal} · Attempts {entry.attempts}
                          {entry.reason ? ` · ${entry.reason}` : ""}
                        </div>
                      </div>
                      {safeUrl ? (
                        <a href={safeUrl} target="_blank" rel="noreferrer" style={{ fontSize: "11.5px", textDecoration: "underline" }}>
                          View post
                        </a>
                      ) : null}
                    </div>
                  );
                })
              ) : (
                <div style={{ fontSize: "12px", color: "var(--ink-muted)" }} data-testid="cal-schedule-activity-empty">
                  No scheduled execution activity yet.
                </div>
              )}
            </div>
          ) : null}
        </div>
      ) : null}
      <div className="card" style={{ padding: "14px 16px" }}>
        <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "10px" }}>
          <div className="od-cluster">
            <button type="button" className="pill-btn pill-light pill-sm" aria-label="Previous" data-testid="calPrevMonth" onClick={prevPeriod}>‹</button>
            <strong style={{ fontSize: "15px", minWidth: "155px", textAlign: "center" }} data-testid="cal-month-label">{headerLabel}</strong>
            <button type="button" className="pill-btn pill-light pill-sm" aria-label="Next" data-testid="calNextMonth" onClick={nextPeriod}>›</button>
            <button type="button" className="pill-btn pill-outline pill-sm" data-testid="calToday" onClick={goToday}>Today</button>
            <div className="seg-tabs">
              <button type="button" className={`seg-tab${cal.viewMode === "month" ? " active" : ""}`} data-testid="cal-view-month" onClick={() => act({ type: "calendar/setView", viewMode: "month" })}>Month</button>
              <button type="button" className={`seg-tab${cal.viewMode === "week" ? " active" : ""}`} data-testid="cal-view-week" onClick={() => act({ type: "calendar/setView", viewMode: "week" })}>Week</button>
              <button type="button" className={`seg-tab${cal.viewMode === "agenda" ? " active" : ""}`} data-testid="cal-view-agenda" onClick={() => act({ type: "calendar/setView", viewMode: "agenda" })}>Agenda</button>
            </div>
          </div>
          <div className="od-cluster">
            <input className="input" type="search" value={cal.searchQuery ?? ""} placeholder="Search posts..." style={{ width: "140px", padding: "6px 10px" }} data-testid="calSearch" onChange={(e) => act({ type: "calendar/setFilter", key: "searchQuery", value: e.target.value })} />
            <DarkSelect className="select" aria-label="Filter by Persona" style={{ width: "auto", padding: "6px 10px" }} value={cal.personaFilter ?? "all"} data-testid="calPersonaFilter" onChange={(e) => act({ type: "calendar/setFilter", key: "personaFilter", value: e.target.value })}>
              <option value="all">All Personas</option>
              {wb.personas.map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </DarkSelect>
            <DarkSelect className="select" aria-label="Filter by Channel" style={{ width: "auto", padding: "6px 10px" }} value={cal.platformFilter ?? "all"} data-testid="calPlatformFilter" onChange={(e) => act({ type: "calendar/setFilter", key: "platformFilter", value: e.target.value })}>
              <option value="all">All Channels</option>
              {MOCK_DESTINATIONS.map((d) => (
                <option key={d.id} value={d.id}>{PLATFORM_NAME[d.id] ?? d.id}</option>
              ))}
            </DarkSelect>
            <DarkSelect className="select" aria-label="Filter by Status" style={{ width: "auto", padding: "6px 10px" }} value={cal.statusFilter ?? "all"} data-testid="calStatusFilter" onChange={(e) => act({ type: "calendar/setFilter", key: "statusFilter", value: e.target.value })}>
              <option value="all">All Statuses</option>
              <option value="scheduled">Scheduled</option>
              <option value="published">Published</option>
              <option value="draft">Draft</option>
            </DarkSelect>
            <button type="button" className="pill-btn pill-sky pill-sm" data-testid="calAutoSlot" onClick={runAutoSlot}>
              <UiIcon name="sparkles" size={12} /> Auto-Slot
            </button>
            <button type="button" className="pill-btn pill-outline pill-sm" data-testid="calLoadStudioDraft" onClick={() => act({ type: "calendar/loadStudioDraft", payload: { studioDraft: true, from: "calendar" } })}>
              Load Studio Draft
            </button>
            <DialogTrigger id="calendarDialog" testid="calNewPostBtn" className="pill-btn pill-dark pill-sm">
              <UiIcon name="plus" size={13} /> Schedule Post
            </DialogTrigger>
          </div>
        </div>
      </div>
      {/* CV-75 C02（D-10 选项 A）：week / agenda 视图真实渲染；month 默认态零漂移。 */}
      {cal.viewMode === "week" ? (
        <div className="card" data-testid="cal-week-view">
          <div className="cal-week-grid" data-testid="cal-week-grid">
            {weekDates.map((iso, i) => {
              const dayEvs = filteredEvents
                .filter((e) => e.date === iso)
                .sort((a, b) => String(a.time || "").localeCompare(String(b.time || "")));
              return (
                <div
                  className={`cal-cell${iso === cal.todayIso ? " today" : ""}${dragOverIso === iso ? " drag-over" : ""}`}
                  data-cal-cell-date={iso}
                  key={iso}
                  style={{ minHeight: "220px" }}
                  onDragOver={(e) => {
                    e.preventDefault();
                    if (dragOverIso !== iso) setDragOverIso(iso);
                  }}
                  onDragLeave={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragOverIso(null);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDragOverIso(null);
                    const id = e.dataTransfer.getData("text/plain");
                    const dragged = cal.events.find((ev) => ev.id === id);
                    if (dragged && dragged.date !== iso) {
                      act({ type: "calendar/moveEvent", eventId: id, date: iso });
                      if (!isScheduleRunLocked((dragged as CalendarEventWithDraft).scheduleRun)) {
                        act({ type: "ui/toast", text: `Moved "${dragged.title}" to ${iso}` });
                      }
                    }
                  }}
                >
                  <div className="od-row" style={{ justifyContent: "space-between", marginBottom: "4px", paddingBottom: "6px", borderBottom: "1px solid var(--rule-soft)" }}>
                    <span style={{ fontSize: "12px", fontWeight: 700 }}>{WEEK_DAY_LABELS[i]} {iso.slice(5).replace("-", "·")}</span>
                    <button type="button" className="pill-btn pill-light pill-sm" style={{ padding: "2px 7px", fontSize: "11px" }} data-testid={`calAdd-${iso}`} aria-label={`Schedule on ${iso}`} onClick={() => act({ type: "ui/openDialog", id: "calendarDialog", payload: { date: iso } })}>+</button>
                  </div>
                  {dayEvs.length ? dayEvs.map((rawEv) => {
                    const ev = rawEv as CalendarEventWithDraft;
                    const run = ev.scheduleRun;
                    const runBadge = ev.status !== "published" ? formatScheduleRunBadge(run) : null;
                    const locked = isScheduleRunLocked(run);
                    return (
                    <div
                      className={`cal-ev-chip ${ev.status}`}
                      key={ev.id}
                      draggable={!locked}
                      data-testid={`cal-week-event-${ev.id}`}
                      data-cal-drag-ev={ev.id}
                      onDragStart={(e) => {
                        if (locked) {
                          e.preventDefault();
                          return;
                        }
                        e.dataTransfer.setData("text/plain", ev.id);
                        e.dataTransfer.effectAllowed = "move";
                      }}
                      onDragEnd={(e) => {
                        setDragOverIso(null);
                        if (locked) return;
                        const targetIso = e.dataTransfer.getData("application/x-crevv-calendar-date");
                        if (targetIso && targetIso !== ev.date) onDragDay(ev, targetIso);
                      }}
                    >
                      <div className="od-row" style={{ justifyContent: "space-between", gap: "4px" }}>
                        <span style={{ fontFamily: "var(--font-mono)", fontSize: "10.5px", fontWeight: 700 }}>{formatDisplayTime(ev.time)}</span>
                        <span className="od-cluster" style={{ "--od-gap": "2px" } as React.CSSProperties}>
                          {(ev.platforms || []).slice(0, 3).map((pid) => (
                            <PlatformMark key={pid} id={pid} size={9} />
                          ))}
                        </span>
                      </div>
                      <button type="button" style={{ textAlign: "left", fontWeight: 700, fontSize: "11.5px" }} className="od-clamp-2" data-testid={`cal-week-event-${ev.id}-title`} onClick={() => onOpenEvent(ev)}>{ev.title}</button>
                      {runBadge ? (
                        <span className={`badge-pill ${scheduleBadgeClass(ev)}`} data-testid={`cal-week-event-${ev.id}-schedule-badge`} style={{ fontSize: "9.5px", padding: "1px 5px", alignSelf: "flex-start" }}>
                          {runBadge}
                        </span>
                      ) : null}
                      <div className="od-row" style={{ justifyContent: "space-between", paddingTop: "3px", flexWrap: "wrap", gap: "4px" }}>
                        {ev.status === "published" ? (
                          <span style={{ fontSize: "10px" }}>Live</span>
                        ) : locked ? (
                          <button type="button" style={{ fontSize: "10px", fontWeight: 700, textDecoration: "underline" }} data-testid={`cal-week-event-${ev.id}-check-history`} onClick={() => void handleReconcileEvent(ev)}>Check publish history</button>
                        ) : run?.state === "awaiting_confirmation" ? (
                          <button type="button" style={{ fontSize: "10px", fontWeight: 700, textDecoration: "underline" }} data-testid={`cal-week-event-${ev.id}-publish`} onClick={() => onPublish(ev)}>Review &amp; Publish</button>
                        ) : run?.state === "failed" ? (
                          <button type="button" style={{ fontSize: "10px", fontWeight: 700, textDecoration: "underline" }} data-testid={`cal-week-event-${ev.id}-retry`} onClick={() => void handleRetryOrReview(ev, "manual_retry")}>Retry</button>
                        ) : run?.state === "missed" ? (
                          <button type="button" style={{ fontSize: "10px", fontWeight: 700, textDecoration: "underline" }} data-testid={`cal-week-event-${ev.id}-review-now`} onClick={() => void handleRetryOrReview(ev, "manual_review")}>Review now</button>
                        ) : (
                          <>
                            {ev.status === "draft" ? (
                              <button type="button" style={{ fontSize: "10px", fontWeight: 700, textDecoration: "underline" }} data-testid={`cal-week-event-${ev.id}-approve`} onClick={() => onApprove(ev)}>Approve</button>
                            ) : null}
                            <button type="button" style={{ fontSize: "10px", fontWeight: 700, textDecoration: "underline" }} data-testid={`cal-week-event-${ev.id}-publish`} onClick={() => onPublish(ev)}>Publish</button>
                          </>
                        )}
                        <button type="button" style={{ fontSize: "10px", fontWeight: 700 }} data-testid={`cal-week-event-${ev.id}-studio`} onClick={() => onStudio(ev)}>Studio ›</button>
                      </div>
                    </div>
                    );
                  }) : (
                    <div style={{ fontSize: "11.5px", color: "var(--ink-subtle)", padding: "8px 2px" }}>Open slot</div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      ) : cal.viewMode === "agenda" ? (
        <div className="card" data-testid="cal-agenda-view">
          <div className="od-stack" style={{ "--od-gap": "10px" } as React.CSSProperties}>
            <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "8px", paddingBottom: "6px", borderBottom: "1px solid var(--rule-soft)" }}>
              <span style={{ fontSize: "12.5px", color: "var(--ink-muted)" }} data-testid="cal-agenda-count">Showing {agendaList.length} post(s)</span>
              <div className="seg-tabs" style={{ padding: "3px" }}>
                <button type="button" className={`seg-tab${cal.agendaScope !== "all" ? " active" : ""}`} style={{ padding: "4px 10px", fontSize: "11.5px" }} data-testid="cal-agenda-scope-month" onClick={() => act({ type: "calendar/setAgendaScope", scope: "month" })}>This Month</button>
                <button type="button" className={`seg-tab${cal.agendaScope === "all" ? " active" : ""}`} style={{ padding: "4px 10px", fontSize: "11.5px" }} data-testid="cal-agenda-scope-all" onClick={() => act({ type: "calendar/setAgendaScope", scope: "all" })}>All Dates</button>
              </div>
            </div>
            {agendaList.length ? agendaList.map((rawEv) => {
              const ev = rawEv as CalendarEventWithDraft;
              const per = wb.personas.find((p) => p.id === ev.personaId) ?? wb.personas[0];
              const run = ev.scheduleRun;
              const runBadge = ev.status !== "published" ? formatScheduleRunBadge(run) : null;
              const locked = isScheduleRunLocked(run);
              return (
                <div className="card-subtle od-row" key={ev.id} data-testid={`cal-agenda-row-${ev.id}`} style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "12px" }}>
                  <div className="od-stack" style={{ "--od-gap": "4px", flex: "1 1 320px" } as React.CSSProperties}>
                    <div className="od-cluster">
                      <span className={`badge-pill ${ev.status === "published" ? "badge-active" : ev.status === "scheduled" ? "badge-sky" : "badge-neutral"}`}>{ev.status}</span>
                      {runBadge ? (
                        <span className={`badge-pill ${scheduleBadgeClass(ev)}`} data-testid={`cal-agenda-schedule-badge-${ev.id}`}>
                          {runBadge}
                        </span>
                      ) : null}
                      <span style={{ fontFamily: "var(--font-mono)", fontSize: "12px" }}>{ev.date} {formatDisplayTime(ev.time)}</span>
                      <span className="badge-pill badge-neutral">{per?.name ?? "—"}</span>
                      {ev.bundleSummary ? <span className="badge-pill badge-violet">{ev.bundleSummary}</span> : null}
                      {(ev.platforms || []).map((pid) => (
                        <PlatformMark key={pid} id={pid} size={11} />
                      ))}
                    </div>
                    <strong style={{ fontSize: "14.5px" }}>{ev.title}</strong>
                    <span className="od-clamp-2" style={{ fontSize: "12.5px", color: "var(--ink-muted)" }}>{ev.body}</span>
                    {run?.reason ? (
                      <span style={{ fontSize: "11.5px", color: "var(--ink-muted)" }} data-testid={`cal-agenda-reason-${ev.id}`}>
                        {run.reason}
                      </span>
                    ) : null}
                    {(ev.workflowId || ev.sourceBoardId || ev.planId || ev.projectId) ? (
                      <div className="od-cluster" style={{ gap: "6px", flexWrap: "wrap" }}>
                        {ev.workflowId ? (
                          <button
                            type="button"
                            className="badge-pill badge-sky"
                            data-testid={`cal-agenda-link-wf-${ev.id}`}
                            onClick={() => {
                              act({ type: "workflow/setActive", workflowId: ev.workflowId! });
                              navigateWithStore(dispatch, "workflows");
                            }}
                          >
                            Workflow ›
                          </button>
                        ) : null}
                        {ev.sourceBoardId ? (
                          <button
                            type="button"
                            className="badge-pill badge-neutral"
                            data-testid={`cal-agenda-link-canvas-${ev.id}`}
                            onClick={() => {
                              act({ type: "canvas/setActiveBoard", boardId: ev.sourceBoardId! });
                              navigateWithStore(dispatch, "canvas");
                            }}
                          >
                            Canvas ›
                          </button>
                        ) : null}
                        {ev.planId ? (
                          <button
                            type="button"
                            className="badge-pill badge-neutral"
                            data-testid={`cal-agenda-link-campaign-${ev.id}`}
                            onClick={() => {
                              act({ type: "campaign/setActive", planId: ev.planId! });
                              navigateWithStore(dispatch, "campaigns");
                            }}
                          >
                            Campaign ›
                          </button>
                        ) : null}
                        {ev.projectId ? (
                          <button
                            type="button"
                            className="badge-pill badge-neutral"
                            data-testid={`cal-agenda-link-project-${ev.id}`}
                            onClick={() => {
                              act({ type: "project/switch", projectId: ev.projectId, nav: "project" });
                              navigateTo("project");
                            }}
                          >
                            Project ›
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                  <div className="od-cluster" style={{ flexWrap: "wrap" }}>
                    {ev.status === "published" ? null : locked ? (
                      <button type="button" className="pill-btn pill-outline pill-sm" data-testid={`cal-agenda-check-history-${ev.id}`} onClick={() => void handleReconcileEvent(ev)}>Check publish history</button>
                    ) : run?.state === "awaiting_confirmation" ? (
                      <>
                        <button type="button" className="pill-btn pill-dark pill-sm" data-testid={`cal-agenda-publish-${ev.id}`} onClick={() => onPublish(ev)}>Review &amp; Publish</button>
                        <button type="button" className="pill-btn pill-light pill-sm" data-testid={`cal-agenda-cancel-run-${ev.id}`} onClick={() => handleCancelScheduleRun(ev)}>Cancel schedule run</button>
                      </>
                    ) : run?.state === "failed" ? (
                      <>
                        <button type="button" className="pill-btn pill-dark pill-sm" data-testid={`cal-agenda-retry-${ev.id}`} onClick={() => void handleRetryOrReview(ev, "manual_retry")}>Retry</button>
                        <button type="button" className="pill-btn pill-light pill-sm" data-testid={`cal-agenda-cancel-run-${ev.id}`} onClick={() => handleCancelScheduleRun(ev)}>Cancel schedule run</button>
                      </>
                    ) : run?.state === "missed" ? (
                      <>
                        <button type="button" className="pill-btn pill-dark pill-sm" data-testid={`cal-agenda-review-now-${ev.id}`} onClick={() => void handleRetryOrReview(ev, "manual_review")}>Review now</button>
                        <button type="button" className="pill-btn pill-light pill-sm" data-testid={`cal-agenda-reschedule-${ev.id}`} onClick={() => onOpenEvent(ev)}>Reschedule</button>
                        <button type="button" className="pill-btn pill-light pill-sm" data-testid={`cal-agenda-dismiss-${ev.id}`} onClick={() => handleCancelScheduleRun(ev)}>Dismiss</button>
                      </>
                    ) : (
                      <button type="button" className="pill-btn pill-dark pill-sm" data-testid={`cal-agenda-publish-${ev.id}`} onClick={() => onPublish(ev)}>Publish Now</button>
                    )}
                    <button type="button" className="pill-btn pill-light pill-sm" data-testid={`cal-agenda-move-${ev.id}`} onClick={() => onMove(ev)}>+1d</button>
                    <button type="button" className="pill-btn pill-sky pill-sm" data-testid={`cal-agenda-studio-${ev.id}`} onClick={() => onStudio(ev)}>Open in Studio</button>
                    <button type="button" className="pill-btn pill-light pill-sm" data-testid={`cal-agenda-duplicate-${ev.id}`} onClick={() => onCopy(ev)}>Duplicate</button>
                    <button type="button" className="pill-btn pill-light pill-sm" data-testid={`cal-agenda-edit-${ev.id}`} onClick={() => onOpenEvent(ev)}>Edit</button>
                    <button
                      type="button"
                      className="pill-btn pill-danger pill-sm"
                      data-testid={`cal-agenda-delete-${ev.id}`}
                      aria-label={`Delete ${ev.title}`}
                      onClick={() => act({ type: "calendar/deleteEvent", eventId: ev.id })}
                    >
                      Delete
                    </button>
                  </div>
                </div>
              );
            }) : (
              <div className="card-subtle od-stack" data-testid="cal-agenda-empty" style={{ textAlign: "center", padding: "24px", alignItems: "center", "--od-gap": "10px" } as React.CSSProperties}>
                <span className="section-sub">No posts match this filter.</span>
                <button type="button" className="pill-btn pill-light pill-sm" data-testid="calResetFiltersBtn" onClick={resetFilters}>Reset Filters</button>
              </div>
            )}
          </div>
        </div>
      ) : (
      <div className="card" data-testid="cal-month-grid">
        <div className="cal-board-scroll">
          <div className="cal-weekdays">
            {DAY_LABELS.map((l) => (
              <div key={l}>{l}</div>
            ))}
          </div>
          <div className="cal-grid">
            {cells.map((cell, i) =>
              cell === null ? (
                <div className="cal-cell muted" key={`muted-${i}`}></div>
              ) : (
                <div
                  className={`cal-cell${cell.iso === cal.todayIso ? " today" : ""}`}
                  data-cal-cell-date={cell.iso}
                  key={cell.iso}
                  onDragOver={(e) => { e.preventDefault(); }}
                  onDrop={(e) => {
                    e.preventDefault();
                    const id = e.dataTransfer.getData("text/plain");
                    const dragged = cal.events.find((ev) => ev.id === id);
                    if (dragged && dragged.date !== cell.iso) act({ type: "calendar/moveEvent", eventId: id, date: cell.iso });
                  }}
                >
                  <div className="od-row" style={{ justifyContent: "space-between" }}>
                    <button
                      type="button"
                      className="cal-cell-date"
                      data-testid={`calDate-${cell.iso}`}
                      data-cal-quick-date={cell.iso}
                      onClick={() => act({ type: "ui/openDialog", id: "calendarDialog", payload: { date: cell.iso } })}
                    >
                      {cell.day} <span className="cal-cell-weekday-mobile">{DAY_LABELS[cell.wdIdx]}</span>
                    </button>
                    <div className="od-cluster" style={{ "--od-gap": "4px" } as React.CSSProperties}>
                      {cell.iso === cal.todayIso ? <span className="badge-pill badge-sky cal-today-badge">Today</span> : null}
                      <button type="button" className="cal-cell-add" aria-label={`Schedule on ${cell.iso}`} data-testid={`calAdd-${cell.iso}`} onClick={() => act({ type: "ui/openDialog", id: "calendarDialog", payload: { date: cell.iso } })}>
                        <UiIcon name="plus" size={12} />
                      </button>
                    </div>
                  </div>
                  {cell.dayEvs.map((rawEv) => {
                    const ev = rawEv as CalendarEventWithDraft;
                    return (
                    <EventChip
                      key={ev.id}
                      ev={ev}
                      testid={`cal-event-${ev.id.replace("ev-", "")}`}
                      onOpen={() => onOpenEvent(ev)}
                      onPublish={() => onPublish(ev)}
                      onMove={() => onMove(ev)}
                      onCopy={() => onCopy(ev)}
                      onStudio={() => onStudio(ev)}
                      onDragDay={(iso) => onDragDay(ev, iso)}
                      onReconcile={() => void handleReconcileEvent(ev)}
                      onRetry={() => void handleRetryOrReview(ev, "manual_retry")}
                      onReviewNow={() => void handleRetryOrReview(ev, "manual_review")}
                      onDismiss={() => handleCancelScheduleRun(ev)}
                    />
                    );
                  })}
                  {(marksByDate.get(cell.iso) ?? []).map((mark) => {
                    const title = `${mark.name} — ${mark.content_angles.join(" · ")}`;
                    return (
                      <span
                        key={`mkt-${mark.id}`}
                        className="badge-pill badge-amber"
                        data-testid={`cal-mkt-${mark.id}-${mark.date}`}
                        title={title}
                        style={{ fontSize: "10.5px", padding: "1px 6px" }}
                      >
                        {mark.name}
                      </span>
                    );
                  })}
                </div>
              ),
            )}
          </div>
        </div>
      </div>
      )}
    </div>
  );

  return (
    <PageFrame id="calendar" title="Calendar" subtitle="Month, dynamic Week & Agenda queue · publishes need your confirmation">
      <PageStates
        {...stateFlags(state, ERROR)}
        emptyTitle="No scheduled items match the current filters."
        emptyBody="Month view keeps the calendar grid; Agenda view shows this empty state when filters match nothing."
        emptyActions={<ActionButton id="cal-reset-filters">Reset filters</ActionButton>}
        skeleton={<SkeletonCalendar />}
      >
        {populated}
      </PageStates>
      {publishEventTarget ? (
        <PublishConfirmModal
          id="calendarEventPublishConfirm"
          title="Confirm & Publish"
          platforms={publishEventTarget.platforms}
          draftId={publishEventTarget.draftId}
          postTitle={publishEventTarget.title}
          previewText={publishEventTarget.body}
          idempotencyKey={publishEventTarget.scheduleRun?.idempotencyKey}
          onClose={() => setPublishEventTarget(null)}
          onBeforePost={async (idempotencyKey) => {
            const latest = dataRef.current.calendar.events.find((x) => x.id === publishEventTarget.id) ?? publishEventTarget;
            const prevRun = latest.scheduleRun;
            const existingLog = prevRun
              ? (dataRef.current.calendar.scheduleRuns ?? []).find((r) => r.runId === prevRun.runId)
              : undefined;
            const nowIso = new Date().toISOString();
            const exec = buildExecutingTransition({
              ev: latest,
              existingLog,
              idempotencyKey,
              nowIso,
            });
            const persisted = await applyAndPersist({
              type: "calendar/scheduleUpdate",
              eventId: latest.id,
              runState: exec.runState,
              logEntry: exec.logEntry,
            });
            if (!persisted.ok) {
              // Persist failed before publish.post: revert state and abort sending.
              act({
                type: "calendar/scheduleUpdate",
                eventId: latest.id,
                runState: prevRun,
                logEntry: existingLog,
              });
              return { ok: false, error: persisted.error };
            }
            return { ok: true };
          }}
          onPublished={(res) => {
            const nowIso = new Date().toISOString();
            const label = res.platform === "x" ? "X" : "Bluesky";
            void applyAndPersist({
              type: "calendar/scheduleMarkPublished",
              eventId: publishEventTarget.id,
              nowIso,
              publishedUrl: res.url ?? undefined,
              recordId: res.record_id,
              idempotencyKey: publishEventTarget.scheduleRun?.idempotencyKey,
            });
            act({ type: "ui/toast", text: `Published "${publishEventTarget.title}" to ${label}` });
          }}
          onPlatformPublished={(platform, res) => {
            const nowIso = new Date().toISOString();
            const label = platform === "x" ? "X" : "Bluesky";
            void applyAndPersist({
              type: "calendar/scheduleMarkPublished",
              eventId: publishEventTarget.id,
              nowIso,
              publishedUrl: res.url ?? undefined,
              recordId: res.record_id,
              idempotencyKey: publishEventTarget.scheduleRun?.idempotencyKey,
            });
            act({ type: "ui/toast", text: `Published "${publishEventTarget.title}" to ${label}` });
          }}
          onError={(info: PublishErrorInfo) => {
            const latest = dataRef.current.calendar.events.find((x) => x.id === publishEventTarget.id) ?? publishEventTarget;
            const existingLog = latest.scheduleRun
              ? (dataRef.current.calendar.scheduleRuns ?? []).find((r) => r.runId === latest.scheduleRun?.runId)
              : undefined;
            const errTx = buildPublishErrorTransition({
              ev: latest,
              existingLog,
              error: info,
              nowIso: new Date().toISOString(),
            });
            const action: WorkbenchAction = {
              type: "calendar/scheduleUpdate",
              eventId: latest.id,
              runState: errTx.runState,
              logEntry: errTx.logEntry,
            };
            if (errTx.needsImmediatePersist) {
              void applyAndPersist(action);
            } else {
              act(action);
            }
          }}
        />
      ) : null}
      {publishPlanSlots ? (
        <PublishConfirmModal
          id="calendarPlanPublishConfirm"
          title="Confirm & Publish"
          slots={publishPlanSlots}
          onClose={() => setPublishPlanSlots(null)}
          onSlotPublished={(slotId) => {
            act({ type: "calendar/publishEvent", eventId: slotId });
          }}
        />
      ) : null}
    </PageFrame>
  );
}
