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
import { PageStates } from "../ui/PageStates";
import { DialogTrigger } from "../dialogs/Trigger";
import { PLATFORM_NAME, PlatformMark, UiIcon } from "../icons";
import { navigateTo } from "../navigate";
import { ActionButton, Block, PageFrame, stateFlags, type ViewState } from "./shared";

const ERROR = "日历数据加载失败：请确认 crevv-core 正在运行";

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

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
function KpiStrip({ events, statusFilter }: { events: CalendarEvent[]; statusFilter: string }) {
  const cnt = (st: string) => events.filter((e) => e.status === st).length;
  const cards: Array<{ key: string; label: string; value: number; badgeCls: string; badge: string }> = [
    { key: "scheduled", label: "Scheduled Queue", value: cnt("scheduled"), badgeCls: "badge-sky", badge: statusFilter === "scheduled" ? "Filtered" : "Upcoming" },
    { key: "published", label: "Published Live", value: cnt("published"), badgeCls: "badge-active", badge: statusFilter === "published" ? "Filtered" : "Analytics Synced" },
    { key: "draft", label: "Draft Slots", value: cnt("draft"), badgeCls: "badge-neutral", badge: statusFilter === "draft" ? "Filtered" : "Drag to move" },
  ];
  return (
    <>
      {cards.map((c) => (
        <button type="button" key={c.key} className={`card cal-kpi-btn od-row${statusFilter === c.key ? " active" : ""}`} style={{ justifyContent: "space-between", padding: "12px 16px" }}>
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
function EventChip({ ev, testid }: { ev: CalendarEvent; testid: string }) {
  const published = ev.status === "published";
  return (
    <div className={`cal-ev-chip ${ev.status}`} draggable data-testid={testid}>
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
      <button type="button" className="od-truncate" style={{ width: "100%", textAlign: "left", fontWeight: 700 }}>
        {ev.title}
      </button>
      <div className="cal-chip-actions">
        {published ? (
          <span style={{ fontSize: "10.5px", opacity: 0.75 }}>Live</span>
        ) : (
          <button type="button" style={{ fontSize: "10.5px", fontWeight: 700, textDecoration: "underline" }} data-testid={`${testid}-publish`}>
            Publish
          </button>
        )}
        <button type="button" style={{ fontSize: "10.5px", fontWeight: 700 }} title="Move +1 day">+1d</button>
        <button type="button" style={{ fontSize: "10.5px", fontWeight: 700 }}>Studio ›</button>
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
  const wb = MOCK_WORKBENCH;
  const cal = MOCK_CALENDAR;
  const plans = wb.campaigns;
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
          const counts = { draft: 0, published: 0, total: 0 }; // 原型 planSlots 默认未写入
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
                <button type="button" className="pill-btn pill-light pill-sm">Prepare schedule</button>
                <button type="button" className="pill-btn pill-dark pill-sm">Confirm &amp; Publish</button>
              </div>
            </div>
          );
        })}
      </div>
      <div className="cal-kpi-strip" data-testid="cal-kpi-strip">
        <KpiStrip events={cal.events} statusFilter={cal.statusFilter ?? "all"} />
      </div>
      <div className="card" style={{ padding: "14px 16px" }}>
        <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "10px" }}>
          <div className="od-cluster">
            <button type="button" className="pill-btn pill-light pill-sm" aria-label="Previous">‹</button>
            <strong style={{ fontSize: "15px", minWidth: "155px", textAlign: "center" }} data-testid="cal-month-label">{headerLabel}</strong>
            <button type="button" className="pill-btn pill-light pill-sm" aria-label="Next">›</button>
            <button type="button" className="pill-btn pill-outline pill-sm">Today</button>
            <div className="seg-tabs">
              <button type="button" className={`seg-tab${cal.viewMode === "month" ? " active" : ""}`} data-testid="cal-view-month">Month</button>
              <button type="button" className={`seg-tab${cal.viewMode === "week" ? " active" : ""}`}>Week</button>
              <button type="button" className={`seg-tab${cal.viewMode === "agenda" ? " active" : ""}`}>Agenda</button>
            </div>
          </div>
          <div className="od-cluster">
            <input className="input" type="search" value={cal.searchQuery ?? ""} placeholder="Search posts..." style={{ width: "140px", padding: "6px 10px" }} readOnly />
            <select className="select" aria-label="Filter by Persona" style={{ width: "auto", padding: "6px 10px" }} defaultValue={cal.personaFilter ?? "all"}>
              <option value="all">All Personas</option>
              {wb.personas.map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
            <select className="select" aria-label="Filter by Channel" style={{ width: "auto", padding: "6px 10px" }} defaultValue={cal.platformFilter ?? "all"}>
              <option value="all">All Channels</option>
              {MOCK_DESTINATIONS.map((d) => (
                <option key={d.id} value={d.id}>{PLATFORM_NAME[d.id] ?? d.id}</option>
              ))}
            </select>
            <select className="select" aria-label="Filter by Status" style={{ width: "auto", padding: "6px 10px" }} defaultValue={cal.statusFilter ?? "all"}>
              <option value="all">All Statuses</option>
              <option value="scheduled">Scheduled</option>
              <option value="published">Published</option>
              <option value="draft">Draft</option>
            </select>
            <button type="button" className="pill-btn pill-sky pill-sm">
              <UiIcon name="sparkles" size={12} /> Auto-Slot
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
                <div className={`cal-cell${cell.iso === cal.todayIso ? " today" : ""}`} data-cal-cell-date={cell.iso} key={cell.iso}>
                  <div className="od-row" style={{ justifyContent: "space-between" }}>
                    <button type="button" className="cal-cell-date">
                      {cell.day} <span className="cal-cell-weekday-mobile">{DAY_LABELS[cell.wdIdx]}</span>
                    </button>
                    <div className="od-cluster" style={{ "--od-gap": "4px" } as React.CSSProperties}>
                      {cell.iso === cal.todayIso ? <span className="badge-pill badge-sky cal-today-badge">Today</span> : null}
                      <button type="button" className="cal-cell-add" aria-label={`Schedule on ${cell.iso}`}>
                        <UiIcon name="plus" size={12} />
                      </button>
                    </div>
                  </div>
                  {cell.dayEvs.map((ev) => (
                    <EventChip key={ev.id} ev={ev} testid={`cal-event-${ev.id.replace("ev-", "")}`} />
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
