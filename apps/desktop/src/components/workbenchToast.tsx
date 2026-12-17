/**
 * workbenchToast.tsx — WorkbenchUi.toast 的渲染组件（CV-48）
 *
 * 负责：store 里 ui.toast（{id, text}）出现时按原型 .toast 样式（fixed 右下、
 * z-index 90）展示 2.9s 后自动清除（参考 showToast 的 2900ms 定时）。
 * 不负责：产生 toast（各交互 dispatch ui/toast）；auth 存储失败的
 * auth-storage-toast（AppWithAuth 自己的通道，不共用本组件）。
 * 存在理由：CV-48 交互（Copy invite link / Switch account / Created space /
 * Created project）都依赖 toast 反馈；toast 在 store 里但此前无渲染点。
 */

import { useEffect } from "react";
import { useWorkbenchDispatch, useWorkbenchUi } from "./state/WorkbenchProvider";

export const TOAST_DURATION_MS = 2900;

export function WorkbenchToast() {
  const ui = useWorkbenchUi();
  const dispatch = useWorkbenchDispatch();

  useEffect(() => {
    if (!ui.toast) return;
    const timer = window.setTimeout(() => dispatch({ type: "ui/toast", text: null }), TOAST_DURATION_MS);
    return () => window.clearTimeout(timer);
  }, [ui.toast, dispatch]);

  if (!ui.toast) return null;
  return (
    <div className="toast" role="status" aria-live="polite" data-testid="workbench-toast">
      {ui.toast.text}
    </div>
  );
}
