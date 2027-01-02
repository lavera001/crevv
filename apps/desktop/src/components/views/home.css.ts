/*
 * home.css.ts — Home 页样式（原型 CSS 按类名原样移植）
 *
 * 由原型 <style> 按类名抽取（保持源顺序与 @media 包裹），规则正文未改。
 * 只负责本页专属样式；注入由 styles.ts 完成。
 */

export const homeCss = `
h1, h2, h3, .wordmark, .page-title, .home-hero-title { font-family: var(--font-display); }
.home-stage { max-width: 880px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; }
.home-thread-bar { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.thread-chips { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.thread-chip {
  display: inline-flex; align-items: center; gap: 6px; padding: 5px 11px;
  border-radius: var(--radius-pill); border: 1px solid var(--rule-light);
  background: var(--ground-white); font-size: 12.5px; font-weight: 500; color: var(--ink-ui);
}
.thread-chip.active { background: var(--sky-soft); border-color: var(--sky-selected); color: var(--sky-ink); font-weight: 600; }
.home-hero { text-align: center; padding: 14px 12px 4px; }
.home-hero-title { font-size: clamp(24px, 3vw, 33px); font-weight: 700; letter-spacing: -0.75px; color: var(--ink-strong); }
.home-hero-sub { font-size: 13.5px; color: var(--ink-muted); margin-top: 6px; max-width: 620px; margin-left: auto; margin-right: auto; }
.chat-stream { display: flex; flex-direction: column; gap: 12px; }
.chat-msg { display: flex; flex-direction: column; gap: 6px; max-width: 86%; }
.chat-msg.user { align-self: flex-end; align-items: flex-end; }
.chat-msg.ai { align-self: flex-start; align-items: flex-start; width: 100%; max-width: 780px; }
.chat-bubble {
  padding: 12px 15px; border-radius: 18px; font-size: 14px; line-height: 1.55;
  border: 1px solid var(--rule-light); background: var(--ground-white); box-shadow: var(--shadow-card);
}
.chat-msg.user .chat-bubble { background: var(--ink-strong); color: var(--ink-on-accent); border-color: var(--ink-strong); }
.chat-draft-card, .quick-post-card {
  width: 100%; background: var(--ground-subtle); border: 1px solid var(--rule-light);
  border-radius: 12px; padding: 14px; display: flex; flex-direction: column; gap: 10px;
}
.composer-card {
  position: sticky; bottom: 16px; z-index: 20; background: var(--surface-modal); border: 1px solid var(--hair-strong);
  border-radius: 18px; padding: 14px 16px; box-shadow: 0 14px 40px rgba(0, 0, 0, 0.55);
  transition: border-color 160ms ease, box-shadow 160ms ease;
}
.composer-card.popover-open, .composer-card:has(.composer-popover) {
  z-index: 65;
}
.composer-card:focus-within {
  border-color: var(--sky-selected);
  box-shadow: 0 14px 40px rgba(0, 0, 0, 0.55), 0 0 0 4px rgba(195, 254, 19, 0.10);
}
.home-intent-bar {
  display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
  padding-bottom: 10px; margin-bottom: 10px; border-bottom: 1px solid var(--rule-soft);
}
.composer-textarea {
  width: 100%; border: none; outline: none; resize: none; background: transparent; border-radius: 12px;
  font-size: 15px; line-height: 1.55; min-height: 54px; color: var(--ink-strong);
}
.composer-textarea:focus, .composer-textarea:focus-visible { outline: none; box-shadow: none; }
.composer-toolbar {
  display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
  padding-top: 10px; border-top: 1px solid var(--rule-soft); margin-top: 8px;
}
.pop-anchor { position: relative; display: inline-flex; align-items: center; }
.composer-popover {
  position: absolute; bottom: calc(100% + 8px); left: 0; width: min(410px, calc(100vw - 44px));
  max-height: 360px; overflow-y: auto; background: var(--surface-modal); border: 1px solid var(--hair-strong);
  border-radius: 18px; padding: 12px; box-shadow: var(--shadow-elevated), var(--glass-edge); z-index: 60;
}
.composer-popover.align-right { left: auto; right: 0; }
.popover-option {
  width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 8px 10px; border-radius: 10px; font-size: 13px; text-align: left;
}
.popover-option:hover { background: var(--ground-rail); }
.popover-option.active { background: var(--sky-soft); color: var(--sky-ink); font-weight: 600; }
.attach-chip {
  display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px;
  border-radius: var(--radius-pill); background: var(--ground-rail);
  border: 1px solid var(--rule-light); font-size: 12px; font-weight: 500;
}
/* fix1 B1-F1：原型附件行的内联样式落地（od-cluster --od-gap:6px; margin-bottom:10px；关联工具 chip 的 sky 配色）。 */
.home-attach-row { --od-gap: 6px; margin-bottom: 10px; }
.home-linked-tool { background: var(--sky-soft); border-color: var(--sky-selected); color: var(--sky-ink); }
.home-linked-tool button { font: inherit; color: inherit; background: none; border: none; padding: 0; cursor: pointer; }
.hashtag-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.hashtag-pill {
  display: inline-flex; align-items: center; gap: 5px; padding: 3px 9px;
  border-radius: var(--radius-pill); background: var(--sky-soft); border: 1px solid var(--sky-selected);
  color: var(--sky-ink); font-size: 12px; font-weight: 600;
}
.hashtag-pill button { font-size: 13px; line-height: 1; color: var(--sky-ink); opacity: 0.75; }
.hashtag-pill button:hover { opacity: 1; }
@media (max-width: 520px) {
.chat-msg { max-width: 96%; }
}
.home-path { display: grid; grid-template-columns: minmax(0,1fr) 15px minmax(0,1fr) 15px minmax(0,1fr) 15px minmax(0,1.16fr); align-items: stretch; gap: 0; margin: 18px auto 0; max-width: 950px; }
.home-path-node {
  display: flex; flex-direction: column; align-items: flex-start; gap: 6px;
  padding: 12px 13px 11px; min-width: 0;
  background: var(--ground-white); border: 1px solid var(--rule-light);
  border-radius: var(--radius-inner); box-shadow: var(--shadow-card); text-align: left; cursor: pointer;
  transition: border-color 140ms ease, transform 140ms ease;
}
.home-path-node:hover { border-color: var(--sky-accent); transform: translateY(-1px); }
.home-path-node:focus-visible { outline: 2px solid var(--sky-accent); outline-offset: 2px; }
.home-path-final { cursor: default; }
.home-path-final:hover { transform: none; border-color: var(--rule-light); }
.home-path-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; row-gap: 4px; width: 100%; min-height: 18px; }
.home-path-num { flex: none; width: 18px; height: 18px; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center; font-size: 10px; font-weight: 700; color: var(--ink-muted); background: var(--ground-subtle); box-shadow: inset 0 0 0 1px var(--rule-mid); }
.home-path-label { font-size: 11px; font-weight: 650; letter-spacing: 0.1px; color: var(--ink-ui); }
.home-path-value { font-family: var(--font-display); font-size: 13.5px; font-weight: 600; line-height: 1.25; color: var(--ink-strong); max-width: 100%; }
.home-path-sub { margin-top: auto; font-size: 10.5px; line-height: 1.4; color: var(--ink-muted); }
.home-path-chips { display: inline-flex; align-items: center; gap: 4px; flex-wrap: wrap; min-height: 18px; }
.home-path-link { display: flex; align-items: flex-start; justify-content: center; padding-top: 21px; }
.home-path-link::before { content: ""; width: 100%; height: 1px; background: var(--rule-mid); }
.home-path-linkbtn { display: inline-flex; align-items: center; gap: 5px; padding: 2px 0; border-radius: 6px; font-size: 11px; font-weight: 600; color: var(--ink-muted); }
.home-path-linkbtn:hover { color: var(--sky-ink); text-decoration: underline; }
.home-path-foot { margin-top: auto; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 4px 8px; width: 100%; }
.home-plan-summary {
  display: flex; flex-direction: column; gap: 8px; margin: 10px auto 0; max-width: 900px;
  padding: 12px 14px; border-radius: var(--radius-inner);
  border: 1px solid var(--sky-selected); background: var(--sky-soft);
}
@media (max-width: 1040px) {
.home-path { grid-template-columns: minmax(0,1fr) minmax(0,1fr); gap: 8px; }
.home-path-link { display: none; }
}
@media (max-width: 860px) {
.home-path { grid-template-columns: 1fr; gap: 8px; }
.home-path-link { display: none; }
.home-path-node:not(.home-path-final) {
    display: grid; grid-template-columns: auto minmax(0,1fr) auto; align-items: center;
    column-gap: 12px; row-gap: 2px; padding: 10px 12px;
  }
.home-path-node:not(.home-path-final) .home-path-head { width: auto; min-height: 0; flex-wrap: nowrap; }
.home-path-node:not(.home-path-final) .home-path-sub { margin-top: 0; text-align: right; }
.home-path-node:not(.home-path-final) .home-path-chips { min-height: 0; }
}
.sidebar, .topbar, .card, .card-subtle, .composer-card, .canvas-node,
.account-flyout, .composer-popover, dialog.modal, .canvas-empty-card,
.canvas-hud-pill, .canvas-tool-rail, .canvas-minimap, .page-header {
  background-image: linear-gradient(140deg, rgba(255, 255, 255, 0.085) 0%, rgba(255, 255, 255, 0.02) 34%, rgba(255, 255, 255, 0) 60%);
}
.composer-card { box-shadow: 0 12px 32px rgba(0, 0, 0, 0.55); }
.composer-card:focus-within { box-shadow: 0 12px 32px rgba(0, 0, 0, 0.55), 0 0 0 3px rgba(195, 254, 19, 0.14); }
.chat-msg.user .chat-bubble { background: #1f1f1f; border-color: #2c2c2c; color: #f5f5f5; }
.composer-popover.drop-down { bottom: auto; top: calc(100% + 8px); }

/* ---- 原型写在内联 style 里的尺寸，按类名落地（TSX 不写字面量） ---- */
.home-thread-actions { --od-gap: 6px; }
.thread-chip-badge { font-size: 10.5px; padding: 1px 5px; }
.home-persona-row { justify-content: center; margin-bottom: 8px; --od-gap: 6px; }
.home-persona-pill { padding: 4px 10px; font-size: 11.5px; }
.home-persona-pill .persona-chip-dot { width: 16px; height: 16px; font-size: 10px; }
.home-path-subtle { color: var(--ink-subtle); }
.home-final-badge { margin-left: auto; flex: none; font-size: 10.5px; line-height: 1.2; padding: 2px 7px; }
.home-publish-btn { width: 100%; padding: 6px 10px; font-size: 12px; }
.home-path-foot-sub { margin: 0; flex: none; text-align: right; }
.home-studio-quick { justify-content: center; margin-top: 10px; --od-gap: 7px; }
.home-studio-quick-label { font-size: 11px; color: var(--ink-subtle); font-weight: 600; }
.home-quick-pill { padding: 3px 9px; font-size: 11px; }
.home-stage .chat-bubble { --od-gap: 10px; }
.home-intent-tabs { padding: 3px; }
.home-intent-tabs .seg-tab { padding: 5px 12px; font-size: 12.5px; }
.home-intent-hint { font-size: 11.5px; color: var(--ink-muted); }
.composer-tools, .composer-send { --od-gap: 6px; }
.popover-label { margin-bottom: 6px; }
.popover-label-gap { margin: 10px 0 6px; }
.engine-kind-badge { padding: 1px 6px; font-size: 10px; }
.engine-option { align-items: flex-start; flex-direction: column; gap: 2px; }
.engine-option-head { width: 100%; justify-content: space-between; gap: 8px; min-width: 0; }
.engine-option-head strong { flex-shrink: 0; white-space: nowrap; }
.engine-option-badge { max-width: 240px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; display: inline-block; }
.engine-option-desc { font-size: 11.5px; color: var(--ink-muted); }
.engine-capsule { display: inline-flex; align-items: center; gap: 6px; max-width: 240px; }
.engine-capsule-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.engine-dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; display: inline-block; }
.engine-dot-ok { background: #22c55e; }
.engine-dot-idle { background: #71717a; }
.engine-dot-err { background: #ef4444; }
.popover-divider { height: 1px; background: var(--rule-soft); margin: 8px 0; }
.chat-msg-error {
  display: flex; align-items: center; flex-wrap: wrap; gap: 8px;
  padding: 8px 11px; border-radius: 10px; font-size: 12px;
  border: 1px solid rgba(248, 113, 113, 0.35); background: rgba(239, 68, 68, 0.10); color: #fca5a5;
}
`;
