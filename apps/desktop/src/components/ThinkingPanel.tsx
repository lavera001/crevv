/**
 * ThinkingPanel.tsx — Compact metadata strip for generation thinking panels.
 *
 * Surfaces:
 * 1. Self-check status (from Settings `lastSelfCheck` or live context readiness).
 * 2. Calendar schedule reasons that need attention (from `event.scheduleRun`).
 *
 * Keeps generation feedback concise while connecting writing/thinking state
 * directly to workspace health and scheduled publishing reasons.
 */

import type { CalendarEventWithDraft } from "./state/types";
import { navigateTo } from "./navigate";
import { useWorkbenchData, useWorkbenchDispatch } from "./state/WorkbenchProvider";
import { formatScheduleRunBadge } from "../lib/calendarScheduler";

const ATTENTION_STATES = new Set(["failed", "needs_reconcile", "missed", "awaiting_confirmation"]);

export function collectScheduleReasons(events: CalendarEventWithDraft[] | undefined): Array<{
  id: string;
  title: string;
  badge: string;
  reason: string;
}> {
  if (!Array.isArray(events)) return [];
  const items: Array<{ id: string; title: string; badge: string; reason: string }> = [];
  for (const ev of events) {
    const run = ev.scheduleRun;
    if (!run) continue;
    const isAttention = run.needsReconcile || ATTENTION_STATES.has(run.state);
    if (!isAttention && !run.reason) continue;
    const badge = formatScheduleRunBadge(run) ?? run.state;
    const reason =
      run.reason?.trim() ||
      (run.needsReconcile
        ? "Needs publish history check before retrying."
        : run.state === "awaiting_confirmation"
          ? "Due now — open Calendar to confirm publish."
          : run.state === "missed"
            ? "Scheduled window passed without publishing."
            : "Scheduled post needs attention.");
    items.push({ id: ev.id, title: ev.title || "Untitled post", badge, reason });
  }
  return items;
}

type Props = {
  testIdPrefix: string;
  personaName?: string;
  memoryCount?: number;
  /** CV-134: second-brain notes core injected into the last generation. */
  secondBrainNotes?: number;
};

export function ThinkingPanelMeta({ testIdPrefix, personaName, memoryCount, secondBrainNotes }: Props) {
  const wb = useWorkbenchData();
  const dispatch = useWorkbenchDispatch();
  const lastCheck = wb.settings.lastSelfCheck;
  const reasons = collectScheduleReasons(wb.calendar.events as CalendarEventWithDraft[]);

  const goNav = (nav: "settings" | "calendar") => {
    dispatch({ type: "nav/set", nav });
    navigateTo(nav);
  };

  return (
    <div
      className="thinking-panel-meta od-stack"
      data-testid={`${testIdPrefix}ThinkingMeta`}
      style={{
        width: "100%",
        "--od-gap": "4px",
        marginTop: "2px",
        padding: "6px 8px",
        borderRadius: "8px",
        border: "1px solid var(--rule-light)",
        background: "var(--ground-subtle)",
        fontSize: "11px",
        color: "var(--ink-muted)",
      } as React.CSSProperties}
    >
      <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "6px" }}>
        <span data-testid={`${testIdPrefix}SelfCheckSummary`}>
          <strong style={{ color: "var(--ink-ui)" }}>Self-check:</strong>{" "}
          {lastCheck
            ? `${lastCheck.passed} passed / ${lastCheck.failed} failed`
            : `Context ready${personaName ? ` · ${personaName}` : ""}${typeof memoryCount === "number" ? ` · ${memoryCount} memory rule${memoryCount === 1 ? "" : "s"}` : ""}${typeof secondBrainNotes === "number" && secondBrainNotes > 0 ? ` · ${secondBrainNotes} second-brain note${secondBrainNotes === 1 ? "" : "s"} in context` : ""}`}
        </span>
        <button
          type="button"
          className="home-path-linkbtn"
          data-testid={`${testIdPrefix}OpenSelfCheckBtn`}
          onClick={() => {
            dispatch({ type: "settings/setSection", section: "models" });
            goNav("settings");
          }}
        >
          Settings ›
        </button>
      </div>
      {reasons.length > 0 ? (
        <div className="od-stack" data-testid={`${testIdPrefix}ScheduleReasons`} style={{ "--od-gap": "2px" } as React.CSSProperties}>
          <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "6px" }}>
            <strong style={{ color: "var(--ink-ui)" }}>Schedule reasons ({reasons.length})</strong>
            <button
              type="button"
              className="home-path-linkbtn"
              data-testid={`${testIdPrefix}OpenScheduleBtn`}
              onClick={() => goNav("calendar")}
            >
              Calendar ›
            </button>
          </div>
          {reasons.slice(0, 2).map((item) => (
            <div key={item.id} className="od-truncate" data-testid={`${testIdPrefix}ScheduleReason-${item.id}`}>
              <span className="badge-pill badge-neutral" style={{ fontSize: "9.5px", padding: "0 5px", marginRight: "5px" }}>
                {item.badge}
              </span>
              <strong>{item.title}:</strong> {item.reason}
            </div>
          ))}
          {reasons.length > 2 ? (
            <span style={{ color: "var(--ink-subtle)" }}>+{reasons.length - 2} more in Calendar</span>
          ) : null}
        </div>
      ) : (
        <div data-testid={`${testIdPrefix}ScheduleReasons`} style={{ color: "var(--ink-subtle)" }}>
          <strong style={{ color: "var(--ink-ui)" }}>Schedule:</strong> No blocking schedule reasons.
        </div>
      )}
    </div>
  );
}
