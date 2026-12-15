/*
 * library.css.ts — Library 页样式（原型 CSS 按类名原样移植）
 *
 * 由原型 <style> 按类名抽取（保持源顺序，同名规则靠后者覆盖靠前者），规则正文
 * 未改。只负责本页专属样式；注入由 styles.ts 完成。
 */

export const libraryCss = `
/* ---- Library tabs ---- */
.lib-mode-card { padding: 10px 14px; }

.lib-tab-setups .lib-assets-only { display: none !important; }

.lib-write-stage {
  aspect-ratio: 16 / 10; border-radius: 10px; border: 1px solid var(--rule-light); cursor: pointer;
  background: linear-gradient(180deg, #ffffff 0%, #f8fafc 100%); padding: 12px 13px;
  display: flex; flex-direction: column; justify-content: space-between; gap: 8px;
}

.lib-audio-stage {
  aspect-ratio: 16 / 10; border-radius: 10px; border: 1px solid var(--hair);
  background: linear-gradient(135deg, #141414 0%, #0c0c0c 100%); padding: 12px 13px;
  display: flex; flex-direction: column; justify-content: space-between; gap: 8px;
}

.lib-media-box {
  position: relative; border-radius: 10px; overflow: hidden; border: 1px solid var(--rule-light);
  background: #171717; aspect-ratio: 16 / 10; width: 100%; display: flex; align-items: center; justify-content: center;
  cursor: pointer;
}

.lib-media-box img { max-width: 100%; max-height: 100%; width: auto; height: auto; min-width: 0; min-height: 0; object-fit: contain; display: block; transition: transform 160ms ease; }

.lib-media-box:hover img { transform: scale(1.02); }

.lib-video-badge {
  position: absolute; left: 8px; bottom: 8px; display: inline-flex; align-items: center; gap: 5px;
  padding: 3px 8px; border-radius: 999px; background: rgba(17, 19, 24, 0.8); color: #fff; font-size: 11px; font-weight: 700;
}

.lib-card.selected-card { border-color: var(--sky-accent); box-shadow: 0 0 0 2px rgba(195, 254, 19, 0.16), var(--shadow-card); }

.lib-list-stack { display: flex; flex-direction: column; gap: 10px; }

.lib-list-row { display: flex; align-items: center; justify-content: space-between; gap: 14px; flex-wrap: wrap; padding: 12px 14px; }

.lib-wave-mini { display: flex; align-items: flex-end; gap: 3px; height: 42px; padding: 8px 10px; border-radius: 10px; background: var(--ground-white); border: 1px solid var(--rule-light); }

.lib-wave-mini span { flex: 1; border-radius: 4px; background: var(--sky-accent); opacity: 0.72; }

/* Audit-pass dark-skin overrides（原型源顺序靠后的同名规则，覆盖上面的早值）。 */
.lib-write-stage { background: linear-gradient(180deg, #151515 0%, #0c0c0c 100%); }

.lib-audio-stage { border-color: var(--hair); background: linear-gradient(135deg, #151515 0%, #0c0c0c 100%); }

.lib-card.selected-card { box-shadow: 0 0 0 2px rgba(195, 254, 19, 0.35), var(--shadow-card); }

/* ---------- Library: one toolbar, one collapsible filter panel ---------- */
.lib-mode-card { padding: 8px 10px; }

.lib-toolbar { padding: 12px 14px; }

.lib-toolbar-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }

.lib-toolbar-tools { margin-left: auto; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; justify-content: flex-end; }

.lib-toolbar-tools .input { width: 150px; min-width: 112px; flex: 0 1 150px; padding: 7px 11px; }

.lib-toolbar-tools .select { width: auto; padding: 7px 10px; font-size: 12.5px; }

.lib-filter-btn .lib-filter-count {
  display: inline-flex; align-items: center; justify-content: center;
  min-width: 17px; height: 17px; padding: 0 5px; margin-left: 1px;
  border-radius: 9px; background: var(--nav-active); color: #0a0a0a;
  font-size: 10.5px; font-weight: 800; line-height: 1;
}

.lib-filter-panel {
  display: grid; gap: 10px; margin-top: 12px; padding-top: 14px;
  border-top: 1px solid var(--rule-mid);
}

.lib-filter-panel[hidden] { display: none; }

.lib-filter-group { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }

.lib-filter-label {
  flex: 0 0 54px; font-size: 10.5px; font-weight: 800; letter-spacing: 0.06em;
  text-transform: uppercase; color: var(--ink-subtle);
}

.lib-hint-row {
  display: flex; align-items: center; justify-content: space-between;
  gap: 10px; flex-wrap: wrap; padding: 0 2px;
}

.lib-hint-row span { font-size: 11.5px; color: var(--ink-subtle); }
`;
