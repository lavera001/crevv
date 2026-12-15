// v10 visual tokens (SPEC-DESKTOP-SHELL-001 AC-DSK-4).
//
// Deep dark workbench: background #050505, one single accent #c3fe13.
// #e9fb51 is explicitly banned. Fonts come from the local system stack —
// no online font is ever loaded.
//
// 2026-12-16 M1 batch1: +108 keys from design-m1-ui-spec-r1 §1.2 (46 colors,
// 11 spacing, 16 layout, 7 radius, 9 shadow, 13 type, 3 fonts, 3 motion).
// Additive only — every pre-existing key above the batch1 marker is unchanged.
// Source of truth: the shipped prototype's CSS; local system font stacks only.

export const colors = {
  bg: "#050505",
  accent: "#c3fe13",
  glass: "rgba(255, 255, 255, 0.04)",
  glassBorder: "rgba(255, 255, 255, 0.08)",
  textPrimary: "#f2f2f0",
  textSecondary: "#9a9a94",
  textFaint: "#5c5c56",
  danger: "#ff6b5e",
  // ---- batch1 additions (C01-C46) — do not edit the keys above ----
  groundWhite: "rgba(24, 24, 24, 0.40)",
  groundSubtle: "rgba(255, 255, 255, 0.035)",
  groundRail: "rgba(255, 255, 255, 0.07)",
  surfaceChrome: "rgba(30, 30, 30, 0.26)",
  surfaceCard: "rgba(32, 32, 32, 0.30)",
  surfaceFloat: "rgba(38, 38, 38, 0.48)",
  fieldBg: "rgba(9, 9, 9, 0.42)",
  inkPrimaryAlt: "#f4f4f4",
  inkStrong: "#ffffff",
  inkUi: "#dcdcdc",
  inkMuted: "#9f9f9f",
  inkSubtle: "#9a9a9a",
  onAccent: "#0a0a0a",
  accentHover: "#cfff3d",
  btnLight: "#1e1e1e",
  btnLightHover: "#2a2a2a",
  hair: "rgba(255, 255, 255, 0.09)",
  hairStrong: "rgba(255, 255, 255, 0.14)",
  ruleLight: "rgba(255, 255, 255, 0.085)",
  ruleMid: "rgba(255, 255, 255, 0.14)",
  ruleSoft: "rgba(255, 255, 255, 0.05)",
  accentSoft: "rgba(195, 254, 19, 0.10)",
  accentSelected: "rgba(195, 254, 19, 0.42)",
  accentTint06: "rgba(195, 254, 19, 0.06)",
  accentTint12: "rgba(195, 254, 19, 0.12)",
  accentTint28: "rgba(195, 254, 19, 0.28)",
  amber: "#f0b45a",
  amberBg: "rgba(240, 180, 90, 0.14)",
  amberBorder: "rgba(240, 180, 90, 0.32)",
  redInk: "#f28b82",
  redBg: "rgba(242, 139, 130, 0.14)",
  violetInk: "#b9a2f5",
  violetBg: "rgba(185, 162, 245, 0.14)",
  canvasDot: "#262626",
  mediaEmpty: "#141414",
  topbarBg: "rgba(20, 20, 20, 0.26)",
  pageHeaderBg: "rgba(12, 12, 12, 0.40)",
  toastBg: "rgba(30, 30, 30, 0.66)",
  modalBackdrop: "rgba(0, 0, 0, 0.62)",
  sidebarBackdrop: "rgba(0, 0, 0, 0.55)",
  consoleBg: "#0a0a0a",
  consoleInk: "#e8e8e8",
  consoleField: "rgba(255, 255, 255, 0.08)",
  consoleBorder: "rgba(255, 255, 255, 0.16)",
  diffAddInk: "#c6e08a",
  diffAddBg: "rgba(148, 201, 74, 0.18)",
  // ---- M1 visual batch1 addition (2026-12-16): prototype --active-bg ----
  activeBg: "rgba(195, 254, 19, 0.13)",
} as const;

export const fonts = {
  ui: "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif",
  mono: "ui-monospace, SFMono-Regular, Menlo, Monaco, 'Cascadia Mono', monospace",
  // ---- batch1 additions (F01-F03), local stacks only, no online font ----
  display: "'Plus Jakarta Sans', 'DM Sans', -apple-system, BlinkMacSystemFont, sans-serif",
  prototypeSans: "'DM Sans', -apple-system, BlinkMacSystemFont, sans-serif",
  prototypeMono: "'JetBrains Mono', ui-monospace, monospace",
} as const;

export const layout = {
  sidebarWidth: "106px",
  // ---- batch1 additions (L01-L16); sidebarWidth is the brand lockup width ----
  sidebarExpandedWidth: "280px",
  sidebarCollapsedWidth: "68px",
  brandLockupWidth: "106px",
  canvasInspectorWidth: "360px",
  settingsNavWidth: "230px",
  campaignListWidth: "286px",
  viewMaxWidth: "1380px",
  viewGutterX: "26px",
  viewGutterY: "20px",
  modalWidth: "560px",
  modalWideWidth: "780px",
  authCardWidth: "440px",
  bpWide: "1240px",
  bpDesktop: "1120px",
  bpTablet: "920px",
  bpMobile: "720px",
} as const;

export const spacing = {
  xs: "4px",
  sm: "6px",
  md: "8px",
  lg: "10px",
  xl: "12px",
  "2xl": "14px",
  "3xl": "16px",
  "4xl": "18px",
  "5xl": "20px",
  "6xl": "24px",
  "7xl": "28px",
} as const;

export const radius = {
  card: "18px",
  inner: "12px",
  chip: "8px",
  pill: "999px",
  control: "10px",
  small: "6px",
  marquee: "4px",
} as const;

export const shadow = {
  card: "0 1px 2px rgba(0, 0, 0, 0.55)",
  elevated: "0 24px 64px rgba(0, 0, 0, 0.72)",
  glassEdge: "inset 0 1px 0 rgba(255, 255, 255, 0.055)",
  focus: "0 0 0 3px rgba(195, 254, 19, 0.16)",
  focusStrong: "0 0 0 3px rgba(195, 254, 19, 0.28)",
  composer: "0 12px 32px rgba(0, 0, 0, 0.55)",
  node: "0 8px 24px rgba(0, 0, 0, 0.55)",
  hud: "0 10px 30px rgba(0, 0, 0, 0.45)",
  selected2: "0 0 0 2px rgba(195, 254, 19, 0.28)",
} as const;

export const type = {
  body: "15px",
  bodyCompact: "14px",
  bodyLarge: "16px",
  hero: "clamp(24px, 3vw, 33px)",
  pageTitle: "19px",
  sectionTitle: "16px",
  modalTitle: "16.5px",
  control: "13.5px",
  caption: "12.5px",
  label: "12px",
  micro: "10.5px",
  kpi: "20px",
  lineHeight: "1.55",
} as const;

export const motion = {
  fast: "140ms ease",
  base: "180ms ease",
  reduced: "0.01ms",
} as const;

export const glass = {
  background: colors.glass,
  border: `1px solid ${colors.glassBorder}`,
  backdropFilter: "blur(12px)",
} as const;
