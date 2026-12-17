/**
 * workbenchSkin.tsx — 全局皮肤 class 同步（CV-48）
 *
 * 负责：把 store 里的 settings.general.density / fontScale 镜像到 document.body
 * 的 class（density-compact / font-large），与参考 renderSidebar L3373-3374 一致；
 * 账户浮层切 Layout Density 后全局立即生效（F05）。
 * 不负责：CSS 规则本身（shell.css.ts 的 body.density-compact 段）；store 状态。
 * 存在理由：density 是全局视觉态而非组件态；React 数据流里需要一个小挂载点
 * 把 store 变化落到 body class。
 */

import { useEffect } from "react";
import { useWorkbenchData } from "./state/WorkbenchProvider";

export function WorkbenchSkin() {
  const density = useWorkbenchData().settings.general.density;
  const fontScale = useWorkbenchData().settings.general.fontScale;

  useEffect(() => {
    document.body.classList.toggle("density-compact", density === "compact");
    document.body.classList.toggle("font-large", fontScale === "large");
  }, [density, fontScale]);

  return null;
}
