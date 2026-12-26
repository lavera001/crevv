/*
 * project.css.ts — Project 工作台样式（原型 CSS 按类名原样移植）
 *
 * 由原型 <style> 按类名抽取（保持源顺序与 @media 包裹），规则正文未改。
 * 只负责本页专属样式；注入由 styles.ts 完成。
 */

export const projectCss = `
.project-bundle-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.project-space-grid { display: grid; grid-template-columns: minmax(0, 1.32fr) minmax(320px, 1fr); gap: 18px; align-items: start; }
.project-copilot-panel { position: sticky; top: 84px; height: calc(100vh - 108px); min-height: 460px; max-height: calc(100vh - 108px); display: flex; flex-direction: column; gap: 12px; }
.project-copilot-panel > :not(.project-copilot-stream) { flex-shrink: 0; }
.project-copilot-stream { flex: 1 1 auto; min-height: 0; overflow-y: auto; display: flex; flex-direction: column; gap: 10px; padding-right: 4px; }
@media (max-width: 1120px) {
.project-bundle-grid { grid-template-columns: 1fr; }
.studio-grid, .project-space-grid { grid-template-columns: 1fr; }
.project-copilot-panel { position: static; height: auto; max-height: none; min-height: 400px; }
}

/* ---- 原型写在内联 style 里的尺寸，按类名落地（TSX 不写字面量） ---- */
.project-left { --od-gap: 16px; }
.project-head-card { --od-gap: 12px; }
.project-head-row { justify-content: space-between; flex-wrap: wrap; gap: 10px; }
.project-head-main { flex: 1; min-width: 220px; }
.project-badges { --od-gap: 6px; margin-bottom: 6px; }
.prj-title-input { font-family: var(--font-display); font-size: 19px; font-weight: 700; padding: 6px 10px; }
.project-head-actions { --od-gap: 8px; }
.project-readiness { --od-gap: 6px; }
.project-readiness-head { justify-content: space-between; }
.prj-readiness-label { font-size: 11.5px; font-weight: 700; color: var(--ink-muted); }
.prj-readiness-count { font-size: 11px; color: var(--ink-subtle); }
.prj-milestone { padding: 3px 9px; font-size: 11px; }
.prj-locks-label { font-size: 11.5px; font-weight: 700; color: var(--ink-muted); }
.project-bundle-grid > .card { --od-gap: 8px; }
.project-card-head { justify-content: space-between; }
.prj-card-title { font-size: 13px; font-weight: 700; }
.prj-card-sub { font-size: 12.5px; color: var(--ink-muted); }
.prj-carousel-img { max-height: 130px; min-height: 130px; border-radius: 10px; background: var(--ground-subtle); }
.prj-tag { font-size: 11px; padding: 2px 7px; }
.prj-row { justify-content: space-between; padding: 7px 10px; }
.prj-row-main { --od-gap: 8px; min-width: 0; }
.prj-row-title { font-size: 12.5px; font-weight: 600; }
.prj-row-btn { padding: 2px 8px; font-size: 11px; }
.prj-row-btn-wide { width: 100%; text-align: left; }
.prj-date-badge { font-size: 10px; }
.prj-empty-note { font-size: 12px; }
.copilot-head { flex-shrink: 0; justify-content: space-between; padding-bottom: 8px; border-bottom: 1px solid var(--rule-soft); }
.copilot-head-title { font-size: 14.5px; }
.copilot-head-sub { font-size: 11.5px; color: var(--ink-muted); }
.copilot-msg { padding: 10px 12px; border-radius: 12px; font-size: 13px; background: var(--ground-subtle); color: var(--ink-primary); border: 1px solid var(--rule-light); }
.copilot-msg.user { background: #1f1f1f; color: #f5f5f5; }
.copilot-msg-author { font-size: 10.5px; font-weight: 700; opacity: 0.7; margin-bottom: 3px; }
.copilot-msg-text { white-space: pre-line; }
.copilot-chip { padding: 3px 9px; font-size: 11px; }
.copilot-input-row { flex-shrink: 0; gap: 8px; padding-top: 8px; border-top: 1px solid var(--rule-soft); }
`;
