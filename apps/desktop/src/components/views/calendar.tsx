/**
 * calendar.tsx — 施工图 §2.6 的排期日历
 *
 * 负责：计划条、3 张 KPI、视图/筛选控件与 month 7×5 日历格、week 七格、
 * agenda 列表，以及筛选无结果/空档态。
 * 不负责：真实排期写入、bridge、路由与三态机制。
 * 存在理由：月视图保留日历格、不切整页空态，是原型明确语义；共享日历骨架
 * 能让 KPI/筛选栏在切视图时不跳动。
 */

import { MOCK_CALENDAR } from "../../bridge-contract.draft";
import { colors, radius, spacing, type as typeTokens } from "../../tokens";
import { PageStates } from "../ui/PageStates";
import { ActionButton, Block, Chip, PageFrame, Panel, TriggerBar, stateFlags, type ViewState } from "./shared";

const ERROR = "日历数据加载失败：请确认 crevv-core 正在运行";
const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

function SkeletonCalendar() {
  return (
    <div data-testid="calendar-skeleton" style={{ display: "grid", gap: spacing.lg }}>
      <Block w="100%" h={28} id="skeleton-cal-plan" />
      <div data-testid="skeleton-cal-kpis" style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: spacing.md }}>
        {[0, 1, 2].map((i) => <Block key={i} w="100%" h={56} />)}
      </div>
      <div style={{ display: "flex", gap: spacing.sm }}><Block w={100} h={24} /><Block w={100} h={24} /><Block w={140} h={24} /></div>
      <div data-testid="skeleton-cal-grid" style={{ display: "grid", gridTemplateColumns: "repeat(7,1fr)", gap: 1 }}>
        {Array.from({ length: 35 }, (_, i) => (
          <div key={i} style={{ minHeight: 118, background: colors.groundSubtle, border: `1px solid ${colors.ruleSoft}` }} />
        ))}
      </div>
    </div>
  );
}

export function CalendarView({ state = "populated" }: { state?: ViewState }) {
  const populated = (
    <div style={{ display: "grid", gap: spacing.lg }}>
      <div data-testid="cal-plan-strip" style={{ display: "flex", gap: spacing.sm }}>
        <Chip id="cal-plan-active">One-Lens 35mm Week</Chip><Chip>+ 新建计划</Chip>
      </div>
      <div data-testid="cal-kpi-strip" style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: spacing.md }}>
        {[["Scheduled", "02"], ["Published", "01"], ["Draft", "01"]].map(([label, value]) => (
          <Panel key={label} id={`cal-kpi-${label}`}>
            <div style={{ fontSize: typeTokens.kpi, color: colors.accent }}>{value}</div>
            <div style={{ color: colors.inkMuted, fontSize: typeTokens.micro }}>{label}</div>
          </Panel>
        ))}
      </div>
      <div data-testid="cal-controls" style={{ display: "flex", gap: spacing.sm }}>
        <Chip id="cal-view-month">month</Chip><Chip>week</Chip><Chip>agenda</Chip><Chip>Status · all</Chip><Chip>Persona · all</Chip>
      </div>
      <div data-testid="cal-month-grid" style={{ display: "grid", gridTemplateColumns: "repeat(7,1fr)", gap: 1 }}>
        {WEEKDAYS.map((day) => (
          <div key={day} style={{ minHeight: 28, color: colors.inkMuted, fontSize: typeTokens.micro }}>{day}</div>
        ))}
        {Array.from({ length: 35 }, (_, i) => (
          <div
            key={i}
            data-testid={`cal-cell-${i}`}
            style={{ minHeight: 118, background: colors.surfaceCard, border: `1px solid ${colors.ruleSoft}`, padding: spacing.xs, borderRadius: radius.small }}
          >
            {i === 15 ? (
              <div data-testid="cal-event-1" style={{ background: colors.accentTint12, borderRadius: radius.small, padding: spacing.xs, fontSize: typeTokens.micro }}>
                {MOCK_CALENDAR.events[0].title}
              </div>
            ) : (
              <span style={{ color: colors.inkSubtle, fontSize: typeTokens.micro }}>空档</span>
            )}
          </div>
        ))}
      </div>
    </div>
  );

  return (
    <PageFrame id="calendar" title="Calendar" subtitle="Plan · Schedule · Publish">
      <TriggerBar
        items={[
          ["calendarDialog", "calNewPostBtn", "New post"],
          ["calendarDialog", "openCalEvent", "Open event"],
        ]}
      />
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
