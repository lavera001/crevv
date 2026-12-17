/**
 * authBus.ts — 登录态变更的窗口级事件总线（CV-48）
 *
 * 负责：AuthGate localStorage 里的用户（名字 / 邮箱 / 头像字母 / plan）被
 * 账户浮层改写后（Switch account、Save Profile、Sign Out），通知持有登录态
 * 的组件重读：AppWithAuth 重读 auth snapshot，Sidebar 重读用户显示。
 * 不负责：localStorage 读写本身（AuthGate.tsx）；workbench store（改的是
 * auth 域，不进 WorkbenchData——与 CV-47 的边界一致）。
 * 存在理由：App.tsx 冻结、Sidebar 拿不到 AppWithAuth 的 setState；参考原型
 * 是全局 renderAll，React 里等价物是一条 window 事件 + 两处监听。
 */

export const AUTH_CHANGED_EVENT = "crevv:auth-changed";

/** 登录态被改写后调用（同一 tick 内多个监听器都会收到）。 */
export function notifyAuthChanged(): void {
  window.dispatchEvent(new Event(AUTH_CHANGED_EVENT));
}

/** 订阅登录态变更，返回退订函数。 */
export function onAuthChanged(handler: () => void): () => void {
  window.addEventListener(AUTH_CHANGED_EVENT, handler);
  return () => window.removeEventListener(AUTH_CHANGED_EVENT, handler);
}
