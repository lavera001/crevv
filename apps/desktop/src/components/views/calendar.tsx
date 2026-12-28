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

import { useEffect, useState } from "react";
import { MOCK_DESTINATIONS, getLocalTodayParts, type Campaign, type CalendarEvent } from "../../bridge-contract.draft";
import { createInitialWorkbenchData } from "../state/initial";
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
import { isPlatformLiveConnected, useBlueskyState, type BlueskyConnectionState } from "../state/socialStatus";
import type { WorkbenchAction } from "../state/actions";
import type { CalendarEventWithDraft } from "../state/types";
import { PageStates } from "../ui/PageStates";
import { PublishConfirmModal, type PublishSlotItem } from "../ui/PublishConfirmModal";
import { DarkSelect } from "../ui/DarkSelect";
import { DialogTrigger } from "../dialogs/Trigger";
import { PLATFORM_NAME, PlatformMark, UiIcon } from "../icons";
import { navigateTo } from "../navigate";
import { ActionButton, Block, PageFrame, stateFlags, type ViewState } from "./shared";

const ERROR = "Failed to load calendar data: make sure crevv-core is running";

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/// 原型 planTimes()：计划发布时间槽（perDay 个，均匀分布）。
function planTimes(plan: Campaign): string[] {
  const n = Math.max(1, Number(plan.perDay) || 1);
  return Array.from({ length: n }, (_, i) => {
    const hour = 9 + Math.round((i * 11) / Math.max(1, n - 1 || 1));
    return `${String(Math.min(23, hour)).padStart(2, "0")}:00`;
  });
}

/// 原型 planDateList()：startDate 起逐日 ISO 列表。
function planDateList(plan: Campaign): string[] {
  const days = Math.max(1, Number(plan.days) || 1);
  const [y, m, d] = (plan.startDate || getLocalTodayParts().todayIso).split("-").map(Number);
  return Array.from({ length: days }, (_, i) => {
    const dt = new Date(y, m - 1, d);
    dt.setDate(dt.getDate() + i);
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
  });
}

/// 原型 planTotal() / planSpanLabel() / planChannelSummary()。
const planTotal = (plan: Campaign) => Math.max(0, Number(plan.perDay) || 0) * Math.max(0, Number(plan.days) || 0);

function planSpanLabel(plan: Campaign): string {
  const dates = planDateList(plan);
  const a = dates[0];
  const b = dates[dates.length - 1];
  return a === b ? a : `${a} → ${b}`;
}

function planChannelSummary(plan: Campaign, bluesky: BlueskyConnectionState): { confirmed: number; total: number } {
  const confirmed = (plan.platforms || []).filter((pid) => isPlatformLiveConnected(pid, bluesky)).length;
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

/// CV-75 C02：原型 getDynamicWeekDates()（week 视图 7 列，首日 = anchor 所在周周日）。
function getDynamicWeekDates(anchorIso: string): string[] {
  const parts = String(anchorIso || "").split("-").map(Number);
  const base = new Date(parts[0] || 1970, (parts[1] || 1) - 1, parts[2] || 1);
  const start = new Date(base);
  start.setDate(base.getDate() - base.getDay());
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
}: {
  ev: CalendarEvent;
  testid: string;
  onOpen?: () => void;
  onPublish?: () => void;
  onMove?: () => void;
  onStudio?: () => void;
  onCopy?: () => void;
  onDragDay?: (iso: string) => void;
}) {
  const published = ev.status === "published";
  return (
    <div
      className={`cal-ev-chip ${ev.status}`}
      draggable
      data-testid={testid}
      data-cal-drag-ev={ev.id}
      onClick={onOpen}
      onDragStart={(e) => {
        e.dataTransfer.setData("text/plain", ev.id);
        e.dataTransfer.effectAllowed = "move";
      }}
      onDragEnd={(e) => {
        // 真实拖放由目标格的 onDrop 处理（见下）；这里只兼容从 DOM 位置推断的旧路径。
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
      <div className="cal-chip-actions">
        {published ? (
          <span style={{ fontSize: "10.5px", opacity: 0.75 }}>Live</span>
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
  const bluesky = useBlueskyState();
  const emptyFallback = createInitialWorkbenchData();
  const wb = (store ?? emptyFallback) as unknown as typeof emptyFallback;
  const act = (a: WorkbenchAction) => dispatch?.(a);
  const cal = wb.calendar;
  const plans = store?.plans ?? [];
  const stamp = () => Date.now().toString(36);
  const [publishEventTarget, setPublishEventTarget] = useState<CalendarEventWithDraft | null>(null);
  const [publishPlanSlots, setPublishPlanSlots] = useState<PublishSlotItem[] | null>(null);

  /// Write draft slots for a plan. Never fabricates "published" status without a real publish.
  const writePlanSlots = (plan: Campaign, status: "draft") => {
    const times = planTimes(plan);
    const events: Array<{ id: string; date: string; time: string; title: string; body: string; personaId: string; platforms: string[]; assetIds: string[] }> = [];
    planDateList(plan).forEach((iso, di) => {
      times.forEach((time, ti) => {
        events.push({
          id: `ev-${plan.id}-${di}-${ti}-${stamp()}`,
          date: iso,
          time,
          title: `${plan.name} · ${String(di + 1).padStart(2, "0")}.${ti + 1}`,
          body: `Batch slot from “${plan.name}” — ${plan.perDay}/day for ${plan.days} days.`,
          personaId: plan.personaId,
          platforms: [...(plan.platforms || [])],
          assetIds: [...(plan.assetIds || [])],
        });
      });
    });
    act({ type: "calendar/writePlanSlots", planId: plan.id, status, events, preparedAt: "Prepared just now" });
  };

  const openPlanPublish = (plan: Campaign) => {
    const slots = cal.events.filter((ev) => ev.planId === plan.id) as CalendarEventWithDraft[];
    const hasPublishable = slots.some((sl) => sl.draftId && (sl.platforms ?? []).includes("bluesky"));
    if (!hasPublishable) {
      act({
        type: "ui/toast",
        text: "Not yet published — bind saved drafts in Campaigns or open in Studio to publish.",
      });
      return;
    }
    setPublishPlanSlots(
      slots.map((sl) => ({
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
  const filteredEvents = cal.statusFilter && cal.statusFilter !== "all" ? scopedEvents.filter((ev) => ev.status === cal.statusFilter) : scopedEvents;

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

  /// Only open real publish modal when bound to a saved draft and targeting Bluesky.
  const onPublish = (rawEv: CalendarEvent) => {
    const ev = rawEv as CalendarEventWithDraft;
    if (ev.draftId && (ev.platforms ?? []).includes("bluesky")) {
      setPublishEventTarget(ev);
      return;
    }
    act({
      type: "ui/toast",
      text: "Not yet published — open in Studio to save a draft and publish to Bluesky.",
    });
  };
  /// C09：+1d 写回 date+1（跨月/跨年合法）+ 原型 toast。
  const onMove = (ev: CalendarEvent) => {
    const iso = addDaysIso(ev.date, 1);
    act({ type: "calendar/moveEvent", eventId: ev.id, date: iso });
    act({ type: "ui/toast", text: `Moved "${ev.title}" to ${iso}` });
  };
  /// C09：Studio › 断线修补（不再开 calendarDialog；原型 :8952-8970）。
  const onStudio = (ev: CalendarEvent) => {
    const types = new Set(
      (ev.assetIds ?? []).map((id) => wb.library.find((a) => a.id === id)?.type).filter(Boolean) as string[],
    );
    const summary = String(ev.bundleSummary || "").toLowerCase();
    act({ type: "studio/setTitle", title: ev.title });
    act({ type: "studio/setBody", body: ev.body });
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
          const counts = {
            draft: planSlots.filter((ev) => ev.status === "draft").length,
            published: planSlots.filter((ev) => ev.status === "published").length,
            total: planSlots.length,
          };
          const ch = planChannelSummary(plan, bluesky);
          return (
            <div className="cal-plan-row" key={plan.id} data-testid={`cal-plan-${plan.id}`}>
              <div className="od-stack" style={{ "--od-gap": "3px", minWidth: 0 } as React.CSSProperties}>
                <div className="od-cluster" style={{ "--od-gap": "6px" } as React.CSSProperties}>
                  <button type="button" className="od-truncate" style={{ fontSize: "13px", fontWeight: 700, textAlign: "left" }}>{plan.name}</button>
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
                    <span className={`badge-pill ${counts.published ? "badge-active" : "badge-sky"}`} style={{ fontSize: "10.5px", padding: "1px 6px" }}>
                      {counts.draft} draft · {counts.published} sent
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
                  className={`cal-cell${iso === cal.todayIso ? " today" : ""}`}
                  data-cal-cell-date={iso}
                  key={iso}
                  style={{ minHeight: "220px" }}
                >
                  <div className="od-row" style={{ justifyContent: "space-between", marginBottom: "4px", paddingBottom: "6px", borderBottom: "1px solid var(--rule-soft)" }}>
                    <span style={{ fontSize: "12px", fontWeight: 700 }}>{DAY_LABELS[i]} {iso.slice(5).replace("-", "·")}</span>
                    <button type="button" className="pill-btn pill-light pill-sm" style={{ padding: "2px 7px", fontSize: "11px" }} data-testid={`calAdd-${iso}`} aria-label={`Schedule on ${iso}`} onClick={() => act({ type: "ui/openDialog", id: "calendarDialog", payload: { date: iso } })}>+</button>
                  </div>
                  {dayEvs.length ? dayEvs.map((ev) => (
                    <div className={`cal-ev-chip ${ev.status}`} key={ev.id} data-testid={`cal-week-event-${ev.id}`} data-cal-drag-ev={ev.id}>
                      <div className="od-row" style={{ justifyContent: "space-between", gap: "4px" }}>
                        <span style={{ fontFamily: "var(--font-mono)", fontSize: "10.5px", fontWeight: 700 }}>{formatDisplayTime(ev.time)}</span>
                        <span className="od-cluster" style={{ "--od-gap": "2px" } as React.CSSProperties}>
                          {(ev.platforms || []).slice(0, 3).map((pid) => (
                            <PlatformMark key={pid} id={pid} size={9} />
                          ))}
                        </span>
                      </div>
                      <button type="button" style={{ textAlign: "left", fontWeight: 700, fontSize: "11.5px" }} className="od-clamp-2" data-testid={`cal-week-event-${ev.id}-title`} onClick={() => onOpenEvent(ev)}>{ev.title}</button>
                      <div className="od-row" style={{ justifyContent: "space-between", paddingTop: "3px" }}>
                        {ev.status !== "published" ? (
                          <button type="button" style={{ fontSize: "10px", fontWeight: 700, textDecoration: "underline" }} data-testid={`cal-week-event-${ev.id}-publish`} onClick={() => onPublish(ev)}>Publish</button>
                        ) : (
                          <span style={{ fontSize: "10px" }}>Live</span>
                        )}
                        <button type="button" style={{ fontSize: "10px", fontWeight: 700 }} data-testid={`cal-week-event-${ev.id}-studio`} onClick={() => onStudio(ev)}>Studio ›</button>
                      </div>
                    </div>
                  )) : (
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
            {agendaList.length ? agendaList.map((ev) => {
              const per = wb.personas.find((p) => p.id === ev.personaId) ?? wb.personas[0];
              return (
                <div className="card-subtle od-row" key={ev.id} data-testid={`cal-agenda-row-${ev.id}`} style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "12px" }}>
                  <div className="od-stack" style={{ "--od-gap": "4px", flex: "1 1 320px" } as React.CSSProperties}>
                    <div className="od-cluster">
                      <span className={`badge-pill ${ev.status === "published" ? "badge-active" : ev.status === "scheduled" ? "badge-sky" : "badge-neutral"}`}>{ev.status}</span>
                      <span style={{ fontFamily: "var(--font-mono)", fontSize: "12px" }}>{ev.date} {formatDisplayTime(ev.time)}</span>
                      <span className="badge-pill badge-neutral">{per?.name ?? "—"}</span>
                      {ev.bundleSummary ? <span className="badge-pill badge-violet">{ev.bundleSummary}</span> : null}
                      {(ev.platforms || []).map((pid) => (
                        <PlatformMark key={pid} id={pid} size={11} />
                      ))}
                    </div>
                    <strong style={{ fontSize: "14.5px" }}>{ev.title}</strong>
                    <span className="od-clamp-2" style={{ fontSize: "12.5px", color: "var(--ink-muted)" }}>{ev.body}</span>
                  </div>
                  <div className="od-cluster">
                    {ev.status !== "published" ? <button type="button" className="pill-btn pill-dark pill-sm" data-testid={`cal-agenda-publish-${ev.id}`} onClick={() => onPublish(ev)}>Publish Now</button> : null}
                    <button type="button" className="pill-btn pill-light pill-sm" data-testid={`cal-agenda-move-${ev.id}`} onClick={() => onMove(ev)}>+1d</button>
                    <button type="button" className="pill-btn pill-sky pill-sm" data-testid={`cal-agenda-studio-${ev.id}`} onClick={() => onStudio(ev)}>Open in Studio</button>
                    <button type="button" className="pill-btn pill-light pill-sm" data-testid={`cal-agenda-duplicate-${ev.id}`} onClick={() => onCopy(ev)}>Duplicate</button>
                    <button type="button" className="pill-btn pill-light pill-sm" data-testid={`cal-agenda-edit-${ev.id}`} onClick={() => onOpenEvent(ev)}>Edit</button>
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
                  {cell.dayEvs.map((ev) => (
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
                    />
                  ))}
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
          onClose={() => setPublishEventTarget(null)}
          onPublished={() => {
            act({ type: "calendar/publishEvent", eventId: publishEventTarget.id });
            act({ type: "ui/toast", text: `Published "${publishEventTarget.title}" to Bluesky` });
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
