/*
 * persona.css.ts — Persona 页样式（原型 CSS 按类名原样移植）
 *
 * 由原型 <style> 抽取，规则正文未改。覆盖：accounts-grid 目的地网格
 * （原型 L515）与其 1120px 折叠（原型 L1081 @media 段内该网格的单列规则，
 * 拆出本页相关的这一个选择器）。persona-chip-dot / pill / badge / card 系
 * 在 shell.css.ts。
 */

export const personaCss = `
.accounts-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }

@media (max-width: 1120px) {
  .accounts-grid { grid-template-columns: 1fr; }
}
`;
