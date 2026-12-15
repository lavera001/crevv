/**
 * icons.tsx — 原型同款 inline SVG 图标（uiIcon / 侧栏导航 / 品牌标记的原样移植）
 *
 * 负责：把原型 `uiIcon(name, size)` 的路径表、侧栏 nav-item 内联 SVG 与
 * `renderPlatformIcon` 用到的品牌字形，解析成真实的 React SVG 元素；尺寸通过
 * `.ic-<px>` / `.pm-<px>` 类设置，TSX 内不出现尺寸字面量，也不用 innerHTML。
 * 不负责：颜色（继承 currentColor）；品牌 lockup（BrandLockup.tsx）。
 * 存在理由：图标是原型 DOM 的一部分，"原样移植"要求同一份 path 数据；集中一处
 * 避免 12 页各抄一份逐渐漂移。
 */

import { createElement, type ReactNode } from "react";

// Verbatim path data from the prototype's uiIcon() table.
const UI_ICON_PATHS: Record<string, string> = {
  plus: '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/>',
  image: '<rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/>',
  film: '<rect x="2" y="4" width="20" height="16" rx="2.5"/><path d="M7 4v16"/><path d="M17 4v16"/><path d="M2 12h20"/>',
  mic: '<rect x="9" y="2" width="6" height="11" rx="3"/><path d="M5 10a7 7 0 0 0 14 0"/><line x1="12" y1="17" x2="12" y2="22"/>',
  music: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
  lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  unlock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.6-1.5"/>',
  sparkles: '<path d="m12 3 1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9Z"/>',
  play: '<polygon points="6 4 20 12 6 20 6 4"/>',
  pause: '<rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/>',
  trash: '<polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/>',
  upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>',
  folder: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>',
  calendar: '<rect x="3" y="4" width="18" height="18" rx="3"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/>',
  plug: '<path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8H6v4a6 6 0 0 0 12 0V8Z"/>',
  bolt: '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>',
  workflow: '<circle cx="6" cy="6" r="3"/><circle cx="18" cy="6" r="3"/><circle cx="18" cy="18" r="3"/><path d="M8.6 7.5L15.4 16.5"/><path d="M9 6h6"/>',
  at: '<circle cx="12" cy="12" r="4"/><path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 1 0 0-4 8"/>',
  fork: '<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="18" r="3"/><path d="M6 9v6"/><path d="M9 6h6a3 3 0 0 1 3 3v6"/>',
  cursor: '<path d="M4 4l7 16 2.5-6.5L20 11Z"/>',
  hand: '<path d="M18 11V6a2 2 0 0 0-4 0v4"/><path d="M14 10V4a2 2 0 0 0-4 0v6"/><path d="M10 10.5V6a2 2 0 0 0-4 0v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2a8 8 0 0 1-6.5-3.4L3.2 15a2 2 0 0 1 2.8-2.8L8 14"/>',
  frame: '<line x1="6" y1="3" x2="6" y2="21"/><line x1="18" y1="3" x2="18" y2="21"/><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="18" x2="21" y2="18"/>',
  canvas: '<rect x="3" y="3" width="7" height="6" rx="1.5"/><rect x="14" y="15" width="7" height="6" rx="1.5"/><path d="M10 6h4a2 2 0 0 1 2 2v5"/>',
  // m1-ui-visual-b2 只增：Studio / Library 工具条 glyph（原型 uiIcon() 表逐字）。
  refresh: '<polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>',
  pin: '<path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>',
  grid: '<rect x="3" y="3" width="7.5" height="7.5" rx="1.5"/><rect x="13.5" y="3" width="7.5" height="7.5" rx="1.5"/><rect x="3" y="13.5" width="7.5" height="7.5" rx="1.5"/><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.5"/>',
  rows: '<line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/>',
  filter: '<path d="M3 5h18l-7 8.2V20l-4 1.5v-8.3Z"/>',
  // Sidebar / topbar chrome glyphs written inline in the prototype markup.
  search: '<circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>',
  chevronDown: '<polyline points="6 9 12 15 18 9"/>',
  chevronUp: '<polyline points="18 15 12 9 6 15"/>',
  sidebarCollapse: '<rect x="3" y="3" width="18" height="18" rx="3"/><line x1="9" y1="3" x2="9" y2="21"/>',
  bell: '<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>',
  userPlus: '<path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="8.5" cy="7" r="4"/><line x1="20" y1="8" x2="20" y2="14"/><line x1="23" y1="11" x2="17" y2="11"/>',
  person: '<circle cx="12" cy="8" r="4"/><path d="M20 21a8 8 0 0 0-16 0"/>',
  campaigns: '<rect x="3" y="4" width="18" height="17" rx="3"/><line x1="8" y1="2" x2="8" y2="7"/><line x1="16" y1="2" x2="16" y2="7"/><line x1="3" y1="10" x2="21" y2="10"/><line x1="8" y1="14" x2="10" y2="14"/><line x1="13" y1="14" x2="16" y2="14"/><line x1="8" y1="18" x2="10" y2="18"/>',
  globe: '<circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>',
  puzzle: '<path d="M4 7h3a1 1 0 0 0 1-1V5a2 2 0 0 1 4 0v1a1 1 0 0 0 1 1h3a1 1 0 0 1 1 1v3a1 1 0 0 0 1 1h1a2 2 0 0 1 0 4h-1a1 1 0 0 0-1 1v3a1 1 0 0 1-1 1h-3a1 1 0 0 1-1-1v-1a2 2 0 0 0-4 0v1a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1h1a2 2 0 0 0 0-4H4a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1Z"/>',
};

export type UiIconName = keyof typeof UI_ICON_PATHS;

export type IconSize = 10 | 11 | 12 | 13 | 14 | 15 | 16 | 17;

/// Turn a prototype markup string of self-closing SVG tags into React elements.
function svgChildren(markup: string): ReactNode[] {
  const out: ReactNode[] = [];
  const tag = /<(\w+)\s([^>]*)\/>/g;
  let match: RegExpExecArray | null;
  let index = 0;
  while ((match = tag.exec(markup)) !== null) {
    const props: Record<string, string | number> = { key: index };
    index += 1;
    for (const attr of match[2].matchAll(/([\w-]+)="([^"]*)"/g)) {
      props[attr[1]] = attr[2];
    }
    out.push(createElement(match[1], props));
  }
  return out;
}

/// Prototype uiIcon(name, size): stroke icon, currentColor, size via .ic-<px> class.
export function UiIcon({ name, size = 15 }: { name: UiIconName; size?: IconSize }) {
  return (
    <svg
      className={`od-icon ic-${size}`}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {svgChildren(UI_ICON_PATHS[name] ?? UI_ICON_PATHS.sparkles)}
    </svg>
  );
}

/// Sidebar nav glyphs: the prototype writes these inline per nav-item (stroke-width 1.85).
export const NAV_ICON_PATHS: Record<string, string> = {
  home: '<path d="M3 10.5L12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z"/>',
  canvas: '<rect x="3" y="3" width="7" height="6" rx="1.5"/><rect x="14" y="15" width="7" height="6" rx="1.5"/><path d="M10 6h4a2 2 0 0 1 2 2v5"/><polyline points="13 11 16 14 19 11"/>',
  studio: '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/>',
  library: UI_ICON_PATHS.folder,
  calendar: UI_ICON_PATHS.calendar,
  campaigns: UI_ICON_PATHS.campaigns,
  persona: UI_ICON_PATHS.person,
  workflows: UI_ICON_PATHS.workflow,
  community: UI_ICON_PATHS.globe,
  plugins: UI_ICON_PATHS.puzzle,
  project: UI_ICON_PATHS.image,
};

export function NavIcon({ id }: { id: string }) {
  return (
    <svg
      className="od-icon ic-17"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.85}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {svgChildren(NAV_ICON_PATHS[id] ?? UI_ICON_PATHS.sparkles)}
    </svg>
  );
}

// Brand glyphs for destination marks (renderPlatformIcon). Only the marks the
// mock data actually renders are carried; unknown ids fall back to a monogram.
const BRAND_ICONS: Record<string, string> = {
  instagram: "M7.0301.084c-1.2768.0602-2.1487.264-2.911.5634-.7888.3075-1.4575.72-2.1228 1.3877-.6652.6677-1.075 1.3368-1.3802 2.127-.2954.7638-.4956 1.6365-.552 2.914-.0564 1.2775-.0689 1.6882-.0626 4.947.0062 3.2586.0206 3.6671.0825 4.9473.061 1.2765.264 2.1482.5635 2.9107.308.7889.72 1.4573 1.388 2.1228.6679.6655 1.3365 1.0743 2.1285 1.38.7632.295 1.6361.4961 2.9134.552 1.2773.056 1.6884.069 4.9462.0627 3.2578-.0062 3.668-.0207 4.9478-.0814 1.28-.0607 2.147-.2652 2.9098-.5633.7889-.3086 1.4578-.72 2.1228-1.3881.665-.6682 1.0745-1.3378 1.3795-2.1284.2957-.7632.4966-1.636.552-2.9124.056-1.2809.0692-1.6898.063-4.948-.0063-3.2583-.021-3.6668-.0817-4.9465-.0607-1.2797-.264-2.1487-.5633-2.9117-.3084-.7889-.72-1.4568-1.3876-2.1228C21.2982 1.33 20.628.9208 19.8378.6165 19.074.321 18.2017.1197 16.9244.0645 15.6471.0093 15.236-.005 11.977.0014 8.718.0076 8.31.0215 7.0301.0839m.1402 21.6932c-1.17-.0509-1.8053-.2453-2.2287-.408-.5606-.216-.96-.4771-1.3819-.895-.422-.4178-.6811-.8186-.9-1.378-.1644-.4234-.3624-1.058-.4171-2.228-.0595-1.2645-.072-1.6442-.079-4.848-.007-3.2037.0053-3.583.0607-4.848.05-1.169.2456-1.805.408-2.2282.216-.5613.4762-.96.895-1.3816.4188-.4217.8184-.6814 1.3783-.9003.423-.1651 1.0575-.3614 2.227-.4171 1.2655-.06 1.6447-.072 4.848-.079 3.2033-.007 3.5835.005 4.8495.0608 1.169.0508 1.8053.2445 2.228.408.5608.216.96.4754 1.3816.895.4217.4194.6816.8176.9005 1.3787.1653.4217.3617 1.056.4169 2.2263.0602 1.2655.0739 1.645.0796 4.848.0058 3.203-.0055 3.5834-.061 4.848-.051 1.17-.245 1.8055-.408 2.2294-.216.5604-.4763.96-.8954 1.3814-.419.4215-.8181.6811-1.3783.9-.4224.1649-1.0577.3617-2.2262.4174-1.2656.0595-1.6448.072-4.8493.079-3.2045.007-3.5825-.006-4.848-.0608M16.953 5.5864A1.44 1.44 0 1 0 18.39 4.144a1.44 1.44 0 0 0-1.437 1.4424M5.8385 12.012c.0067 3.4032 2.7706 6.1557 6.173 6.1493 3.4026-.0065 6.157-2.7701 6.1506-6.1733-.0065-3.4032-2.771-6.1565-6.174-6.1498-3.403.0067-6.156 2.771-6.1496 6.1738M8 12.0077a4 4 0 1 1 4.008 3.9921A3.9996 3.9996 0 0 1 8 12.0077",
  x: "M18.901 1.153h3.68l-8.04 9.19L24 22.846h-7.406l-5.8-7.584-6.638 7.584H.474l8.6-9.83L0 1.154h7.594l5.243 6.932ZM17.61 20.644h2.039L6.486 3.24H4.298Z",
  youtube: "M23.498 6.186a3.016 3.016 0 0 0-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 0 0 .502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 0 0 2.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 0 0 2.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z",
};

/// m1-ui-visual-b2：导出给 Studio/Library 页用（原型 PLATFORMS[].short 逐字），
/// 并对齐 mastodon/pinterest/medium 三个值 + 补 facebook/ghost/wordpress/nostr/
/// soundcloud/wechatmp/toutiao/ximalaya 八项（Studio distribute 面板 Coming soon 行）。
export const PLATFORM_SHORT: Record<string, string> = {
  instagram: "IG",
  rednote: "XHS",
  x: "X",
  youtube: "YT",
  tiktok: "TT",
  douyin: "DY",
  wechat: "WX",
  linkedin: "IN",
  threads: "TH",
  spotify: "SP",
  podcast: "PC",
  bluesky: "BS",
  mastodon: "MA",
  medium: "ME",
  substack: "SS",
  bilibili: "BILI",
  zhihu: "ZH",
  kuaishou: "KS",
  weibo: "WB",
  vk: "VK",
  telegram: "TG",
  discord: "DC",
  slack: "SL",
  whatsapp: "WA",
  twitch: "TW",
  reddit: "RD",
  pinterest: "PI",
  tumblr: "TU",
  lemmy: "LE",
  dribbble: "DR",
  hashnode: "HN",
  devto: "DV",
  farcaster: "FC",
  facebook: "FB",
  ghost: "GH",
  wordpress: "WP",
  nostr: "NS",
  soundcloud: "SC",
  wechatmp: "MP",
  toutiao: "TTO",
  ximalaya: "XY",
};

/// Prototype PLATFORMS[].name for the ids the mock personas carry accounts for.
/// m1-ui-visual-b2：对齐原型 PLATFORMS[].name 全表（41 项，Calendar 筛选下拉与
/// Studio 分发行用；home 弹层随之更贴近原型文案 "RedNote (XHS)"）。
export const PLATFORM_NAME: Record<string, string> = {
  instagram: "Instagram",
  x: "X (Twitter)",
  youtube: "YouTube",
  tiktok: "TikTok",
  facebook: "Facebook",
  linkedin: "LinkedIn",
  threads: "Threads",
  bluesky: "Bluesky",
  mastodon: "Mastodon",
  reddit: "Reddit",
  pinterest: "Pinterest",
  tumblr: "Tumblr",
  medium: "Medium",
  substack: "Substack",
  ghost: "Ghost",
  wordpress: "WordPress",
  hashnode: "Hashnode",
  devto: "Dev.to",
  telegram: "Telegram Channel",
  discord: "Discord Channel",
  slack: "Slack Channel",
  whatsapp: "WhatsApp Business",
  twitch: "Twitch",
  nostr: "Nostr",
  farcaster: "Farcaster / Warpcast",
  vk: "VK",
  spotify: "Spotify",
  podcast: "Apple Podcasts",
  soundcloud: "SoundCloud",
  dribbble: "Dribbble",
  lemmy: "Lemmy",
  rednote: "RedNote (XHS)",
  douyin: "Douyin",
  wechat: "WeChat Channels (视频号)",
  wechatmp: "WeChat Official Account (公众号)",
  weibo: "Weibo",
  bilibili: "Bilibili",
  zhihu: "Zhihu",
  toutiao: "Toutiao",
  kuaishou: "Kuaishou",
  ximalaya: "Ximalaya",
};

/// m1-ui-visual-b2 只增：8/9 供日历事件 chip 的 0.8x/0.9x 平台图标（原型 size 参数）。
export type MarkSize = 8 | 9 | 10 | 11 | 12 | 14;

/// Prototype renderPlatformIcon: a neutral square tile with the brand glyph, or a
/// quiet monogram when no glyph is carried. Tile/glyph sizes live in `.pm-<size>`.
export function PlatformMark({ id, size = 12 }: { id: string; size?: MarkSize }) {
  const mark = BRAND_ICONS[id];
  const short = (PLATFORM_SHORT[id] ?? "?").slice(0, 3);
  if (mark) {
    return (
      <span className={`plat-mark pm-${size}`} title={id}>
        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">
          <path d={mark} />
        </svg>
      </span>
    );
  }
  return (
    <span className={`plat-mark plat-mark-fallback pm-${size}`} title={id}>
      {short}
    </span>
  );
}

/// Six-dot grip used by the canvas tool rail (prototype .canvas-rail-grip).
export function RailGrip(): ReactNode {
  return (
    <svg className="rail-grip-svg" viewBox="0 0 14 6" fill="currentColor" aria-hidden="true">
      <circle cx="2" cy="1.5" r="1" /><circle cx="7" cy="1.5" r="1" /><circle cx="12" cy="1.5" r="1" />
      <circle cx="2" cy="4.5" r="1" /><circle cx="7" cy="4.5" r="1" /><circle cx="12" cy="4.5" r="1" />
    </svg>
  );
}
