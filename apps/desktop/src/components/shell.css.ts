/**
 * shell.css.ts — 全局外壳样式文本（原型 CSS 的原样移植）
 *
 * 负责：OD 布局原语层、`:root` 变量（取值来自 tokens.ts）、基础重置与页面底色、
 * 左侧栏（品牌行 / ⌘K 搜索 / 分组导航 / Projects in space / 底部 workspace 与
 * 账户行）、顶栏、`.view-wrap`，以及各页共用的控件原语（card / pill-btn /
 * badge-pill / seg-tabs / input / textarea / select）与暗色皮肤修正。
 * 不负责：页面专属样式（views/<page>.css.ts）；样式注入（styles.ts）。
 * 存在理由：外壳是 12 页共用，原型用类名 + 级联表达皮肤（暗色修正块靠后覆盖
 * 浅色字面量），只有整段搬运并保持顺序才能得到同样的视觉，而不是逐条挑值。
 *
 * 唯一改写：原型用 `.app-shell.sidebar-collapsed X` 表达折叠态；App.tsx 冻结后没有
 * `.app-shell`，这里把同一组规则重新限定到 `.sidebar.sidebar-collapsed X`。
 */

import { colors, fonts, layout, radius, shadow } from "../tokens";

export const shellCss = `
@layer od-layout {
  [hidden]:not([hidden="until-found" i]) { display: none !important; }
  dialog:not([open]) { display: none !important; }

  :where(.od-stack,.od-row,.od-row-top,.od-cluster,.od-grid,.od-field,.od-stat,.od-cell,.od-tile) > :where(*) { min-width: 0; }

  /* containers */
  .od-stack   { display: flex; flex-direction: column; gap: var(--od-gap, 8px); }
  .od-row     { display: flex; align-items: center; gap: var(--od-gap, 8px); }
  .od-row-top { display: flex; align-items: flex-start; gap: var(--od-gap, 8px); }
  .od-cluster { display: flex; flex-wrap: wrap; align-items: center; gap: var(--od-gap, 8px); }
  .od-fill    { flex: 1 1 0; min-width: 0; }
  .od-fixed   { flex: none; }
  .od-grid    { display: grid; gap: var(--od-gap, 12px); grid-template-columns: repeat(var(--od-cols, 3), minmax(0, 1fr)); }

  /* stacked information */
  .od-stat, .od-field, .od-cell { display: grid; gap: var(--od-gap, 2px); }
  :where(.od-stat,.od-field,.od-cell) > :where(*) { display: block; }
  .od-tile { display: grid; grid-template-rows: auto 1fr; }
  :where(.od-tile) > :where(*) { display: block; }

  /* media keeps its intrinsic ratio by default */
  .od-media { display: block; width: 100%; height: auto; aspect-ratio: var(--od-ratio, auto); }
  .od-media-cover { object-fit: cover; }

  /* functional inline SVG icons */
  .od-icon { display: inline-block; inline-size: var(--od-icon-size, 1em); block-size: var(--od-icon-size, 1em); flex: none; }

  /* data text only */
  .od-truncate { display: block; max-width: 100%; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  .od-clamp-2, .od-clamp-3 { display: -webkit-box; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
  .od-clamp-2 { -webkit-line-clamp: 2; }
  .od-clamp-3 { -webkit-line-clamp: 3; }
  .od-lines-2 { min-height: calc(2 * 1.4em); }
  .od-nowrap  { white-space: nowrap; }
  .od-keep    { word-break: keep-all; overflow-wrap: anywhere; }

  /* screen skeleton */
  .od-screen { display: grid; grid-template-rows: auto minmax(0, 1fr) auto; height: 100%; }
  .od-scroll { overflow-y: auto; overscroll-behavior: contain; min-height: 0; }

  /* horizontal rail */
  .od-rail { display: flex; gap: var(--od-gap, 8px); overflow-x: auto; scroll-snap-type: x proximity; scrollbar-width: none;
             padding-inline: var(--od-rail-pad, 16px); scroll-padding-inline: var(--od-rail-pad, 16px); }
  .od-rail::-webkit-scrollbar { display: none; }
  :where(.od-rail) > :where(*) { flex: none; scroll-snap-align: start; }
  :where(.od-rail) > :where(:last-child) { margin-inline-end: var(--od-rail-pad, 16px); }

  .od-spacer { flex: none; visibility: hidden; pointer-events: none; }
  .od-touch  { min-width: 44px; min-height: 44px; }
}
:root [hidden]:where(:not([hidden="until-found" i])) { display: none; }
/* /OD-LAYOUT-PRIMITIVES v1 */

:root {
  color-scheme: dark;
  --ground-white: ${colors.groundWhite};
  --ground-canvas: ${colors.bg};
  --ground-subtle: ${colors.groundSubtle};
  --ground-rail: ${colors.groundRail};
  --nav-active: ${colors.accent};

  --surface-chrome: ${colors.surfaceChrome};
  --surface-card: ${colors.surfaceCard};
  --surface-float: ${colors.surfaceFloat};
  --surface-modal: #1a1a1c;
  --surface-sidebar: #101012;
  --hair: ${colors.hair};
  --hair-strong: ${colors.hairStrong};
  --glass-edge: ${shadow.glassEdge};
  --field-bg: ${colors.fieldBg};

  --ink-primary: ${colors.inkPrimaryAlt};
  --ink-strong: ${colors.inkStrong};
  --ink-ui: ${colors.inkUi};
  --ink-muted: ${colors.inkMuted};
  --ink-subtle: ${colors.inkSubtle};

  --btn-dark: ${colors.accent};
  --btn-dark-hover: ${colors.accentHover};
  --btn-light: ${colors.btnLight};
  --btn-light-hover: ${colors.btnLightHover};
  --ink-on-accent: ${colors.onAccent};

  --rule-light: ${colors.ruleLight};
  --rule-mid: ${colors.ruleMid};
  --rule-soft: ${colors.ruleSoft};

  --sky-soft: ${colors.accentSoft};
  --sky-selected: ${colors.accentSelected};
  --sky-accent: ${colors.accent};
  --sky-ink: ${colors.accent};

  --active-bg: ${colors.activeBg};
  --active-ink: ${colors.accent};
  --state-green: ${colors.accent};

  --amber-bg: ${colors.amberBg};
  --amber-ink: ${colors.amber};
  --amber-accent: ${colors.amber};

  --red-bg: ${colors.redBg};
  --red-ink: ${colors.redInk};

  --violet-bg: ${colors.violetBg};
  --violet-ink: ${colors.violetInk};

  --shadow-card: ${shadow.card};
  --shadow-elevated: ${shadow.elevated};

  --radius-card: ${radius.card};
  --radius-inner: ${radius.inner};
  --radius-chip: ${radius.chip};
  --radius-pill: ${radius.pill};

  --sidebar-w: ${layout.sidebarExpandedWidth};
  --sidebar-collapsed-w: ${layout.sidebarCollapsedWidth};
  --sidebar-backdrop: ${colors.sidebarBackdrop};

  --font-display: ${fonts.display};
  --font-sans: ${fonts.prototypeSans};
  --font-mono: ${fonts.prototypeMono};
}

* { box-sizing: border-box; margin: 0; padding: 0; }

html, body {
  min-height: 100%;
  font-family: var(--font-sans);
  background-color: var(--ground-canvas);
  background-image:
    linear-gradient(180deg, #151515 0%, #0b0b0b 38%, #050505 100%),
    radial-gradient(1150px 880px at 4% -10%, rgba(255, 255, 255, 0.34), transparent 66%),
    radial-gradient(1500px 1000px at 92% -22%, rgba(255, 255, 255, 0.10), transparent 74%),
    radial-gradient(1100px 840px at 42% 112%, rgba(255, 255, 255, 0.055), transparent 72%),
    radial-gradient(620px 620px at 98% 92%, rgba(195, 254, 19, 0.045), transparent 72%),
    radial-gradient(320px 260px at 2% 2%, rgba(195, 254, 19, 0.09), transparent 72%);
  background-attachment: fixed;
  background-repeat: no-repeat;
  color: var(--ink-primary);
  font-size: 15px;
  line-height: 1.55;
  -webkit-font-smoothing: antialiased;
}

h1, h2, h3, .wordmark, .page-title, .home-hero-title { font-family: var(--font-display); }
button, input, textarea, select { font-family: inherit; color: inherit; }
button { border: none; background: none; cursor: pointer; }
a { color: inherit; text-decoration: none; }

button:focus-visible, input:focus-visible, textarea:focus-visible, select:focus-visible, a:focus-visible, [tabindex="0"]:focus-visible {
  outline: 2px solid var(--sky-accent);
  outline-offset: 2px;
}

/* Shell layout: App.tsx (frozen) is a flex row of <Sidebar/> + <main>. */
.main-area { display: flex; flex-direction: column; min-width: 0; min-height: 100vh; width: 100%; }

/* CV-53 P1 S08: narrow-screen menu bar. Hidden on desktop, shown at <=920px. */
.mobile-bar {
  display: none; align-items: center; justify-content: space-between;
  padding: 10px 14px; background: var(--surface-chrome); border-bottom: 1px solid var(--hair);
  -webkit-backdrop-filter: blur(24px) saturate(120%); backdrop-filter: blur(24px) saturate(120%);
  position: sticky; top: 0; z-index: 35;
}
.mobile-brand { display: inline-flex; align-items: center; font-family: var(--font-display); font-size: 18px; font-weight: 800; letter-spacing: -0.6px; color: var(--ink-strong); }

/* Spacious collapsible sidebar */
.sidebar {
  position: sticky;
  top: 0;
  height: 100vh;
  isolation: isolate;
  background: var(--surface-sidebar);
  border-right: 1px solid var(--hair);
  box-shadow: var(--glass-edge);
  padding: 14px 12px 12px;
  width: var(--sidebar-w);
  flex: none;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 8px;
  z-index: 40;
  transition: width 180ms ease, padding 180ms ease;
}
.sidebar.sidebar-collapsed { width: var(--sidebar-collapsed-w); padding: 10px 8px; gap: 6px; }

.sidebar-top {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-height: 0;
  flex: 1 1 auto;
  overflow-y: auto;
  overflow-x: hidden;
  scrollbar-width: none;
}
.sidebar-top::-webkit-scrollbar { display: none; }

.brand-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 2px 6px 4px;
  min-height: 36px;
}
.sidebar.sidebar-collapsed .brand-bar { flex-direction: column; justify-content: center; gap: 4px; padding: 2px 0 4px; }
.brand-left { display: flex; align-items: center; gap: 8px; min-width: 0; }
.wordmark { font-size: 22px; font-weight: 800; letter-spacing: -0.9px; color: var(--ink-strong); line-height: 1; }
.brand-badge {
  font-size: 10.5px; font-weight: 700; padding: 2px 7px; border-radius: var(--radius-pill);
  background: var(--sky-soft); color: var(--sky-ink);
}
.sidebar-collapse-btn {
  width: 30px; height: 30px; border-radius: 8px; color: var(--ink-muted);
  display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0;
  transition: background 140ms ease, color 140ms ease;
}
.sidebar-collapse-btn:hover { background: var(--ground-rail); color: var(--ink-strong); }

.sidebar.sidebar-collapsed .brand-left .nav-text,
.sidebar.sidebar-collapsed .nav-group-label,
.sidebar.sidebar-collapsed .nav-text,
.sidebar.sidebar-collapsed .nav-pill-count,
.sidebar.sidebar-collapsed .cmdk-label,
.sidebar.sidebar-collapsed .kbd-chip,
.sidebar.sidebar-collapsed .recent-header-row,
.sidebar.sidebar-collapsed .recent-item-name,
.sidebar.sidebar-collapsed .recent-proj-time,
.sidebar.sidebar-collapsed .user-meta,
.sidebar.sidebar-collapsed .user-chevron,
.sidebar.sidebar-collapsed .sidebar-space-meta,
.sidebar.sidebar-collapsed .sidebar-space-chev,
.sidebar.sidebar-collapsed .sidebar-persona-badge {
  display: none !important;
}
.sidebar.sidebar-collapsed .sidebar-persona-pill {
  justify-content: center;
  padding: 5px 0 !important;
}
@media (min-width: 921px) {
  .sidebar.sidebar-collapsed .brand-lockup { display: none; }
  .sidebar.sidebar-collapsed .brand-mascot { display: block; }
}

.cmdk-trigger {
  width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 8px 10px; border-radius: 10px; background: var(--ground-subtle); border: 1px solid var(--rule-light);
  color: var(--ink-muted); font-size: 12.5px; transition: border-color 140ms ease, background 140ms ease;
}
.cmdk-left { --od-gap: 8px; }
.cmdk-trigger:hover { background: var(--ground-rail); border-color: var(--rule-mid); color: var(--ink-primary); }
.sidebar.sidebar-collapsed .cmdk-trigger { justify-content: center; padding: 6px 0; min-height: 32px; }

.kbd-chip {
  font-family: var(--font-mono); font-size: 10.5px; padding: 1px 6px; border-radius: 6px;
  border: 1px solid var(--rule-light); background: var(--ground-white); color: var(--ink-muted);
}

.nav-group-label {
  padding: 3px 10px 2px; font-size: 10.5px; font-weight: 700;
  text-transform: uppercase; letter-spacing: 0.65px; color: var(--ink-subtle);
}
.nav-divider { height: 1px; background: var(--rule-light); margin: 7px 10px; flex-shrink: 0; }
.sidebar.sidebar-collapsed .nav-divider { width: 26px; margin: 4px auto; }
.nav-section { display: flex; flex-direction: column; gap: 2px; }

.nav-item {
  position: relative; width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 6px 10px; border-radius: 10px; font-size: 13.5px; font-weight: 500; color: var(--ink-ui);
  transition: background 140ms ease, color 140ms ease; text-align: left; min-height: 34px;
}
.nav-item:hover { background: var(--ground-rail); }
.nav-item.active { background: var(--nav-active); color: var(--ink-strong); font-weight: 600; }
.sidebar.sidebar-collapsed .nav-item { justify-content: center; padding: 5px 0; min-height: 34px; border-radius: 8px; }
.sidebar.sidebar-collapsed .nav-item.active { background: var(--sky-soft); color: var(--sky-ink); }
.nav-item-left { display: flex; align-items: center; gap: 10px; min-width: 0; }
.nav-pill-count {
  font-size: 11px; font-weight: 600; padding: 1px 7px; border-radius: var(--radius-pill);
  background: var(--ground-rail); color: var(--ink-muted); flex-shrink: 0;
}
.nav-item.active .nav-pill-count { background: var(--ground-white); color: var(--sky-ink); }

.recent-group { border-top: 1px solid var(--rule-light); padding-top: 8px; margin-top: 4px; }
.sidebar.sidebar-collapsed .recent-group { border-top: none; padding-top: 2px; margin-top: 2px; }
.recent-collapsed-label {
  display: none; font-size: 10.5px; font-weight: 700; letter-spacing: 0.6px;
  text-transform: uppercase; color: var(--ink-subtle); text-align: center; margin-bottom: 4px;
}
.sidebar.sidebar-collapsed .recent-collapsed-label { display: block; }
.recent-header-row { display: flex; align-items: center; justify-content: space-between; gap: 4px; padding: 2px 6px 2px 10px; }
.recent-toggle { flex: 1 1 0; display: flex; align-items: center; gap: 6px; padding: 4px 0; font-size: 11.5px; font-weight: 600; color: var(--ink-muted); text-align: left; }
.recent-chevron, .sidebar-space-chev, .user-chevron { display: inline-flex; color: var(--ink-muted); }
.recent-toggle .recent-chevron { transition: transform 150ms ease; }
.recent-toggle[aria-expanded="false"] .recent-chevron { transform: rotate(-90deg); }
.recent-add-btn { width: 24px; height: 24px; border-radius: 8px; color: var(--ink-muted); display: inline-flex; align-items: center; justify-content: center; }
.recent-add-btn:hover { background: var(--ground-rail); color: var(--ink-strong); }
.recent-list { display: flex; flex-direction: column; gap: 3px; margin-top: 4px; }
.sidebar.sidebar-collapsed .recent-list { display: flex !important; margin-top: 0; gap: 4px; }
.recent-item-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 2px;
  border-radius: 8px;
  transition: background 140ms ease;
}
.recent-item-row:hover { background: var(--ground-rail); }
.recent-item-row.active { background: rgba(195, 254, 19, 0.10); }
.recent-item {
  flex: 1 1 0; min-width: 0; display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 5px 10px; border-radius: 8px; font-size: 12.5px; color: var(--ink-ui); text-align: left;
  transition: background 140ms ease, color 140ms ease;
}
.recent-item:hover { background: transparent; }
.recent-item.active { background: transparent; color: var(--sky-ink); font-weight: 600; }
.recent-delete-btn {
  flex: 0 0 auto;
  width: 22px;
  height: 22px;
  margin-right: 4px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--ink-subtle);
  opacity: 0;
  transition: opacity 140ms ease, background 140ms ease, color 140ms ease;
}
.recent-item-row:hover .recent-delete-btn,
.recent-item-row.active .recent-delete-btn,
.recent-delete-btn:focus-visible {
  opacity: 1;
}
.recent-delete-btn:hover { background: var(--red-bg); color: var(--red-ink); }
.sidebar.sidebar-collapsed .recent-delete-btn { display: none !important; }
.recent-empty-note { padding: 6px 10px; font-size: 11.5px; color: var(--ink-subtle); }
.recent-item-left { display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1 1 0; }
.recent-proj-icon { width: 22px; height: 22px; border-radius: 6px; display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; background: rgba(255,255,255,0.055); color: #a3a3a3; }
.recent-proj-time { font-size: 10.5px; color: var(--ink-subtle); flex-shrink: 0; }
.sidebar.sidebar-collapsed .recent-item { justify-content: center; padding: 3px 0; }
.sidebar.sidebar-collapsed .recent-item-left { flex: 0 0 auto; justify-content: center; }
.sidebar.sidebar-collapsed .recent-proj-icon { width: 32px; height: 32px; border-radius: 8px; }

/* Bottom-Left Dock: Space + Invite + Account Footer */
.sidebar-bottom-stack {
  position: relative; border-top: 1px solid var(--rule-light); padding-top: 10px;
  display: flex; flex-direction: column; gap: 7px; flex-shrink: 0;
}
.sidebar-space-invite-row { display: flex; align-items: center; gap: 6px; }
.sidebar.sidebar-collapsed .sidebar-space-invite-row { flex-direction: column; gap: 5px; }
.sidebar-space-btn {
  flex: 1 1 0; min-width: 0; display: flex; align-items: center; gap: 8px;
  padding: 6px 9px; border-radius: 10px; border: 1px solid var(--rule-light);
  background: var(--ground-subtle); text-align: left; transition: background 140ms ease, border-color 140ms ease;
}
.sidebar-space-btn:hover { background: var(--ground-rail); border-color: var(--rule-mid); }
.sidebar.sidebar-collapsed .sidebar-space-btn { width: 38px; height: 38px; padding: 0; justify-content: center; flex: none; }
.ws-avatar {
  width: 24px; height: 24px; border-radius: 8px; background: var(--ink-strong); color: #fff;
  display: inline-flex; align-items: center; justify-content: center; font-weight: 700; font-size: 11px; flex-shrink: 0;
}
.sidebar-space-meta { display: flex; flex-direction: column; flex: 1 1 0; min-width: 0; line-height: 1.25; }
.sidebar-space-name { font-size: 12px; font-weight: 700; color: var(--ink-strong); }
.sidebar-space-sub { font-size: 10.5px; color: var(--ink-muted); }
.sidebar-invite-btn {
  width: 34px; height: 36px; border-radius: 10px; border: 1px solid var(--rule-light);
  background: var(--ground-white); color: var(--ink-ui);
  display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0;
  transition: background 140ms ease, border-color 140ms ease;
}
.sidebar-invite-btn:hover { background: var(--ground-rail); border-color: var(--rule-mid); }
.sidebar.sidebar-collapsed .sidebar-invite-btn { width: 38px; height: 34px; }

.user-footer-row { display: flex; align-items: center; gap: 6px; }
.sidebar.sidebar-collapsed .user-footer-row { flex-direction: column; gap: 5px; }
.user-login-btn {
  position: relative; flex: 1 1 0; min-width: 0; display: flex; align-items: center; gap: 8px;
  padding: 6px 9px; border-radius: 12px; border: 1px solid var(--rule-light);
  background: var(--ground-white); text-align: left; transition: border-color 140ms ease, background 140ms ease;
}
.user-login-btn:hover, .user-login-btn[aria-expanded="true"] { border-color: var(--sky-accent); background: var(--sky-soft); }
.sidebar.sidebar-collapsed .user-login-btn { width: 38px; height: 38px; padding: 0; justify-content: center; flex: none; }
.user-avatar-badge {
  width: 28px; height: 28px; border-radius: 50%; background: rgba(255, 255, 255, 0.07); color: var(--sky-accent);
  font-weight: 700; font-size: 12px; display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0;
  box-shadow: inset 0 0 0 1.4px rgba(195, 254, 19, 0.55);
}
.user-meta { display: flex; flex-direction: column; min-width: 0; flex: 1 1 0; }
.user-name { font-size: 12.5px; font-weight: 700; color: var(--ink-strong); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.user-status-line { font-size: 11px; color: var(--ink-muted); display: flex; align-items: center; gap: 5px; }
.dot-status { width: 7px; height: 7px; border-radius: 50%; display: inline-block; flex-shrink: 0; }
.dot-green { background: var(--state-green); }

.bell-btn {
  position: relative; width: 34px; height: 38px; border-radius: 10px;
  border: 1px solid var(--rule-light); background: var(--ground-white);
  display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0;
}
.bell-btn:hover { background: var(--ground-rail); }
.sidebar.sidebar-collapsed .bell-btn { width: 38px; height: 34px; }
.bell-dot { position: absolute; top: 8px; right: 8px; width: 7px; height: 7px; border-radius: 50%; background: var(--amber-accent); }
/* cv48 只增：通知行未读圆点（原型 .dot-amber，L388）。 */
.dot-amber { background: var(--amber-accent); }

/* cv48 只增：Expanded Bottom-Left Account Flyout（原型 L400-416 原样移植；
   唯一改写：折叠态选择器从 .app-shell.sidebar-collapsed 前缀改为
   .sidebar.sidebar-collapsed，与 shell.css 既有折叠态改写约定一致）。 */
.account-flyout {
  position: fixed; left: 12px; bottom: 72px; width: 316px; max-width: calc(100vw - 24px);
  z-index: 95; background: var(--surface-modal); border: 1px solid var(--hair-strong);
  border-radius: 18px; padding: 14px; box-shadow: var(--shadow-elevated), var(--glass-edge);
  display: flex; flex-direction: column; gap: 11px;
}
.sidebar.sidebar-collapsed .account-flyout { left: 76px; bottom: 16px; }
.flyout-row {
  width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 7px 9px; border-radius: 10px; font-size: 12.5px; font-weight: 500; color: var(--ink-ui);
}
.flyout-row:hover { background: var(--ground-rail); color: var(--ink-strong); }
.flyout-row.danger { color: var(--red-ink); }
.flyout-row.danger:hover { background: var(--red-bg); }
.flyout-row-left { display: flex; align-items: center; gap: 9px; min-width: 0; }
.flyout-row-left .od-icon { color: var(--ink-subtle); flex-shrink: 0; }
.flyout-row:hover .flyout-row-left .od-icon { color: var(--ink-strong); }
.flyout-row.danger .flyout-row-left .od-icon { color: inherit; }
.quota-track { height: 6px; border-radius: 99px; background: var(--ground-rail); overflow: hidden; }
.quota-fill { height: 100%; border-radius: 99px; background: var(--sky-accent); }

/* cv48 只增：workbench toast（原型 .toast L1011-1015 + L1206 暗色修正）。 */
.toast {
  position: fixed; right: 22px; bottom: 22px; z-index: 90; padding: 10px 16px;
  border-radius: var(--radius-pill); background: var(--ink-strong); color: var(--ink-on-accent);
  font-size: 13px; font-weight: 600; box-shadow: var(--shadow-elevated);
}
.toast { background: var(--surface-modal); color: #f4f4f4; border: 1px solid var(--hair-strong); }

/* Dialogs: match reference layout (centered, opaque dark surface, blurred backdrop, internal body scroll). */
dialog.modal {
  margin: auto;
  width: min(560px, calc(100vw - 24px));
  max-height: calc(100vh - 36px);
  border: 1px solid var(--hair-strong);
  border-radius: 18px;
  background: #1a1a1c;
  color: var(--ink-primary);
  box-shadow: var(--shadow-elevated), var(--glass-edge);
  padding: 0;
  overflow: hidden;
}
dialog.modal[open] { display: flex; flex-direction: column; }
dialog.modal.modal-wide { width: min(780px, calc(100vw - 24px)); }
dialog.modal::backdrop {
  background: rgba(0, 0, 0, 0.62);
  -webkit-backdrop-filter: blur(3px);
  backdrop-filter: blur(3px);
}
.modal-head {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 16px 20px;
  border-bottom: 1px solid var(--rule-light);
}
.modal-title { font-size: 16.5px; font-weight: 700; color: var(--ink-strong); margin: 0; }
.close-x {
  flex: 0 0 auto;
  width: 28px;
  height: 28px;
  border-radius: 50%;
  border: 1px solid var(--rule-light);
  background: var(--ground-rail);
  color: var(--ink-muted);
  font-size: 14px;
  line-height: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: background 140ms ease, color 140ms ease, border-color 140ms ease;
}
.close-x:hover { background: var(--btn-light-hover); color: var(--ink-strong); border-color: var(--rule-mid); }
.modal-body { flex: 1 1 auto; min-height: 0; padding: 18px 20px; overflow-y: auto; }

/* cv48 只增：账户浮层 Layout Density = Compact 的全局生效（原型 L161/L447/L455）。 */
body.density-compact { font-size: 14px; }
body.density-compact .view-wrap { padding: 14px 18px 28px; }
body.density-compact .card { padding: 13px; }

/* Topbar & view wrap: frosted translucent glass matching reference HTML */
.topbar {
  position: sticky; top: 0; z-index: 30;
  background: rgba(20, 20, 20, 0.26);
  -webkit-backdrop-filter: blur(34px) saturate(135%);
  backdrop-filter: blur(34px) saturate(135%);
  border-bottom: 1px solid var(--hair);
  padding: 13px 26px; display: flex; align-items: center; justify-content: space-between; gap: 14px; flex-wrap: wrap;
}
.page-title { font-size: 19px; font-weight: 700; letter-spacing: -0.35px; color: var(--ink-strong); }
.page-sub { font-size: 12.5px; color: var(--ink-muted); }
.topbar-title-row { --od-gap: 8px; }
.topbar-project-badge { cursor: pointer; }
.view-wrap { padding: 20px 26px 40px; max-width: 1380px; width: 100%; margin: 0 auto; flex: 1 1 auto; }
.view-wrap.canvas-mode { max-width: none; padding: 12px 16px 16px; }

/* Reusable Controls & Cards */
.card {
  background: var(--surface-card); border: 1px solid var(--hair);
  border-radius: var(--radius-card); padding: 18px;
  box-shadow: var(--shadow-card), var(--glass-edge);
}
.card-subtle {
  background: var(--ground-subtle); border: 1px solid var(--rule-soft);
  border-radius: var(--radius-inner); padding: 12px;
}
.section-title { font-size: 16px; font-weight: 700; color: var(--ink-strong); }
.section-sub { font-size: 13px; color: var(--ink-muted); }
.field-label { display: block; font-size: 12px; font-weight: 600; color: var(--ink-muted); margin-bottom: 5px; }

.input, .textarea, .select {
  width: 100%; border: 1px solid var(--hair); border-radius: 10px;
  padding: 8px 11px; font-size: 13.5px; background: var(--field-bg); color: var(--ink-primary);
  transition: border-color 140ms ease;
}
.input, .textarea, .select { transition: border-color 140ms ease, box-shadow 140ms ease; }
.input:focus, .textarea:focus, .select:focus {
  border-color: rgba(195, 254, 19, 0.55); outline: none;
  box-shadow: 0 0 0 3px rgba(195, 254, 19, 0.14);
}
.input:focus-visible, .textarea:focus-visible, .select:focus-visible { outline: none; }
.textarea { resize: vertical; line-height: 1.55; }
select.select {
  appearance: none;
  -webkit-appearance: none;
  padding-right: 28px !important;
  background-color: var(--field-bg);
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg' width='12' height='12' viewBox='0 0 12 12' fill='none' stroke='%23a3a39e' stroke-width='1.7' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M2.5 4.5 6 8l3.5-3.5'/%3E%3C/svg%3E");
  background-repeat: no-repeat;
  background-position: right 8px center;
  background-size: 12px 12px;
  cursor: pointer;
}
select.select:hover { border-color: var(--rule-mid); }
select.select option { background: #1a1a1c; color: var(--ink-primary); }

/* Custom opaque dark dropdown menu (replaces native WKWebView light popup) */
.dark-select-menu {
  z-index: 1200;
  background: #1a1a1c;
  border: 1px solid var(--hair-strong);
  border-radius: 10px;
  padding: 4px;
  overflow-y: auto;
  box-shadow: var(--shadow-elevated), var(--glass-edge);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.dark-select-option {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 7px 10px;
  border-radius: 7px;
  font-size: 12.5px;
  line-height: 1.3;
  color: var(--ink-ui);
  background: transparent;
  text-align: left;
  cursor: pointer;
  transition: background 110ms ease, color 110ms ease;
}
.dark-select-option:hover,
.dark-select-option.is-active {
  background: #27272b;
  color: var(--ink-strong);
}
.dark-select-option.is-selected {
  background: rgba(195, 254, 19, 0.14);
  color: var(--sky-accent);
  font-weight: 600;
}
.dark-select-option:disabled { opacity: 0.45; cursor: not-allowed; }
.dark-select-option-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dark-select-check { flex-shrink: 0; font-size: 11px; color: var(--sky-accent); }

/* Brand accent checkboxes & radios (eliminate system blue across WKWebView) */
input[type="checkbox"],
input[type="radio"] {
  accent-color: var(--sky-accent);
  -webkit-appearance: none;
  appearance: none;
  width: 15px;
  height: 15px;
  flex-shrink: 0;
  border: 1.5px solid var(--rule-mid);
  background: var(--field-bg);
  vertical-align: middle;
  cursor: pointer;
  display: inline-grid;
  place-content: center;
  transition: background 140ms ease, border-color 140ms ease, box-shadow 140ms ease;
}
input[type="checkbox"] { border-radius: 4px; }
input[type="radio"] { border-radius: 50%; }
input[type="checkbox"]:hover,
input[type="radio"]:hover { border-color: rgba(195, 254, 19, 0.65); }
input[type="checkbox"]:checked,
input[type="radio"]:checked {
  background-color: var(--sky-accent);
  border-color: var(--sky-accent);
}
input[type="checkbox"]:checked::before {
  content: "";
  width: 9px;
  height: 9px;
  background: #0a0a0a;
  clip-path: polygon(14% 44%, 0 65%, 50% 100%, 100% 16%, 80% 0%, 43% 62%);
}
input[type="radio"]:checked::before {
  content: "";
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #0a0a0a;
}
input[type="checkbox"]:disabled,
input[type="radio"]:disabled { opacity: 0.45; cursor: not-allowed; }

.pill-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  border-radius: var(--radius-pill); padding: 8px 15px; font-size: 13px; font-weight: 600;
  white-space: nowrap; transition: background 140ms ease, border-color 140ms ease, color 140ms ease;
  min-height: 26px;
}
.pill-sm { padding: 5px 11px; font-size: 12px; }
.pill-dark { background: var(--btn-dark); color: var(--ink-on-accent); }
.pill-dark:hover { background: var(--btn-dark-hover); }
.pill-light { background: var(--btn-light); color: var(--ink-strong); }
.pill-light:hover { background: var(--btn-light-hover); }
/* Dialog and dark overlay surfaces use #1a1a1c, which swallows default #1e1e1e .pill-light buttons. */
dialog.modal .pill-light,
.account-flyout .pill-light,
.canvas-skill-popover .pill-light,
.node-float-toolbar .pill-light,
.node-attached-composer .pill-light {
  background: #26262a;
  border: 1px solid rgba(255, 255, 255, 0.16);
}
dialog.modal .pill-light:hover,
.account-flyout .pill-light:hover,
.canvas-skill-popover .pill-light:hover,
.node-float-toolbar .pill-light:hover,
.node-attached-composer .pill-light:hover {
  background: #323238;
  border-color: rgba(255, 255, 255, 0.28);
}
.pill-outline { border: 1px solid var(--rule-mid); background: var(--ground-white); color: var(--ink-ui); }
.pill-outline:hover { background: var(--ground-rail); }
.pill-sky { background: var(--sky-soft); border: 1px solid var(--sky-selected); color: var(--sky-ink); }
.pill-danger { background: var(--red-bg); border: 1px solid rgba(242, 139, 130, 0.28); color: var(--red-ink); }
.pill-danger:hover { background: rgba(242, 139, 130, 0.24); }
.pill-btn:disabled { opacity: 0.48; cursor: not-allowed; }

.badge-pill {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 3px 9px; border-radius: var(--radius-pill); font-size: 11px; font-weight: 600;
}
.badge-active { background: var(--active-bg); color: var(--active-ink); }
.badge-sky { background: var(--sky-soft); color: var(--sky-ink); }
.badge-amber { background: var(--amber-bg); color: var(--amber-ink); }
.badge-red { background: var(--red-bg); color: var(--red-ink); }
.badge-violet { background: var(--violet-bg); color: var(--violet-ink); }
.badge-neutral { background: var(--ground-rail); color: var(--ink-ui); }
.badge-soon { background: transparent; color: var(--ink-subtle); border: 1px dashed var(--rule-light); }
.plat-mark { display: inline-flex; align-items: center; justify-content: center; border-radius: 6px; background: var(--ground-rail); color: var(--ink-strong); flex-shrink: 0; }
.plat-mark svg { display: block; }
.plat-mark-fallback { font-weight: 800; letter-spacing: -0.2px; color: var(--ink-muted); }
/* m1-ui-visual-b2 只增：日历事件 chip 的 0.8x / 0.9x 平台图标（box = size*1.55，glyph = size）。 */
.pm-8 { width: 12px; height: 12px; }
.pm-9 { width: 14px; height: 14px; }
.pm-8 svg { width: 8px; height: 8px; }
.pm-9 svg { width: 9px; height: 9px; }
.plat-mark-fallback.pm-8, .plat-mark-fallback.pm-9 { font-size: 7px; }
.pm-10 { width: 16px; height: 16px; }
.pm-11 { width: 17px; height: 17px; }
.pm-12 { width: 19px; height: 19px; }
.pm-14 { width: 22px; height: 22px; }
.pm-10 svg { width: 10px; height: 10px; }
.pm-11 svg { width: 11px; height: 11px; }
.pm-12 svg { width: 12px; height: 12px; }
.pm-14 svg { width: 14px; height: 14px; }
.plat-mark-fallback.pm-10, .plat-mark-fallback.pm-11 { font-size: 7px; }
.plat-mark-fallback.pm-12 { font-size: 8px; }
.plat-mark-fallback.pm-14 { font-size: 9px; }

.seg-tabs { display: inline-flex; flex-wrap: wrap; gap: 4px; padding: 4px; border-radius: 12px; background: var(--ground-rail); }
.seg-tab { padding: 6px 12px; border-radius: 8px; font-size: 12.5px; font-weight: 600; color: var(--ink-muted); min-height: 26px; }

.cards-3col { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; }
.cards-2col { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
.persona-chip-dot {
  width: 22px; height: 22px; border-radius: 50%; display: inline-flex; align-items: center;
  justify-content: center; font-size: 11px; font-weight: 700; flex-shrink: 0;
  background: rgba(255, 255, 255, 0.11);
  color: #ffffff;
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.22);
}
.pill-dark .persona-chip-dot { background: rgba(10, 10, 10, 0.20); color: #0a0a0a; box-shadow: inset 0 0 0 1px rgba(10, 10, 10, 0.18); }

/* Icon size classes (replace the prototype's inline --od-icon-size) */
.ic-10 { --od-icon-size: 10px; }
.ic-11 { --od-icon-size: 11px; }
.ic-12 { --od-icon-size: 12px; }
.ic-13 { --od-icon-size: 13px; }
.ic-14 { --od-icon-size: 14px; }
.ic-15 { --od-icon-size: 15px; }
.ic-16 { --od-icon-size: 16px; }
.ic-17 { --od-icon-size: 17px; }
/* m1-ui-visual-b4 只增：community thumb 类型图标（原型 uiIcon(icon, 20)，L6613；
   lead 批复：.ic-<px> 类族同款尾部只增，等价原型 inline --od-icon-size:20px）。 */
.ic-20 { --od-icon-size: 20px; }
.rail-grip-svg { width: 14px; height: 6px; }

/* Contract-only hooks: testids the prototype has no visible control for. */
.sr-only {
  position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
  overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0;
}

/* ---- Dark workbench skin: surfaces written as light literals ---- */
.ws-avatar { background: #2a2a2a; color: #f5f5f5; }

/* Lime is the accent, so anything that sits on lime needs dark ink. */
.pill-dark, .pill-dark:hover { color: #0a0a0a; }
.pill-dark .plat-mark, .pill-dark:hover .plat-mark,
.mode-pill.active .plat-mark, .nav-item.active .plat-mark,
.prov-chip.active .plat-mark { background: rgba(10, 10, 10, 0.14); color: #0a0a0a; }
.pill-dark .plat-mark-fallback, .pill-dark:hover .plat-mark-fallback,
.mode-pill.active .plat-mark-fallback, .nav-item.active .plat-mark-fallback,
.prov-chip.active .plat-mark-fallback { color: #0a0a0a; }
.cmdk-result-btn {
  display: flex; align-items: center; justify-content: space-between; width: 100%;
  text-align: left; background: var(--ground-subtle); border: 1px solid var(--rule-soft);
  border-radius: 10px; padding: 8px 10px; color: var(--ink-ui); cursor: pointer;
  transition: background 140ms ease, border-color 140ms ease;
}
.cmdk-result-btn:hover, .cmdk-result-btn:focus-visible { background: var(--ground-rail); border-color: var(--rule-mid); }
.picker-asset-btn {
  display: grid; gap: 4px; text-align: left; background: transparent;
  border: 1px solid var(--rule-soft); border-radius: var(--radius-inner);
  padding: 6px; color: var(--ink-ui); cursor: pointer;
  transition: background 140ms ease, border-color 140ms ease;
}
.picker-asset-btn:hover, .picker-asset-btn:focus-visible { background: var(--ground-rail); border-color: var(--sky-selected); }
.nav-item.active, .nav-item.active:hover,
.sidebar.sidebar-collapsed .nav-item.active { background: var(--nav-active); color: #0a0a0a; }
.nav-item.active .nav-pill-count { background: transparent; color: rgba(10, 10, 10, 0.60); }
.recent-item.active { background: rgba(195, 254, 19, 0.10); color: var(--sky-ink); }
.seg-tab.active { background: #262626; box-shadow: none; color: #ffffff; }
/* Secondary controls stay neutral so lime keeps meaning "primary action". */
.pill-sky { background: rgba(255, 255, 255, 0.05); border-color: var(--rule-mid); color: var(--ink-ui); }
.pill-sky:hover { background: rgba(255, 255, 255, 0.10); }

/* Glass sheen: a pane catches light along its top-left edge. */
.sidebar, .topbar, .card, .card-subtle, .composer-card, .canvas-node,
.canvas-hud-pill, .canvas-tool-rail, .canvas-minimap {
  background-image: linear-gradient(140deg, rgba(255, 255, 255, 0.085) 0%, rgba(255, 255, 255, 0.02) 34%, rgba(255, 255, 255, 0) 60%);
}

/* Focus + selection rings: blue belonged to the light theme. */
button:focus-visible, input:focus-visible, textarea:focus-visible, select:focus-visible, a:focus-visible, [tabindex="0"]:focus-visible { outline-color: var(--sky-accent); }
.input:focus, .textarea:focus, .select:focus { border-color: rgba(195, 254, 19, 0.55); box-shadow: 0 0 0 3px rgba(195, 254, 19, 0.14); }

/* Secondary text inside the lime-tinted active row needs its own lift. */
.recent-item.active .recent-proj-time,
.recent-item.active .od-truncate { color: #c6c6c6; }
/* The one place the project tile earns colour: the project you are actually in. */
.recent-item.active .recent-proj-icon {
  background: rgba(195, 254, 19, 0.16) !important;
  color: #c3fe13 !important;
  box-shadow: inset 0 0 0 1px rgba(195, 254, 19, 0.22);
}
.recent-item:not(.active):hover .recent-proj-icon { background: rgba(255, 255, 255, 0.09) !important; color: #d4d4d4 !important; }

/* Sidebar brand: the supplied lockup, nothing typed. */
.brand-lockup-btn { display: inline-flex; align-items: center; padding: 2px 0; border-radius: 10px; }
.brand-lockup-btn:focus-visible { outline: 2px solid var(--sky-accent); outline-offset: 4px; }
.brand-lockup { display: block; width: 106px; height: auto; image-rendering: pixelated; }
.brand-mascot { display: none; width: 34px; height: auto; image-rendering: pixelated; }
.brand-lockup-fallback { display: none; font-family: var(--font-display); font-size: 22px; font-weight: 800; letter-spacing: -0.9px; color: var(--ink-strong); }

@media (max-width: 920px) {
  /* CV-53 P1 S08: sidebar becomes an off-canvas drawer toggled by the menu button. */
  .mobile-bar { display: flex; }
  .sidebar {
    position: fixed; left: 0; top: 0; width: var(--sidebar-w);
    background: var(--surface-sidebar);
    transform: translateX(-105%); transition: transform 180ms ease;
    box-shadow: var(--shadow-elevated);
  }
  .sidebar.open { transform: translateX(0); }
  .sidebar-backdrop { position: fixed; inset: 0; background: var(--sidebar-backdrop); z-index: 38; }
  .sidebar-backdrop[hidden] { display: none; }
  .topbar { padding: 12px 16px; }
  .view-wrap { padding: 16px 16px 32px; }
  .cards-3col, .cards-2col { grid-template-columns: 1fr; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { transition-duration: 0.01ms !important; animation-duration: 0.01ms !important; }
}

/* fix2 B2-F3 只增：原型 tap-target 段（L1356-1363）移植时漏掉的三条。
   .pill-btn.pill-sm 的 0-2-0 特异性必须压过页面级 .habit-chip/.habit-layer-chip
   的 min-height:28px（原型 L812），否则 studio 页头卡比原型高 2px；
   button.badge-pill 24px 撑起 library 卡标签行（19->24，每卡 -5px 的根）；
   button.od-truncate 24px + inline-flex 撑起 calendar plan-row 左簇
   （16->24，每行 -5.7px、strip -11.5px 的根）。全部逐字取自原型。 */
.pill-btn.pill-sm, .pill-btn[style*="font-size:11px"], .pill-btn[style*="font-size:12px"] { min-height: 26px; }
.recent-toggle { min-height: 24px; }
button.badge-pill { min-height: 24px; }
button.od-truncate { min-height: 24px; display: inline-flex; align-items: center; }

/* m1-ui-visual-b3 只增：campaigns 渠道行 / persona 目的地卡的平台图标尺寸
   （原型 renderPlatformIcon 是 inline style 公式：box=round(size*1.55)、
   glyph=size、fallback=max(7,round(size*0.62))；13 -> 20/13/8，18 -> 28/18/11。
   lead 批复：最小只增，仅此两组尺寸类）。 */
.pm-13 { width: 20px; height: 20px; }
.pm-13 svg { width: 13px; height: 13px; }
.plat-mark-fallback.pm-13 { font-size: 8px; }
.pm-18 { width: 28px; height: 28px; }
.pm-18 svg { width: 18px; height: 18px; }
.plat-mark-fallback.pm-18 { font-size: 11px; }

/* macOS Tauri overlay titlebar safe area (inactive in plain browsers and on Windows/Linux). */
.sidebar-titlebar-drag,
.desktop-titlebar-drag-overlay {
  display: none;
}

html.is-macos-tauri {
  --macos-titlebar-h: 36px;
}

html.is-macos-tauri .sidebar {
  padding-top: 0;
  gap: 6px;
}

html.is-macos-tauri .sidebar-titlebar-drag {
  display: block;
  flex: 0 0 var(--macos-titlebar-h);
  height: var(--macos-titlebar-h);
  align-self: stretch;
  margin: 0 -12px;
  width: auto;
  user-select: none;
  -webkit-user-select: none;
  background: transparent;
}

html.is-macos-tauri .sidebar.sidebar-collapsed {
  width: 80px;
  padding-top: 0;
}

html.is-macos-tauri .sidebar.sidebar-collapsed .sidebar-titlebar-drag {
  margin: 0 -8px;
}

html.is-macos-tauri .sidebar.sidebar-collapsed .account-flyout {
  left: 88px;
}

html.is-macos-tauri .sidebar-top {
  padding-top: 2px;
}

html.is-macos-tauri .sidebar-top > * {
  flex-shrink: 0;
}

html.is-macos-tauri .desktop-titlebar-drag-overlay {
  display: block;
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  height: var(--macos-titlebar-h);
  z-index: 25;
  user-select: none;
  -webkit-user-select: none;
  background: transparent;
}

html.is-macos-tauri .auth-gate {
  padding-top: calc(24px + var(--macos-titlebar-h));
}

html.is-macos-tauri [data-testid="app"] > main > :not(.main-area) {
  padding-top: var(--macos-titlebar-h);
}

@media (max-width: 920px) {
  html.is-macos-tauri .mobile-bar {
    padding-top: var(--macos-titlebar-h);
  }
  html.is-macos-tauri .sidebar.open {
    padding-top: 0;
  }
}
`;
