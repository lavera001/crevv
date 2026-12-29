/*
 * settings.css.ts — Settings 页样式（原型 CSS 按类名原样移植）
 *
 * 由原型 <style> 抽取（保持源顺序，规则正文未改）。覆盖 Settings 全段
 * （原型 L956-992：settings-shell / nav-pane / nav-item / content-card /
 * cli-provider-card / cli-logo-box / prov-chip 族 / cli-avail 族 / path-pill /
 * prov-warn / field-hint / req / cs-row / media-prov 族 / media-chip-avatar /
 * key-field / key-eye / media-docs-strip / media-foot / 响应式 cli-avail 折叠）。
 * accounts-grid 复用 persona.css.ts 同名规则（全局挂载，不重复移植）；
 * card / od-* / badge-pill / pill-btn / seg-tab / field-label / input / select /
 * textarea / card-subtle / section-sub / kbd-chip 原语在 shell.css.ts。
 */

export const settingsCss = `
/* Settings */
.settings-shell { display: grid; grid-template-columns: 230px minmax(0, 1fr); gap: 18px; align-items: start; }
.settings-nav-pane { background: var(--ground-white); border: 1px solid var(--rule-light); border-radius: var(--radius-card); padding: 10px; display: flex; flex-direction: column; gap: 3px; }
.settings-nav-item { width: 100%; display: flex; align-items: center; gap: 9px; padding: 9px 11px; border-radius: 10px; font-size: 13px; font-weight: 500; color: var(--ink-ui); text-align: left; }
.settings-nav-item:hover { background: var(--ground-rail); }
.settings-nav-item.active { background: var(--nav-active); color: var(--ink-strong); font-weight: 700; }
.settings-content-card { background: var(--ground-white); border: 1px solid var(--rule-light); border-radius: var(--radius-card); padding: 22px; box-shadow: var(--shadow-card); }
.cli-provider-card { border: 1px solid var(--rule-light); border-radius: 12px; padding: 13px 15px; background: var(--ground-white); }
.cli-provider-card.selected { border-color: var(--sky-selected); background: rgba(195, 254, 19, 0.06); }
.cli-logo-box { width: 34px; height: 34px; border-radius: 10px; font-size: 14px; font-weight: 800; display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; }
.prov-chip-grid { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 14px; }
.prov-chip { border: 1px solid var(--rule-light); background: var(--ground-white); border-radius: 999px; padding: 7px 13px; font-size: 12.5px; font-weight: 600; color: var(--ink-ui); cursor: pointer; display: inline-flex; align-items: center; gap: 6px; font-family: inherit; }
.prov-chip:hover { border-color: var(--sky-selected); }
.prov-chip.active { background: var(--ink-strong); color: #fff; border-color: var(--ink-strong); }
.prov-chip-dot { width: 5px; height: 5px; border-radius: 50%; background: var(--sky-accent); display: inline-block; }
.prov-chip.active .prov-chip-dot { background: var(--sky-accent); }
.cli-avail-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.cli-avail-card { border: 1px solid var(--rule-light); border-radius: 12px; background: #fff; padding: 12px 14px; display: flex; flex-direction: column; gap: 9px; }
.path-pill { font-family: var(--font-mono); font-size: 11px; color: var(--ink-muted); background: var(--ground-rail); border: 1px solid var(--rule-soft); border-radius: 8px; padding: 6px 9px; line-height: 1.5; }
.path-pill code { color: #b45309; font-family: inherit; }
.prov-warn { background: rgba(240, 180, 90, 0.10); border: 1px solid rgba(240, 180, 90, 0.35); border-radius: 8px; padding: 9px 11px; font-size: 12px; color: #8a5a00; }
.field-hint { font-size: 11px; color: var(--ink-subtle); margin-top: 5px; }
.req { color: #b45309; font-weight: 700; }
.cs-row { display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; padding: 11px 0; border-bottom: 1px solid var(--rule-soft); }
.cs-row:last-child { border-bottom: 0; }
.media-prov-row { display: flex; align-items: flex-start; gap: 12px; margin: 16px 0 14px; }
.media-prov-label { flex: 0 0 auto; font-size: 11.5px; font-weight: 600; color: var(--ink-subtle); padding-top: 8px; }
.media-chip-avatar { width: 16px; height: 16px; border-radius: 50%; background: var(--ground-rail); color: var(--ink-subtle); font-size: 10.5px; font-weight: 800; display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; }
.prov-chip.active .media-chip-avatar { background: rgba(255,255,255,0.18); color: #fff; }
.media-chip-saved { width: 6px; height: 6px; border-radius: 50%; background: #16a34a; display: inline-block; }
.key-field { position: relative; }
.key-eye { position: absolute; right: 7px; top: 50%; transform: translateY(-50%); background: none; border: 0; padding: 3px; cursor: pointer; color: var(--ink-subtle); display: inline-flex; }
.key-eye:hover { color: var(--ink-ui); }
.media-docs-strip { display: flex; justify-content: space-between; align-items: center; gap: 12px; background: var(--ground-rail); border-radius: 10px; padding: 11px 12px; flex-wrap: wrap; }
.media-foot { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; border-top: 1px solid var(--rule-soft); padding-top: 12px; }
.media-foot-note { font-size: 11.5px; color: var(--ink-subtle); }
@media (max-width: 980px) { .cli-avail-grid { grid-template-columns: 1fr; } }

/* ---- Contrast repair: rules that still assumed a white page（原型 L1303-1317，
   原型根级 color-scheme: dark，此段为设计内的暗色覆盖；同特异性后者胜） ---- */
.settings-nav-item.active { background: var(--nav-active); color: #12160a; font-weight: 700; }
.settings-nav-item.active .od-icon { color: #12160a; }
.prov-chip.active { background: var(--nav-active); color: #12160a; border-color: var(--nav-active); }
.prov-chip.active .media-chip-avatar { background: rgba(0, 0, 0, 0.16); color: #12160a; }
.prov-chip.active .prov-chip-dot { background: #12160a; }
.prov-warn { color: #f0b45a; border-color: rgba(240, 180, 90, 0.32); }
.path-pill code, .req { color: #f0b45a; }
.media-chip-saved { background: var(--sky-accent); }
.cli-avail-card { background: var(--surface-card); border-color: var(--hair); }
.cli-summary-row {
  width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 10px;
  padding: 10px 14px; border: 1px solid var(--rule-light); border-radius: 12px;
  background: var(--ground-white); color: var(--ink-ui); text-align: left; cursor: pointer;
}
.cli-summary-row:hover { border-color: var(--sky-selected); background: var(--ground-rail); }
.cli-test-banner {
  margin-top: 10px; padding: 8px 11px; border-radius: 8px; font-size: 12px; line-height: 1.4;
  border: 1px solid var(--rule-light); background: var(--ground-rail); color: var(--ink-muted);
}
.cli-test-banner.ok {
  border-color: rgba(74, 222, 128, 0.35); background: rgba(34, 197, 94, 0.12); color: #86efac;
}
.cli-test-banner.err {
  border-color: rgba(248, 113, 113, 0.4); background: rgba(239, 68, 68, 0.12); color: #fca5a5;
}
.cli-advanced-toggle {
  display: inline-flex; align-items: center; gap: 6px; margin-top: 10px; padding: 4px 0;
  background: none; border: 0; font-size: 12px; font-weight: 600; color: var(--ink-muted); cursor: pointer;
}
.cli-advanced-toggle:hover { color: var(--ink-strong); }
.cli-advanced-panel {
  margin-top: 8px; padding: 10px 12px; border-radius: 10px;
  border: 1px solid var(--rule-soft); background: var(--ground-subtle);
  display: flex; flex-direction: column; gap: 10px;
}
`;
