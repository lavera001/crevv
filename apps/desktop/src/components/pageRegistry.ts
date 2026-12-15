/**
 * pageRegistry.ts — 页渲染注册表（T0 开洞补全）
 *
 * 负责：把 12 个 PageId 映射到各自的渲染函数；承载尚未视觉移植的页的
 * 空占位组件（含 page-<id> 容器与 page-placeholder 测试钩子）。
 *
 * 不负责：应用外壳、Sidebar、路由状态（App.tsx，永久冻结）；不负责导航
 * 定义（nav.ts，永久冻结）；不负责各页的视觉内容与数据获取（由 components/
 * 下的页组件自行负责）。
 *
 * 凭什么存在：App.tsx 冻结后，分区移植只需在本文件把占位项换成真实页组件、
 * 并在 components/ 下新增文件，不必改 App.tsx 或 nav.ts —— 这正是「洞口
 * 永久、后续只加文件」的规格本意。`Record<PageId, ...>` 让编译期强制 12 项
 * 一个不少。T0 后本文件与各页组件是唯一的前端移植热点。
 *
 * 写法约束：本文件按约定保持 .ts 后缀，而 JSX 只能出现在 .tsx 中，所以这里
 * 用 createElement 而非 JSX 字面量。后续移植请把页面组件写在 .tsx 文件里，
 * 在本表只登记 `() => XxxPage` 引用，不要把 JSX 搬进本文件。
 */

import { createElement, type ReactElement } from "react";
import type { PageId } from "../nav";
import { colors, fonts } from "../tokens";
import { HomeView } from "./views/home";
import { ProjectView } from "./views/project";
import { CanvasView } from "./views/canvas";
import { StudioView } from "./views/studio";
import { LibraryView } from "./views/library";
import { CalendarView } from "./views/calendar";
import { CampaignsView } from "./views/campaigns";
import { PersonaView } from "./views/persona";
import { WorkflowsView } from "./views/workflows";
import { CommunityView } from "./views/community";
import { PluginsView } from "./views/plugins";
import { SettingsView } from "./views/settings";

/// Port-pending page body. Every view is `implemented: true` after T0, so
/// this is an intentionally empty container — not a "Coming soon" gate.
/// The `page-placeholder` node gives UI tests a stable hook to assert that a
/// route was reached without asserting on any visual content.
export function EmptyPage({ page }: { page: PageId }): ReactElement {
  return createElement(
    "div",
    {
      "data-testid": `page-${page}`,
      style: {
        flex: 1,
        padding: "28px 32px",
        fontFamily: fonts.ui,
        color: colors.textPrimary,
      },
    },
    createElement("div", {
      "data-testid": "page-placeholder",
      "data-pageid": page,
    }),
  );
}

export const PAGE_RENDERERS: Record<PageId, () => ReactElement> = {
  home: () => createElement(HomeView),
  project: () => createElement(ProjectView),
  canvas: () => createElement(CanvasView),
  studio: () => createElement(StudioView),
  library: () => createElement(LibraryView),
  calendar: () => createElement(CalendarView),
  campaigns: () => createElement(CampaignsView),
  persona: () => createElement(PersonaView),
  workflows: () => createElement(WorkflowsView),
  community: () => createElement(CommunityView),
  plugins: () => createElement(PluginsView),
  settings: () => createElement(SettingsView),
};
