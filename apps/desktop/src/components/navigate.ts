/**
 * navigate.ts — 页面内部的导航出口
 *
 * 负责：让页面组件（Project 卡片的 "Open Canvas"、里程碑 pill、顶栏 "+ Studio"）
 * 能切换到其它页。
 * 不负责：路由状态本身（仍在冻结的 App.tsx 里）；侧栏导航（Sidebar 直接用 props）。
 * 存在理由：App.tsx 冻结，PAGE_RENDERERS[active]() 不给页面传 props；而原型这些
 * 按钮都是 data-nav 跳转。Sidebar 永远挂载且拿到 onNavigate，由它把导航函数登记
 * 到这里，页面通过 navigateTo() 使用，不需要改任何冻结文件。
 */

import type { PageId } from "../nav";

let navigator: ((id: PageId) => void) | null = null;

export function registerNavigator(fn: (id: PageId) => void): void {
  navigator = fn;
}

/// 未登记（页面脱离外壳单独渲染时）静默忽略，和 DialogTrigger 的 no-op 一致。
export function navigateTo(id: PageId): void {
  if (navigator) navigator(id);
}

/// Dispatch nav/set first, then flip App.tsx's visible page so store and view stay aligned.
export function navigateWithStore(
  dispatch: ((action: { type: "nav/set"; nav: PageId }) => void) | null | undefined,
  id: PageId,
): void {
  dispatch?.({ type: "nav/set", nav: id });
  navigateTo(id);
}
