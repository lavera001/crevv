/*
 * studio.css.ts — Studio 页样式（原型 CSS 按类名原样移植）
 *
 * 由原型 <style> 按类名抽取（保持源顺序），规则正文未改；.kbd-chip /
 * .hashtag-pill / .dot-status 已在 shell.css.ts / canvas.css.ts，此处不重复。
 * 只负责本页专属样式；注入由 styles.ts 完成。
 */

export const studioCss = `
/* Studio Workbench (2-Pane Ergonomic Layout) */
.studio-grid { display: grid; grid-template-columns: minmax(0, 1.32fr) minmax(350px, 1fr); gap: 18px; align-items: start; }

.mode-pills { display: flex; flex-wrap: wrap; gap: 6px; }

.mode-pill {
  display: inline-flex; align-items: center; gap: 6px; padding: 7px 13px; border-radius: var(--radius-pill);
  border: 1px solid var(--rule-light); background: var(--ground-white); font-size: 13px; font-weight: 600; color: var(--ink-ui);
}

.mode-pill.active { background: var(--nav-active); border-color: var(--nav-active); color: #0a0a0a; }

.mode-layer-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--sky-accent); flex-shrink: 0; }

.mode-pill.active .mode-layer-dot { background: #0a0a0a; opacity: 0.55; }

.habit-bar {
  display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
  padding-top: 10px; border-top: 1px solid var(--rule-soft); margin-top: 10px;
}

.habit-group { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }

.habit-label { font-size: 11.5px; font-weight: 700; color: var(--ink-muted); margin-right: 2px; }

.habit-chip { min-height: 28px; padding: 4px 10px; font-size: 11.5px; }

.habit-layer-chip { min-height: 28px; padding: 4px 10px; font-size: 11.5px; }

.habit-format-prefix { font-weight: 700; opacity: .5; margin-right: 1px; }

.habit-format-dot { opacity: .35; margin: 0 3px; }

.habit-note { font-size: 11.5px; color: var(--ink-subtle); max-width: 340px; line-height: 1.35; }

.habit-formats { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; padding-top: 10px; padding-left: 48px; }

.habit-formats-label { font-size: 11.5px; color: var(--ink-subtle); margin: 0 2px; }

.craft-row {
  display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
  background: var(--ground-subtle); border: 1px solid var(--rule-light);
  border-radius: 10px; padding: 7px 10px; margin-bottom: 8px;
}

.craft-row-label { font-size: 11px; color: var(--ink-subtle); }

.write-scenario-bar {
  display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
}

.write-scenario-bar .seg-tabs { max-width: 100%; }

.gen-drawer-card {
  background: var(--ground-subtle); border: 1px solid var(--rule-light);
  border-radius: 12px; padding: 12px; display: flex; flex-direction: column; gap: 9px;
}

.pic-gallery-strip { display: grid; grid-template-columns: repeat(auto-fill, minmax(110px, 1fr)); gap: 10px; }

.pic-thumb-slot {
  position: relative; border: 2px solid var(--rule-light); border-radius: 12px; padding: 6px;
  background: var(--ground-subtle); display: flex; flex-direction: column; gap: 5px; cursor: pointer;
}

.pic-thumb-slot.active { border-color: var(--sky-accent); background: var(--sky-soft); box-shadow: 0 0 0 2px rgba(195, 254, 19, 0.14); }

.pic-grade-warm { filter: sepia(0.18) saturate(1.18) contrast(1.04) brightness(1.03); }

.pic-grade-mono { filter: grayscale(1) contrast(1.16) brightness(1.02); }

.pic-grade-crisp { filter: contrast(1.12) saturate(1.12); }

.pic-grade-dusk { filter: hue-rotate(-8deg) saturate(1.15) contrast(1.06) brightness(0.95); }

.stage-frame { position: relative; border-radius: 12px; overflow: hidden; border: 1px solid var(--rule-light); background: var(--ground-subtle); }

.safe-guide-overlay {
  position: absolute; inset: 10% 10%; border: 1.5px dashed rgba(195, 254, 19, 0.85);
  border-radius: 10px; pointer-events: none; display: flex; align-items: flex-start; justify-content: flex-end; padding: 6px;
}

.safe-guide-tag { font-size: 10.5px; font-weight: 700; padding: 2px 7px; border-radius: 6px; background: rgba(255, 255, 255, 0.92); color: var(--sky-ink); }

.waveform-bars { display: flex; align-items: flex-end; gap: 3px; height: 46px; padding: 6px 0; }

.waveform-bar { flex: 1 1 0; min-width: 3px; border-radius: 4px; background: var(--rule-mid); transition: background 120ms ease; }

.waveform-bar.played { background: var(--sky-accent); }

.diff-box { background: var(--ground-subtle); border: 1px solid var(--rule-light); border-radius: 12px; padding: 12px; font-size: 13px; line-height: 1.6; }

.video-shot-row { cursor: pointer; transition: border-color 140ms ease, background 140ms ease; }

.video-shot-row.active-shot { border-color: var(--sky-accent); background: var(--sky-soft); }

/* Dual-Track Audio/Music Ducking & Shot Visual Cards */
.dual-track-box { border: 1px solid var(--rule-light); border-radius: 12px; padding: 10px 12px; background: var(--ground-subtle); display: flex; flex-direction: column; gap: 6px; }

.duck-envelope { display: flex; align-items: center; gap: 3px; height: 20px; }

.duck-envelope span { flex: 1; border-radius: 4px; background: #3a3a3a; transition: height 140ms ease, background 140ms ease; }

.duck-envelope span.ducked { background: var(--sky-accent); }

.shot-card-thumb { width: 52px; height: 38px; border-radius: 8px; object-fit: cover; border: 1px solid var(--rule-light); flex-shrink: 0; }

/* ---- Distribution plan summary (Studio) ---- */
.dist-plan-head { display: flex; flex-direction: column; gap: 7px; padding: 10px 12px; border-radius: var(--radius-inner); background: var(--ground-subtle); border: 1px solid var(--rule-soft); }

.dist-plan-meta { display: flex; flex-wrap: wrap; gap: 4px 12px; font-size: 11px; color: var(--ink-muted); }

.dist-plan-meta span { display: inline-flex; align-items: center; gap: 4px; }

.hashtag-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }

/* Audit-pass overrides (原型源顺序靠后的同名规则，覆盖上面的早值)。 */
.safe-guide-tag { background: rgba(10, 10, 10, 0.82); }

.pic-thumb-slot.active { box-shadow: 0 0 0 2px rgba(195, 254, 19, 0.28); }

/* State chips may keep the accent tint; secondary toolbar buttons stay neutral. */
.habit-layer-chip.pill-sky, .habit-chip.pill-sky { background: rgba(195, 254, 19, 0.12); border-color: rgba(195, 254, 19, 0.40); color: #ffffff; }

/* Single high-contrast active highlight for Studio right-side tabs */
.studio-right-tabs .seg-tab {
  color: var(--ink-muted);
  border: 1px solid transparent;
  transition: background 140ms ease, color 140ms ease, border-color 140ms ease;
}
.studio-right-tabs .seg-tab:hover:not(.active) {
  color: var(--ink-strong);
  background: rgba(255, 255, 255, 0.06);
}
.studio-right-tabs .seg-tab.active,
.studio-right-tabs .seg-tab.is-active {
  background: var(--nav-active);
  color: #0a0a0a;
  border-color: var(--nav-active);
  font-weight: 700;
}
`;
