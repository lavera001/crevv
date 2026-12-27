/*
 * workflows.css.ts — Workflows 页样式（原型 CSS 按类名原样移植）
 *
 * 由原型 <style> 抽取（保持源顺序），规则正文未改。覆盖：闭环 stepper 与
 * 运行反馈（原型 L945-954）、⋯ 菜单与运行行（原型 L1422-1428，其中
 * .composer-popover.drop-down 与 home.css.ts 同值重复——原型该规则即在此段，
 * 页面自足性优先）、stepper 的 1120px 折叠（原型 L1081 @media 段内该网格的
 * 单列规则）。composer-popover / popover-option 基础在 home.css.ts，
 * seg-tabs / seg-tab 在 shell.css.ts。
 */

export const workflowsCss = `
/* Workflows Stepper */
.wf-stepper { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 8px; }
.wf-stage-pill {
  padding: 9px 11px; border-radius: 12px; border: 1px solid var(--rule-light);
  background: var(--ground-subtle); display: flex; flex-direction: column; gap: 2px; font-size: 12px;
}
.wf-stage-pill.active { border-color: var(--sky-accent); background: var(--sky-soft); }
.wf-stage-pill.done { border-color: rgba(148, 201, 74, 0.45); background: var(--active-bg); }
.dry-run-card { background: var(--ground-subtle); border: 1px solid var(--rule-mid); border-radius: 12px; padding: 12px 14px; display: flex; flex-direction: column; gap: 8px; }
.receipt-strip { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px; padding: 9px 12px; border: 1px solid var(--rule-light); border-left: 3px solid var(--sky-accent); border-radius: 10px; background: var(--ground-white); }

/* Workflows: actions split into a primary line and a ... menu */
.wf-head-row { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px; }
.wf-head-inputs { display: flex; align-items: center; }
.wf-head-inputs .input {
  height: 30px;
  min-height: 30px;
  line-height: 1;
  box-sizing: border-box;
  padding-top: 0;
  padding-bottom: 0;
}
.wf-head-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.wf-head-actions .badge-pill,
.wf-head-actions .pill-btn,
.wf-head-actions .wf-auto-approve-label,
.wf-head-actions #wfMoreBtn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 30px;
  min-height: 30px;
  line-height: 1;
  box-sizing: border-box;
  padding-top: 0;
  padding-bottom: 0;
}
.wf-auto-approve-label { gap: 6px; cursor: pointer; }
.wf-auto-approve-label input[type="checkbox"] { margin: 0 !important; }
.wf-more-anchor { position: relative; display: inline-flex; align-items: center; }
.composer-popover.drop-down { bottom: auto; top: calc(100% + 8px); }
.wf-more-menu { width: 236px; min-width: 236px; padding: 8px; }
.wf-more-menu .popover-option { justify-content: flex-start; gap: 9px; font-size: 12.5px; }
.wf-more-sep { height: 1px; background: var(--rule-soft); margin: 6px 4px; }
.wf-run-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.wf-step-status-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 11.5px;
  color: var(--ink-muted);
  padding-top: 4px;
  border-top: 1px dashed var(--rule-soft);
}
.wf-alert-card {
  background: var(--ground-subtle);
  border: 1px solid var(--amber-accent);
  border-radius: 10px;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 12px;
  color: var(--ink-ui);
}
.wf-error-text { color: var(--danger, #c62828); }
.wf-warn-text { color: var(--amber, #9a6700); }

@media (max-width: 1120px) {
  .wf-stepper { grid-template-columns: 1fr; }
}
`;
