/**
 * Trigger.tsx — dialog 触发按钮的最小封装
 *
 * 负责：把原型里的入口 testid 与 dialog id 绑定，点击时通过 DialogHost 的
 * context 打开对应 dialog。
 * 不负责：dialog 内容与关闭（DialogHost + 各 dialog）；不负责页面业务状态。
 * 存在理由：App.tsx 冻结，触发入口只能写在 components/；统一封装可保证每个
 * 入口只写一行，且脱离 DialogHost 渲染时仍安全（context 默认 no-op）。
 */

import type { CSSProperties, ReactNode } from "react";
import { useOpenDialog } from "./DialogHost";

export function DialogTrigger({
  id,
  testid,
  children,
  style,
  htmlId,
  className,
}: {
  id: string;
  testid: string;
  children: ReactNode;
  style?: CSSProperties;
  htmlId?: string;
  className?: string;
}) {
  const open = useOpenDialog();
  return (
    <button
      type="button"
      id={htmlId}
      data-testid={testid}
      className={className}
      style={style}
      onClick={() => open(id)}
    >
      {children}
    </button>
  );
}
