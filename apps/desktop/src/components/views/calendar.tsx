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
import { MOCK_CALENDAR, MOCK_DESTINATIONS, MOCK_WORKBENCH, type Campaign, type CalendarEvent } from "../../bridge-contract.draft";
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
import type { WorkbenchAction } from "../state/actions";
import { PageStates } from "../ui/PageStates";
import { DialogTrigger } from "../dialogs/Trigger";
import { PLATFORM_NAME, PlatformMark, UiIcon } from "../icons";
import { navigateTo } from "../navigate";
import { ActionButton, Block, PageFrame, stateFlags, type ViewState } from "./shared";

const ERROR = "日历数据加载失败：请确认 crevv-core 正在运行";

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
  const [y, m, d] = (plan.startDate || MOCK_CALENDAR.todayIso).split("-").map(Number);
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

function planPersona(plan: Campaign) {
  return MOCK_WORKBENCH.personas.find((p) => p.id === plan.personaId) ?? MOCK_WORKBENCH.personas[0];
}

function planChannelSummary(plan: Campaign): { confirmed: number; total: number } {
  const per = planPersona(plan);
  const confirmed = (plan.platforms || []).filter((pid) => Boolean(per.accounts?.[pid]?.connected)).length;
  return { confirmed, total: (plan.platforms || []).length };
}

/// 原型 formatDisplayTime()：默认 24 小时制。
function formatDisplayTime(timeStr: string): string {
  if (!timeStr) return "";
  const m = String(timeStr).trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return String(timeStr);
  return `${String(Number(m[1])).padStart(2, "0")}:${m[2]}`;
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
  const wb = (store ?? MOCK_WORKBENCH) as unknown as typeof store & object;
  const act = (a: WorkbenchAction) => dispatch?.(a);
  const cal = wb.calendar;
  const plans = store?.plans ?? MOCK_WORKBENCH.campaigns;
  const stamp = () => Date.now().toString(36);

  /// C12：原型 writePlanSlots() —— 按 startDate × days × perDay 生成计划槽，
  /// 先清除该计划旧槽，再写回共享日历（id 由调用方生成，reducer 纯函数）。
  const writePlanSlots = (plan: Campaign, status: "draft" | "published") => {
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
    act({ type: "calendar/writePlanSlots", planId: plan.id, status, events, preparedAt: status === "draft" ? "Prepared just now" : "Sent just now" });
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

  const headerLabel = `${MONTH_NAMES[cal.month]} ${cal.year}`;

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
          const ch = planChannelSummary(plan);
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
                <button type="button" className="pill-btn pill-dark pill-sm" data-testid={`cal-plan-publish-${plan.id}`} onClick={() => writePlanSlots(plan, "published")}>Confirm &amp; Publish</button>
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
            <button type="button" className="pill-btn pill-light pill-sm" aria-label="Previous" data-testid="calPrevMonth" onClick={() => act({ type: "calendar/setMonth", year: cal.month === 0 ? cal.year - 1 : cal.year, month: cal.month === 0 ? 11 : cal.month - 1 })}>‹</button>
            <strong style={{ fontSize: "15px", minWidth: "155px", textAlign: "center" }} data-testid="cal-month-label">{headerLabel}</strong>
            <button type="button" className="pill-btn pill-light pill-sm" aria-label="Next" data-testid="calNextMonth" onClick={() => act({ type: "calendar/setMonth", year: cal.month === 11 ? cal.year + 1 : cal.year, month: cal.month === 11 ? 0 : cal.month + 1 })}>›</button>
            <button type="button" className="pill-btn pill-outline pill-sm" data-testid="calToday" onClick={() => act({ type: "calendar/setMonth", year: Number(cal.todayIso.slice(0, 4)), month: Number(cal.todayIso.slice(5, 7)) - 1 })}>Today</button>
            <div className="seg-tabs">
              <button type="button" className={`seg-tab${cal.viewMode === "month" ? " active" : ""}`} data-testid="cal-view-month" onClick={() => act({ type: "calendar/setView", viewMode: "month" })}>Month</button>
              <button type="button" className={`seg-tab${cal.viewMode === "week" ? " active" : ""}`} data-testid="cal-view-week" onClick={() => act({ type: "calendar/setView", viewMode: "week" })}>Week</button>
              <button type="button" className={`seg-tab${cal.viewMode === "agenda" ? " active" : ""}`} data-testid="cal-view-agenda" onClick={() => act({ type: "calendar/setView", viewMode: "agenda" })}>Agenda</button>
            </div>
          </div>
          <div className="od-cluster">
            <input className="input" type="search" value={cal.searchQuery ?? ""} placeholder="Search posts..." style={{ width: "140px", padding: "6px 10px" }} data-testid="calSearch" onChange={(e) => act({ type: "calendar/setFilter", key: "searchQuery", value: e.target.value })} />
            <select className="select" aria-label="Filter by Persona" style={{ width: "auto", padding: "6px 10px" }} value={cal.personaFilter ?? "all"} data-testid="calPersonaFilter" onChange={(e) => act({ type: "calendar/setFilter", key: "personaFilter", value: e.target.value })}>
              <option value="all">All Personas</option>
              {wb.personas.map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
            <select className="select" aria-label="Filter by Channel" style={{ width: "auto", padding: "6px 10px" }} value={cal.platformFilter ?? "all"} data-testid="calPlatformFilter" onChange={(e) => act({ type: "calendar/setFilter", key: "platformFilter", value: e.target.value })}>
              <option value="all">All Channels</option>
              {MOCK_DESTINATIONS.map((d) => (
                <option key={d.id} value={d.id}>{PLATFORM_NAME[d.id] ?? d.id}</option>
              ))}
            </select>
            <select className="select" aria-label="Filter by Status" style={{ width: "auto", padding: "6px 10px" }} value={cal.statusFilter ?? "all"} data-testid="calStatusFilter" onChange={(e) => act({ type: "calendar/setFilter", key: "statusFilter", value: e.target.value })}>
              <option value="all">All Statuses</option>
              <option value="scheduled">Scheduled</option>
              <option value="published">Published</option>
              <option value="draft">Draft</option>
            </select>
            <button type="button" className="pill-btn pill-sky pill-sm" data-testid="calAutoSlot" onClick={() => act({ type: "ui/toast", text: "Auto-Slot (demo — real scheduling belongs to CV-54)" })}>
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
                    <button type="button" className="cal-cell-date">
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
      onOpen={() => act({ type: "ui/openDialog", id: "calendarDialog", payload: { editingId: ev.id } })}
      onPublish={() => act({ type: "calendar/publishEvent", eventId: ev.id })}
      onMove={() => {
        const [y, m, d] = ev.date.split("-").map(Number);
        const dt = new Date(y, m - 1, d + 1);
        const iso = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
        act({ type: "calendar/moveEvent", eventId: ev.id, date: iso });
      }}
      onCopy={() => act({ type: "calendar/copyEvent", eventId: ev.id, newId: `ev-copy-${ev.id.replace(/^ev-/, "")}-${stamp()}` })}
      onStudio={() => act({ type: "ui/openDialog", id: "calendarDialog", payload: { editingId: ev.id, openStudio: true } })}
      onDragDay={(iso) => act({ type: "calendar/moveEvent", eventId: ev.id, date: iso })}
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
    </div>
  );

  return (
    <PageFrame id="calendar" title="Calendar" subtitle="Month, dynamic Week & Agenda queue · publishes need your confirmation">
      <PageStates
        {...stateFlags(state, ERROR)}
        emptyTitle="当前筛选下没有排期。"
        emptyBody="Month 视图保留日历格；Agenda 视图在筛选无结果时显示本空态。"
        emptyActions={<ActionButton id="cal-reset-filters">重置筛选</ActionButton>}
        skeleton={<SkeletonCalendar />}
      >
        {populated}
      </PageStates>
    </PageFrame>
  );
}
