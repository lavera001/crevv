/*
 * authGate.css.ts — AuthGate 页样式（原型 CSS 按类名原样移植）
 *
 * 由原型 <style> 抽取（保持源顺序，规则正文未改）。覆盖 Auth Gate 全段
 * （原型 L174-189：.auth-gate 全屏网格容器 + .auth-card 440px 卡）。
 * od-stack / od-row / badge-pill / pill-btn / input / field-label /
 * section-sub 原语在 shell.css.ts；brand lockup 由 BrandLockup.tsx 渲染。
 */

export const authGateCss = `
/* Auth Gate */
.auth-gate {
  min-height: 100vh;
  display: grid;
  place-items: center;
  padding: 24px;
  background: var(--ground-canvas);
}
.auth-card {
  width: min(440px, 100%);
  background: var(--ground-white);
  border: 1px solid var(--rule-light);
  border-radius: 18px;
  padding: 28px;
  box-shadow: var(--shadow-elevated);
}
`;
