/*
 * canvas.css.ts — Canvas 画布样式（原型 CSS 按类名原样移植）
 *
 * 由原型 <style> 按类名抽取（保持源顺序与 @media 包裹），规则正文未改。
 * 只负责本页专属样式；注入由 styles.ts 完成。
 */

export const canvasCss = `
.canvas-shell { display: grid; grid-template-columns: minmax(0, 1fr) 360px; gap: 14px; align-items: stretch; }
.canvas-shell.inspector-collapsed { grid-template-columns: minmax(0, 1fr); }
.canvas-stage {
  position: relative; height: calc(100vh - 110px); min-height: 620px; border-radius: 18px;
  border: 1px solid var(--hair-strong); background-color: rgba(6, 6, 6, 0.42); box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.05), var(--glass-edge);
  background-image: radial-gradient(#262626 1.2px, transparent 1.2px);
  background-size: 24px 24px; overflow: hidden; user-select: none; touch-action: none;
}
.canvas-stage.panning { cursor: grabbing; }
.canvas-stage.drag-over { border-color: var(--sky-accent); box-shadow: inset 0 0 0 2px rgba(195, 254, 19, 0.35), var(--glass-edge); }
.canvas-context-menu {
  position: fixed; z-index: 95; min-width: 200px; background: var(--surface-modal);
  border: 1px solid var(--hair-strong); border-radius: 12px; padding: 6px;
  box-shadow: var(--shadow-elevated), var(--glass-edge); display: flex; flex-direction: column; gap: 2px;
}
.canvas-context-item {
  width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 6px 10px; border-radius: 8px; font-size: 12.5px; font-weight: 500; color: var(--ink-ui); text-align: left;
}
.canvas-context-item:hover { background: var(--ground-rail); color: var(--ink-strong); }
.canvas-context-item.danger { color: var(--red-ink); }
.canvas-context-item.danger:hover { background: var(--red-bg); }
.canvas-node-preview {
  width: 100%; max-height: 152px; object-fit: cover; border-radius: 8px;
  border: 1px solid var(--rule-light); display: block;
}
.canvas-wire-pill { fill: var(--surface-modal); stroke: var(--wire-live); stroke-width: 1; }
.canvas-empty-prompt-row { display: flex; align-items: center; gap: 8px; }
.canvas-empty-prompt-input { flex: 1; min-width: 0; }
.frame-title-input { width: 140px; padding: 3px 6px; font-size: 12px; }
.canvas-hud-top {
  position: absolute; top: 12px; left: 12px; right: 12px; z-index: 22;
  display: flex; align-items: center; justify-content: space-between; gap: 8px; pointer-events: none;
  flex-wrap: nowrap;
}
.canvas-hud-scroll {
  flex: 1 1 auto; min-width: 0; display: flex; align-items: center; gap: 8px;
  overflow-x: auto; scrollbar-width: none; pointer-events: none;
}
.canvas-hud-scroll::-webkit-scrollbar { display: none; }
.canvas-hud-scroll > .canvas-hud-pill:last-child { margin-left: auto; }
.canvas-hud-pin { flex: 0 0 auto; pointer-events: auto; }
.canvas-hud-pill {
  pointer-events: auto; display: inline-flex; align-items: center; gap: 6px;
  padding: 5px 9px; border-radius: 999px; background: rgba(255, 255, 255, 0.96);
  border: 1px solid var(--rule-light); box-shadow: 0 6px 20px rgba(0, 0, 0, 0.55);
  flex-wrap: nowrap; flex-shrink: 0; white-space: nowrap;
}
.canvas-tool-rail {
  /* Sits in the middle of the left gutter: the top HUD owns the top row, so the
     rail must never compete with it. Drag from the grip to move it anywhere. */
  position: absolute; left: 12px; top: 50%; transform: translateY(-50%); z-index: 22;
  display: flex; flex-direction: column; gap: 4px; padding: 6px; border-radius: 14px;
  background: rgba(255, 255, 255, 0.96); border: 1px solid var(--rule-light);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.60); pointer-events: auto;
  cursor: grab; touch-action: none;
}
.canvas-rail-grip {
  height: 12px; margin: -2px 2px 1px; border-radius: 6px;
  display: flex; align-items: center; justify-content: center;
  color: rgba(255, 255, 255, 0.42); cursor: grab;
}
.canvas-rail-grip:hover { color: rgba(255, 255, 255, 0.58); }
.canvas-tool-rail.dragging, .canvas-tool-rail.dragging .canvas-rail-grip { cursor: grabbing; }
.canvas-tool-rail.dragging { border-color: var(--sky-selected); box-shadow: 0 14px 34px rgba(0, 0, 0, 0.6), 0 0 0 1px var(--sky-selected); }
.canvas-tool-btn {
  width: 34px; height: 34px; border-radius: 8px; color: var(--ink-ui);
  display: inline-flex; align-items: center; justify-content: center; font-size: 13px; font-weight: 700;
}
.canvas-tool-btn:hover { background: var(--ground-rail); }
.canvas-tool-btn.active { background: var(--sky-soft); color: var(--sky-ink); border: 1px solid var(--sky-selected); }
.canvas-tool-btn.skill-accent { color: var(--sky-ink); background: rgba(195, 254, 19, 0.08); }
.canvas-tool-btn.skill-accent.active { background: var(--sky-accent); color: #12160a; }
.canvas-tool-sep { height: 1px; background: var(--rule-light); margin: 2px 4px; }
.canvas-skill-popover {
  position: absolute; top: 0; left: calc(100% + 10px); width: 320px; cursor: default; max-height: 430px; overflow-y: auto; z-index: 30;
  background: var(--surface-modal); border: 1px solid var(--hair-strong); border-radius: 18px; padding: 12px;
  box-shadow: var(--shadow-elevated), var(--glass-edge); display: flex; flex-direction: column; gap: 10px;
}
.canvas-empty-overlay { position: absolute; inset: 0; z-index: 15; display: grid; place-items: center; padding: 24px; pointer-events: none; }
.canvas-empty-card {
  pointer-events: auto; width: min(640px, 100%); background: rgba(255, 255, 255, 0.97);
  border: 1px solid var(--rule-light); border-radius: 18px; padding: 24px;
  box-shadow: var(--shadow-elevated); display: flex; flex-direction: column; gap: 14px; text-align: center;
}
.empty-starter-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; }
.empty-starter-card {
  text-align: left; padding: 12px; border-radius: 12px; border: 1px solid var(--rule-light);
  background: var(--ground-white); display: flex; flex-direction: column; gap: 6px;
  box-shadow: var(--shadow-card); transition: transform 120ms ease, border-color 120ms ease;
}
.empty-starter-card:hover { transform: translateY(-2px); border-color: var(--sky-accent); }
.canvas-hud-bottom { position: absolute; bottom: 12px; left: 12px; z-index: 22; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.canvas-minimap {
  position: absolute; bottom: 12px; right: 12px; z-index: 22; width: 168px; height: 112px;
  border-radius: 12px; background: rgba(255, 255, 255, 0.96); border: 1px solid var(--rule-mid);
  box-shadow: 0 8px 22px rgba(0, 0, 0, 0.60); overflow: hidden; cursor: crosshair;
}
.canvas-marquee {
  position: absolute; z-index: 18; border: 1.5px solid var(--sky-accent);
  background: rgba(195, 254, 19, 0.1); border-radius: 4px; pointer-events: none;
}
.canvas-world { position: absolute; left: 0; top: 0; width: 0; height: 0; transform-origin: 0 0; }
.canvas-wires { position: absolute; left: 0; top: 0; width: 1px; height: 1px; overflow: visible; pointer-events: none; }
.canvas-wires .wire-hit { pointer-events: stroke; cursor: pointer; }
.canvas-wires .wire-hit:hover + .wire-line { stroke: var(--sky-accent); stroke-width: 3; }
.canvas-frame { position: absolute; border-radius: 18px; border: 1.5px dashed var(--rule-mid); background: rgba(255, 255, 255, 0.42); pointer-events: auto; }
.canvas-frame.frame-sky { border-color: var(--sky-selected); background: rgba(234, 246, 253, 0.36); }
.canvas-frame.frame-mint { border-color: rgba(195, 254, 19, 0.42); background: rgba(195, 254, 19, 0.05); }
.canvas-frame.frame-amber { border-color: rgba(240, 180, 90, 0.42); background: rgba(240, 180, 90, 0.05); }
.canvas-frame.selected { border-color: var(--sky-accent); background: rgba(234, 246, 253, 0.48); }
.canvas-frame-header {
  display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 12px;
  border-bottom: 1px dashed var(--rule-light); cursor: grab; font-size: 12px; font-weight: 700; color: var(--ink-ui);
}
.canvas-frame-resize {
  position: absolute; right: 4px; bottom: 4px; width: 16px; height: 16px; border-radius: 4px;
  cursor: nwse-resize; display: inline-flex; align-items: center; justify-content: center;
  color: var(--ink-subtle); background: rgba(255, 255, 255, 0.9); border: 1px solid var(--rule-light);
}
.canvas-node {
  position: absolute; background: rgba(22, 22, 22, 0.62); border: 1.5px solid var(--hair);
  -webkit-backdrop-filter: blur(18px) saturate(120%); backdrop-filter: blur(18px) saturate(120%);
  border-radius: 12px; box-shadow: 0 8px 24px rgba(0, 0, 0, 0.55), var(--glass-edge);
  padding: 12px; display: flex; flex-direction: column; gap: 8px; cursor: grab;
  transition: border-color 120ms ease, box-shadow 120ms ease;
}
.canvas-node:hover { border-color: var(--rule-mid); }
.canvas-node.selected { border-color: var(--sky-accent); box-shadow: 0 0 0 3px rgba(195, 254, 19, 0.16), 0 12px 26px rgba(0, 0, 0, 0.62); }
.canvas-node.locked-recipe { border-color: var(--state-green); }
.node-float-toolbar {
  position: absolute; z-index: 16; display: inline-flex; align-items: center; gap: 4px;
  padding: 5px 8px; border-radius: 999px; background: var(--surface-modal); border: 1px solid var(--hair-strong);
  box-shadow: var(--shadow-elevated), var(--glass-edge); white-space: nowrap;
}
.node-attached-composer {
  position: absolute; z-index: 16; width: 392px; max-width: calc(100vw - 48px); background: var(--surface-modal);
  border: 1.5px solid var(--hair-strong); border-radius: 18px; padding: 10px 12px;
  box-shadow: var(--shadow-elevated), var(--glass-edge); display: flex; flex-direction: column; gap: 8px; user-select: text;
}
.canvas-node-gen-preview {
  font-size: 11px; color: var(--ink-subtle); line-height: 1.4;
  padding: 5px 8px; border-radius: 8px; background: rgba(195, 254, 19, 0.06);
  border: 1px dashed rgba(195, 254, 19, 0.28); max-height: 54px; overflow: hidden;
  white-space: pre-wrap; word-break: break-word;
}
.node-preset-row { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; }
.node-preset-pill {
  display: flex; align-items: center; justify-content: center; gap: 5px; padding: 6px 8px;
  border-radius: 8px; background: var(--ground-subtle); border: 1px solid var(--rule-light);
  font-size: 11.5px; font-weight: 600; color: var(--ink-ui);
}
.node-preset-pill:hover, .node-preset-pill.active { background: var(--sky-soft); border-color: var(--sky-selected); color: var(--sky-ink); }
.node-port {
  position: absolute; top: 50%; transform: translateY(-50%); width: 14px; height: 14px; border-radius: 50%;
  background: var(--ground-white); border: 2px solid var(--sky-accent); cursor: crosshair; z-index: 4;
  transition: transform 120ms ease, background 120ms ease, box-shadow 120ms ease;
}
.node-port.in { left: -8px; }
.node-port.out { right: -8px; }
.node-port:hover { transform: translateY(-50%) scale(1.25); background: var(--sky-accent); }
.canvas-stage.wiring-active .node-port.in { transform: translateY(-50%) scale(1.22); background: var(--sky-soft); box-shadow: 0 0 0 4px rgba(195, 254, 19, 0.28); }
.storyboard-strip { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; }
.shot-thumb { border: 1px solid var(--rule-light); border-radius: 8px; padding: 5px; background: var(--ground-subtle); font-size: 10.5px; }
.shot-thumb.unstable { border-color: var(--amber-accent); background: var(--amber-bg); }
.canvas-side { display: flex; flex-direction: column; gap: 12px; min-height: 620px; }
.canvas-wire-label { font-family: var(--font-mono); font-size: 10px; font-weight: 700; fill: var(--sky-ink); }
@media (max-width: 1240px) {
.canvas-hud-top { gap: 6px; }
.canvas-hud-pill { padding: 4px 7px; gap: 4px; max-width: 100%; }
.canvas-hud-pill .pill-btn { font-size: 11px; padding: 3px 7px; min-height: 24px; }
.canvas-hud-pill .select { font-size: 11.5px; padding: 3px 6px; }
.canvas-shell { grid-template-columns: minmax(0, 1fr) 320px; }
}
@media (max-width: 1120px) {
.canvas-shell { grid-template-columns: 1fr; }
.canvas-side { min-height: auto; }
}
@media (max-width: 520px) {
.canvas-minimap { display: none; }
.node-attached-composer { width: 310px; }
}
.canvas-tool-btn.skill-accent.active { color: #0a0a0a; }
.sidebar, .topbar, .card, .card-subtle, .composer-card, .canvas-node,
.account-flyout, .composer-popover, dialog.modal, .canvas-empty-card,
.canvas-hud-pill, .canvas-tool-rail, .canvas-minimap, .page-header {
  background-image: linear-gradient(140deg, rgba(255, 255, 255, 0.085) 0%, rgba(255, 255, 255, 0.02) 34%, rgba(255, 255, 255, 0) 60%);
}
.canvas-hud-pill, .canvas-minimap {
  background: #18181a;
  border-color: var(--hair-strong) !important;
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.45), var(--glass-edge) !important;
}
.canvas-tool-rail {
  background: #18181a;
  border-color: var(--hair-strong) !important;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.5), var(--glass-edge) !important;
}
.canvas-empty-card { background: var(--surface-modal); }
.canvas-frame { background: rgba(255, 255, 255, 0.02); }
.canvas-frame.frame-sky { background: rgba(195, 254, 19, 0.05); border-color: var(--sky-selected); }
.canvas-frame.frame-mint { background: rgba(148, 201, 74, 0.07); border-color: rgba(148, 201, 74, 0.42); }
.canvas-frame.frame-amber { background: rgba(240, 180, 90, 0.07); border-color: rgba(240, 180, 90, 0.42); }
.canvas-frame.selected { background: rgba(195, 254, 19, 0.07); }
.canvas-frame-resize { background: rgba(20, 20, 20, 0.9); }
.canvas-tool-btn.skill-accent { background: rgba(195, 254, 19, 0.08); }
.canvas-marquee { background: rgba(195, 254, 19, 0.10); }
.canvas-node.selected { box-shadow: 0 0 0 3px rgba(195, 254, 19, 0.28), 0 12px 28px rgba(0, 0, 0, 0.6); }
.canvas-stage.wiring-active .node-port.in { box-shadow: 0 0 0 4px rgba(195, 254, 19, 0.28); }

/* ---- 舞台变量：世界层 transform / 点阵 / 连线与缩略图颜色（原型 JS 里的常量） ---- */
.canvas-stage {
  --wire-base: rgba(195, 254, 19, 0.52);
  --wire-lock: rgba(195, 254, 19, 0.30);
  --wire-live: #c3fe13;
  --mini-mem: rgba(195, 254, 19, 0.42);
  --mini-node: rgba(255, 255, 255, 0.26);
  --mini-view-fill: rgba(195, 254, 19, 0.07);
  --mini-view-stroke: rgba(195, 254, 19, 0.8);
  background-size: var(--cv-grid, 24px) var(--cv-grid, 24px);
  background-position: var(--cv-pan-x, 0px) var(--cv-pan-y, 0px);
}
.canvas-stage.hand-tool { cursor: grab; }
.canvas-world { transform: translate3d(var(--cv-pan-x, 0px), var(--cv-pan-y, 0px), 0) scale(var(--cv-zoom, 1)); }

/* ---- 原型写在内联 style 里的尺寸，按类名落地（TSX 不写字面量） ---- */
.hud-board-select { width: auto; padding: 4px 8px; font-size: 12.5px; border: none; font-weight: 700; }
.hud-search { width: 124px; padding: 4px 8px; font-size: 12px; }
.hud-zoom-badge { font-family: var(--font-mono); font-size: 11.5px; min-width: 42px; text-align: center; }
.hud-hint { font-size: 11.5px; color: var(--ink-muted); }
.frame-title { cursor: text; }
.frame-tools { --od-gap: 4px; }
.frame-section-label { font-size: 10.5px; color: var(--ink-subtle); }
.node-head { justify-content: space-between; gap: 6px; }
.node-badges { --od-gap: 5px; }
.node-version { font-family: var(--font-mono); font-size: 10.5px; color: var(--ink-muted); }
.node-lock-btn { padding: 3px 7px; font-size: 11px; }
.canvas-node-title { font-size: 13.5px; font-weight: 700; cursor: text; }
/* fix1 B1-F4：原型基线里 stock 图不占位（img 不显示），原先 140px 的占位框会让图片节点
   从附加 composer 下方露出；改为不占位的读屏占位说明（见 canvas.tsx NodeBody）。 */
.hashtag-pill button { font-size: 13px; line-height: 1; color: var(--sky-ink); opacity: 0.75; }
.hashtag-pill button:hover { opacity: 1; }
.node-body-note { font-size: 11.5px; color: var(--ink-muted); }
.shot-thumb-time { font-family: var(--font-mono); font-size: 10.5px; font-weight: 700; }
.shot-thumb-label { font-weight: 600; }
.shot-thumb-state { font-size: 10.5px; }
.shot-thumb-state.stable { color: var(--active-ink); }
.shot-thumb-state.unstable { color: var(--amber-ink); }
.node-audio-row { gap: 8px; background: var(--ground-subtle); border: 1px solid var(--rule-light); border-radius: 10px; padding: 7px 9px; }
.node-audio-play { padding: 4px 8px; }
.node-waveform { display: flex; align-items: flex-end; gap: 2px; height: 22px; flex: 1; }
.node-wave-bar { flex: 1; border-radius: 4px; background: var(--sky-accent); opacity: 0.68; }
.node-wave-label { font-family: var(--font-mono); font-size: 10px; color: var(--ink-muted); }
.node-gate-row { justify-content: space-between; background: var(--active-bg); color: var(--active-ink); border-radius: 8px; padding: 6px 9px; font-size: 11px; font-weight: 700; }
.node-gate-btn { padding: 2px 8px; font-size: 10.5px; }
.node-body-text { font-size: 12px; color: var(--ink-ui); line-height: 1.5; max-height: 82px; overflow-y: auto; cursor: text; white-space: pre-line; }
.node-locks { --od-gap: 4px; }
.node-lock-pill { font-size: 10px; padding: 2px 6px; }
.float-act { padding: 4px 10px; font-size: 11.5px; }
.float-pill { padding: 4px 9px; font-size: 11.5px; }
.float-delete { padding: 4px 8px; font-size: 11.5px; }
.composer-head { justify-content: space-between; }
.composer-head-title { font-size: 12px; display: inline-flex; align-items: center; gap: 4px; }
.composer-head-badge { font-size: 10px; }
.composer-refs { --od-gap: 4px; }
.composer-ref { cursor: pointer; }
.composer-prompt { font-size: 12.5px; padding: 7px 9px; }
.composer-actions { justify-content: space-between; flex-wrap: wrap; gap: 6px; }
.composer-actions-left { --od-gap: 4px; }
.composer-actions-right { --od-gap: 5px; }
.composer-small { padding: 4px 8px; font-size: 11px; }
.composer-run { padding: 4px 11px; font-size: 11.5px; }
.composer-select { width: auto; padding: 3px 7px; font-size: 11px; }
.skill-pop-head { justify-content: space-between; }
.skill-pop-title { font-size: 13px; display: inline-flex; align-items: center; gap: 4px; }
.skill-pop-close { padding: 2px 8px; }
.skill-pop-search { padding: 6px 9px; font-size: 12px; }
.skill-pop-list { --od-gap: 7px; }
.skill-pop-row { justify-content: space-between; gap: 8px; padding: 9px 10px; }
.skill-pop-name { font-size: 12.5px; }
.skill-pop-desc { font-size: 11px; color: var(--ink-muted); }
.skill-pop-toggle { padding: 4px 9px; font-size: 11px; }
.side-tabs { width: 100%; }
.side-tab { flex: 1; }
.side-stack { --od-gap: 10px; }
.side-target { font-size: 13px; font-weight: 700; }
.side-context { margin-top: 6px; --od-gap: 4px; }
.side-locks { --od-gap: 5px; margin-bottom: 6px; }
.side-lock-row { gap: 6px; }
.side-lock-input { padding: 5px 8px; font-size: 12px; }
.summary-card { --od-gap: 6px; }
.summary-title { font-size: 13px; }
.summary-line { font-size: 12.5px; color: var(--ink-muted); }
.mini-empty-text { font-size: 10px; fill: var(--ink-subtle); }
.sk-node-1 { position: absolute; left: 120px; top: 110px; }
.sk-node-2 { position: absolute; left: 400px; top: 190px; }
`;
