/*
 * calendar.css.ts — Calendar 页样式（原型 CSS 按类名原样移植）
 *
 * 由原型 <style> 按类名抽取（保持源顺序，同名规则靠后者覆盖靠前者），规则正文
 * 未改；.dot-status 已在 shell.css.ts，此处不重复。响应式断点（767/920/520）
 * 逐字来自原型。只负责本页专属样式；注入由 styles.ts 完成。
 */

export const calendarCss = `
/* Calendar (Clean Uncluttered Month, Dynamic Week, Agenda) */
.cal-kpi-strip { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }

.cal-kpi-btn { text-align: left; cursor: pointer; transition: border-color 140ms ease, box-shadow 140ms ease; }

.cal-kpi-btn.active { border-color: var(--sky-accent); box-shadow: 0 0 0 2px rgba(195, 254, 19, 0.14); }

.cal-board-scroll { overflow-x: auto; }

.cal-weekdays { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 6px; margin-bottom: 6px; text-align: center; font-size: 11.5px; font-weight: 700; color: var(--ink-muted); min-width: 700px; }

.cal-grid { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 6px; min-width: 700px; }

.cal-week-grid { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 8px; }

.cal-cell {
  min-height: 118px; border: 1px solid var(--rule-light); border-radius: 12px; padding: 7px;
  background: var(--ground-white); display: flex; flex-direction: column; gap: 5px;
  min-width: 0; transition: border-color 140ms ease, background 140ms ease;
}

.cal-cell.muted { background: var(--ground-subtle); color: var(--ink-subtle); opacity: 0.65; }

.cal-cell.today { border-color: var(--sky-accent); background: rgba(195, 254, 19, 0.06); box-shadow: inset 0 0 0 1px rgba(195, 254, 19, 0.18); }

.cal-cell.drag-over { border-color: var(--sky-accent); background: var(--sky-soft); }

.cal-cell-weekday-mobile { display: none; font-size: 10.5px; font-weight: 700; color: var(--ink-subtle); }

.cal-ev-chip {
  width: 100%; text-align: left; padding: 6px 7px; border-radius: 8px; font-size: 11px; font-weight: 600;
  border: 1px solid var(--rule-light); background: var(--ground-subtle);
  display: flex; flex-direction: column; gap: 3px; cursor: pointer; min-width: 0;
  transition: border-color 130ms ease, box-shadow 130ms ease;
}

.cal-ev-chip:hover { border-color: var(--sky-accent); box-shadow: 0 3px 8px rgba(0, 0, 0, 0.50); }

.cal-ev-chip .cal-chip-actions { display: none; align-items: center; justify-content: space-between; gap: 4px; padding-top: 3px; margin-top: 2px; border-top: 1px dashed rgba(255, 255, 255, 0.14); }

.cal-ev-chip:hover .cal-chip-actions, .cal-ev-chip:focus-within .cal-chip-actions { display: flex; }

.cal-ev-chip.scheduled { background: var(--sky-soft); border-color: var(--sky-selected); color: var(--sky-ink); }

.cal-ev-chip.published { background: var(--active-bg); border-color: rgba(148, 201, 74, 0.45); color: var(--active-ink); }

/* ---- Calendar plan strip ---- */
.cal-plan-strip { padding: 12px 14px; }

.cal-plan-row { display: flex; justify-content: space-between; flex-wrap: wrap; gap: 10px; align-items: center; padding: 8px 0; border-top: 1px solid var(--rule-soft); }

.cal-kpi-btn.active { box-shadow: 0 0 0 2px rgba(195, 254, 19, 0.28); }

/* Audit pass — calendar cell header hit areas & legibility floor. */
.cal-cell > .od-row:first-child { align-items: center; gap: 4px; }

.cal-cell-date {
  flex: 0 0 auto; min-width: 26px; height: 24px; padding: 0 3px;
  display: inline-flex; align-items: center; justify-content: center;
  border-radius: 6px; font-size: 12px; font-weight: 700; color: var(--ink-primary);
  font-variant-numeric: tabular-nums;
}

.cal-cell-date:hover { background: var(--ground-rail); }

.cal-cell-add {
  flex: 0 0 auto; width: 24px; height: 24px; border-radius: 6px;
  display: inline-flex; align-items: center; justify-content: center;
  color: var(--ink-subtle); opacity: 0.75;
  transition: opacity 140ms ease, background 140ms ease, color 140ms ease;
}

.cal-cell:hover .cal-cell-add, .cal-cell-add:focus-visible { opacity: 1; }

.cal-cell-add:hover { background: var(--ground-rail); color: var(--ink-primary); }

.cal-today-badge { font-size: 10px; padding: 2px 7px; }

@media (max-width: 767px) {
  .cal-weekdays, .cal-cell.muted { display: none; }
  .cal-grid, .cal-week-grid { min-width: 0; grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .cal-cell-weekday-mobile { display: inline; }
}

@media (max-width: 920px) {
  .cal-kpi-strip { grid-template-columns: 1fr; }
  .cal-grid, .cal-week-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}

@media (max-width: 520px) {
  .cal-grid, .cal-week-grid { grid-template-columns: 1fr; }
}
`;
