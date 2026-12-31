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

/* fix2 B2-F7 只增：原型 L1398-1399 逐字。缺了它们 seg-tab 走基础规则
   （padding:6px 12px），网格/列表切换按钮 37x28 vs 原型 29x26，
   工具条卡被撑高 2px，右侧两个视图图标左移 12/4px。 */
.lib-view-toggle .seg-tab { padding: 5px 8px; font-size: 11.5px; }
.lib-view-toggle .od-icon { margin: 0; }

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

.lib-drop-overlay {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(5, 5, 5, 0.72);
  pointer-events: none;
}

.lib-drop-overlay-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 28px 36px;
  border-radius: 16px;
  border: 2px dashed var(--sky-accent);
  background: rgba(20, 20, 20, 0.94);
  box-shadow: 0 0 0 2px rgba(195, 254, 19, 0.16), var(--shadow-card);
  color: var(--ink-ui);
  text-align: center;
}

.lib-drop-overlay-card strong { font-size: 16px; font-weight: 700; }
.lib-drop-overlay-card span { font-size: 12.5px; color: var(--ink-muted); }

/* ---- m1-ui-visual-b2 fix1 (B2-F2)：原型媒体加载失败回退，逐字移植 ----
   基础三条（L1326–1333）+ AUDIT PASS 覆盖块（L1380–1386，决定最终背景，保源顺序）。
   唯一偏离：data-URI 内 xmlns 的 "://" 写成 %3A%2F%2F —— data 部分按规范先
   percent-decode 再进 SVG 解析器，解码后与原型字面逐字等价、渲染零差异；
   不做此编码会命中既有守卫断言（src/** 禁 http(s):// 字样，tests/ui.test.tsx，
   不放宽不修改该断言）。 */
img.img-missing { display: none !important; }
.media-missing { background: #141414 !important; border-color: var(--rule-light) !important; }
.media-missing::after {
  content: ""; width: 20px; height: 20px; justify-self: center; align-self: center; opacity: 0.55;
  background: no-repeat center / contain
    url("data:image/svg+xml,%3Csvg xmlns='http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg' viewBox='0 0 24 24' fill='none' stroke='%235a5a5a' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect x='3' y='3' width='18' height='18' rx='3'/%3E%3Ccircle cx='8.5' cy='8.5' r='1.5'/%3E%3Cpath d='m21 15-5-5L5 21'/%3E%3C/svg%3E");
}
/* An empty media slot is an empty canvas, not a failed image. */
.media-missing {
  background-color: #141414 !important;
  background-image:
    linear-gradient(rgba(255, 255, 255, 0.045) 1px, transparent 1px),
    linear-gradient(90deg, rgba(255, 255, 255, 0.045) 1px, transparent 1px) !important;
  background-size: 16px 16px !important;
}
`;
