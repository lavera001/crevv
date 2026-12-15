/**
 * bits.tsx — dialog body 的最小视觉原语
 *
 * 负责：表单行、信息行、说明文字与 dialog 内部空态的统一结构和测试钩子。
 * 不负责：dialog 外壳与关闭路径（components/ui/Modal.tsx）；不负责业务数据
 * 与提交动作（各 dialog 组件）；不接 bridge、不发网络。
 * 存在理由：15 个 dialog 反复需要同样的 label/value 行与空态，集中一份可
 * 避免每个文件各写一套尺寸，也让通用空态文案只有一处来源。
 */

import type { ReactNode } from "react";
import { colors, radius, spacing, type as typeTokens } from "../../tokens";

export interface DialogProps {
  onClose: () => void;
  /// 账户 dialog 的退出回路；其他 dialog 可忽略。
  onSignOut?: () => void;
  /// dialog 内跳转（如 workspace → invite）。
  onOpenDialog?: (id: string) => void;
  /// 用于测试通用空态：picker 空素材 / cmdk 无匹配 / workspace 空项目。
  empty?: boolean;
}

export function DialogField({ label, value, id }: { label: string; value: string; id?: string }) {
  return (
    <div data-testid={id} style={{ display: "grid", gap: spacing.xs }}>
      <label style={{ color: colors.inkMuted, fontSize: typeTokens.label }}>{label}</label>
      <div
        style={{
          background: colors.fieldBg,
          border: `1px solid ${colors.ruleMid}`,
          borderRadius: radius.control,
          padding: spacing.md,
          color: colors.inkUi,
          fontSize: typeTokens.control,
        }}
      >
        {value}
      </div>
    </div>
  );
}

export function DialogRow({ label, value, id }: { label: string; value: string; id?: string }) {
  return (
    <div
      data-testid={id}
      style={{
        display: "flex",
        justifyContent: "space-between",
        borderBottom: `1px solid ${colors.ruleSoft}`,
        padding: spacing.sm,
        fontSize: typeTokens.label,
        color: colors.inkUi,
      }}
    >
      <span>{label}</span>
      <span style={{ color: colors.inkMuted }}>{value}</span>
    </div>
  );
}

export function DialogNote({ children, id }: { children: ReactNode; id?: string }) {
  return (
    <div data-testid={id} style={{ color: colors.inkMuted, fontSize: typeTokens.caption }}>
      {children}
    </div>
  );
}

export function DialogEmpty({ children, id }: { children: ReactNode; id?: string }) {
  return (
    <div
      data-testid={id}
      style={{
        background: colors.mediaEmpty,
        borderRadius: radius.inner,
        padding: spacing["4xl"],
        color: colors.inkMuted,
        fontSize: typeTokens.label,
        textAlign: "center",
      }}
    >
      {children}
    </div>
  );
}
