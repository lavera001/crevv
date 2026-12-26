/*
 * campaigns.css.ts — Campaigns 页样式（原型 CSS 按类名原样移植）
 *
 * 由原型 <style> 抽取（保持源顺序，同名规则靠后者覆盖靠前者），规则正文未改。
 * 覆盖：批量计划构建器全段（原型 L1128-1166）、slot 行尺寸后置修正
 * （原型 L1365-1368，级联压过基础段）、两条响应式折叠（原型 L1174-1176 /
 * L1196-1198）。attach-chip 在 home.css.ts，pill/badge/input 原语在 shell.css.ts。
 */

export const campaignsCss = `
/* ---- Campaigns / batch plan builder ---- */
.campaign-shell { display: grid; grid-template-columns: 286px minmax(0, 1fr); gap: 16px; align-items: start; }
.campaign-list { position: sticky; top: 84px; }
.camp-plan-card {
  display: flex; flex-direction: column; gap: 3px; width: 100%; text-align: left; cursor: pointer;
  padding: 10px 11px; border-radius: var(--radius-inner);
  border: 1px solid var(--rule-light); background: var(--ground-white);
}
.camp-plan-card:hover { border-color: var(--rule-mid); }
.camp-plan-card.active { border-color: var(--sky-accent); background: var(--sky-soft); }
.camp-plan-meta { font-size: 11px; color: var(--ink-muted); }
.camp-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; align-items: start; }
.plan-facts { display: flex; flex-wrap: wrap; gap: 4px 14px; font-size: 11.5px; color: var(--ink-muted); }
.plan-facts span { display: inline-flex; align-items: center; gap: 5px; }
.plan-stepper { display: flex; flex-wrap: wrap; gap: 6px; padding-top: 8px; border-top: 1px solid var(--rule-soft); }
.plan-step { display: inline-flex; align-items: center; gap: 6px; font-size: 11px; font-weight: 600; color: var(--ink-subtle); padding: 3px 9px; border-radius: var(--radius-pill); background: var(--ground-subtle); }
.plan-step.done { color: var(--sky-ink); background: var(--sky-soft); }
.plan-step-num { font-family: var(--font-mono); font-size: 10.5px; opacity: 0.75; }
.plan-inputs { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
.plan-inputs label { display: flex; flex-direction: column; gap: 4px; font-size: 11px; font-weight: 600; color: var(--ink-muted); }
.plan-cadence-line { display: flex; justify-content: space-between; flex-wrap: wrap; gap: 6px; padding: 7px 10px; border-radius: var(--radius-chip); background: var(--ground-subtle); font-size: 12px; }
.plan-cadence-line span { color: var(--ink-muted); font-family: var(--font-mono); font-size: 11px; }
.plan-grid-card { grid-column: 1 / -1; }
.plan-channel-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; }
.plan-day-list { display: flex; flex-direction: column; gap: 4px; max-height: 360px; overflow-y: auto; }
.plan-day-row { display: grid; grid-template-columns: 78px minmax(0, 1fr); gap: 8px; align-items: center; padding: 5px 0; border-bottom: 1px dashed var(--rule-soft); }
.plan-day-label { display: flex; flex-direction: column; }
.plan-day-label strong { font-family: var(--font-mono); font-size: 11.5px; }
.plan-day-label span { font-size: 10px; color: var(--ink-subtle); }
.plan-day-slots { display: flex; flex-wrap: wrap; gap: 4px; }
.plan-slot {
  display: inline-flex; align-items: center; gap: 4px; padding: 2px 7px; border-radius: var(--radius-pill);
  font-family: var(--font-mono); font-size: 10px; border: 1px solid var(--rule-light); background: var(--ground-white); color: var(--ink-ui);
}
.plan-slot em { font-style: normal; font-family: var(--font-sans); font-size: 10px; color: var(--ink-subtle); }
.plan-slot.ghost { border-style: dashed; background: transparent; color: var(--ink-subtle); }
.plan-slot.draft { border-color: var(--rule-mid); background: var(--ground-subtle); }
.plan-slot.sched { border-color: var(--sky-selected); background: var(--sky-soft); color: var(--sky-ink); }
.plan-slot.sent { border-color: transparent; background: var(--active-bg); color: var(--active-ink); }

/* Campaign slot lines: 9px status text on charcoal was below readable. */
.plan-step { font-size: 10.5px; }
.plan-step-num { font-size: 10.5px; opacity: 0.9; }
.plan-slot em { font-size: 10px; }

@media (max-width: 1120px) {
  .campaign-shell { grid-template-columns: 1fr; }
  .campaign-list { position: static; }
  .camp-grid { grid-template-columns: 1fr; }
}
@media (max-width: 720px) {
  .plan-inputs { grid-template-columns: 1fr; }
  .plan-day-row { grid-template-columns: 1fr; }
  .plan-channel-grid { grid-template-columns: 1fr; }
}
`;
