// v10 visual tokens (SPEC-DESKTOP-SHELL-001 AC-DSK-4).
//
// Deep dark workbench: background #050505, one single accent #c3fe13.
// #e9fb51 is explicitly banned. Fonts come from the local system stack —
// no online font is ever loaded.

export const colors = {
  bg: "#050505",
  accent: "#c3fe13",
  glass: "rgba(255, 255, 255, 0.04)",
  glassBorder: "rgba(255, 255, 255, 0.08)",
  textPrimary: "#f2f2f0",
  textSecondary: "#9a9a94",
  textFaint: "#5c5c56",
  danger: "#ff6b5e",
} as const;

export const fonts = {
  ui: "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif",
  mono: "ui-monospace, SFMono-Regular, Menlo, Monaco, 'Cascadia Mono', monospace",
} as const;

export const layout = {
  sidebarWidth: "106px",
} as const;

export const glass = {
  background: colors.glass,
  border: `1px solid ${colors.glassBorder}`,
  backdropFilter: "blur(12px)",
} as const;
