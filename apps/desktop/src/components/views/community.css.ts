/*
 * community.css.ts — Community 页样式（原型 CSS 按类名原样移植）
 *
 * 由原型 <style> 抽取（保持源顺序，规则正文未改）。覆盖 com-thumb 族五类型
 * 渐变底与占位结构：light 段（原型 L556-568）+ 原型同为暗色主题（根级
 * color-scheme: dark）在其后的覆盖段（原型 L1259-1263，注释「they need dark
 * ones」），同特异性后者胜——两段都按源顺序移植。卡片容器 .lib-media-box 复用
 * library.css.ts 的同名规则（全局挂载，不重复移植）；card / od-* / badge-pill /
 * pill-btn / seg-tabs / kbd-chip / input / select 原语在 shell.css.ts。
 */

export const communityCss = `
/* Community thumbnails are drawn, not fetched — no broken image paths in the prototype. */
.com-thumb {
  display: flex; flex-direction: column; align-items: flex-start; justify-content: space-between;
  width: 100%; aspect-ratio: 16 / 10; border-radius: 10px; padding: 12px 13px;
  border: 1px solid var(--rule-light); background: var(--ground-subtle); color: var(--ink-muted);
}
.com-thumb-write { background: linear-gradient(135deg, #f2f8fd 0%, #e3eef8 100%); }
.com-thumb-picture { background: linear-gradient(135deg, #fffaf0 0%, #fdf0d9 100%); }
.com-thumb-video { background: linear-gradient(135deg, #eff1fb 0%, #e2e6f7 100%); }
.com-thumb-audio { background: linear-gradient(135deg, #f1fbf3 0%, #dff4e3 100%); }
.com-thumb-music { background: linear-gradient(135deg, #f8f3fe 0%, #eee1fb 100%); }
.com-thumb-icon { display: inline-flex; color: var(--ink-strong); opacity: 0.62; }
.com-thumb-meta { font-family: var(--font-mono); font-size: 10.5px; font-weight: 700; letter-spacing: 0.3px; text-transform: uppercase; opacity: 0.7; }

/* Thumbnails kept their pastel gradients; they need dark ones.（原型 L1258-1263） */
.com-thumb-write { background: linear-gradient(135deg, #171f17 0%, #0f140f 100%); }
.com-thumb-picture { background: linear-gradient(135deg, #1f1b12 0%, #141109 100%); }
.com-thumb-video { background: linear-gradient(135deg, #16171f 0%, #0e0f14 100%); }
.com-thumb-audio { background: linear-gradient(135deg, #121b14 0%, #0b120d 100%); }
.com-thumb-music { background: linear-gradient(135deg, #1a1524 0%, #110d18 100%); }
`;
