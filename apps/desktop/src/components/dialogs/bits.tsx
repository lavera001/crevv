/**
 * bits.tsx — dialog body 的最小视觉原语
 *
 * 负责：表单行、信息行、说明文字与 dialog 内部空态的统一结构和测试钩子。
 * 不负责：dialog 外壳与关闭路径（components/ui/Modal.tsx）；不负责业务数据
 * 与提交动作（各 dialog 组件）；不接 bridge、不发网络。
 * 存在理由：15 个 dialog 反复需要同样的 label/value 行与空态，集中一份可
 * 避免每个文件各写一套尺寸，也让通用空态文案只有一处来源。
 */

import { useState, type ReactNode } from "react";
import { colors, radius, spacing, type as typeTokens } from "../../tokens";

export interface DialogProps {
  onClose: () => void;
  /// 账户 dialog 的退出回路；其他 dialog 可忽略。
  onSignOut?: () => void;
  /// dialog 内跳转（如 workspace → invite）。
  onOpenDialog?: (id: string) => void;
  /// 用于测试通用空态：picker 空素材 / cmdk 无匹配 / workspace 空项目。
  empty?: boolean;
  /**
   * CV-49：调用方打开弹窗时携带的上下文（pickerTarget / editingId / pluginId /
   * communityId / platformId）。各 dialog 也可直接 useWorkbenchUi() 从 store 读，
   * 本字段给不经 store 打开的调用方一条透传路径。
   */
  payload?: Record<string, unknown>;
}

/** CV-49 受控输入原语：保留稳定 data-testid，样式沿用 fieldBg/ruleMid。 */
export function DialogInput({
  id,
  label,
  value,
  onChange,
  type = "text",
  placeholder,
  multiline,
  rows = 3,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: string;
  placeholder?: string;
  multiline?: boolean;
  rows?: number;
}) {
  const fieldStyle = {
    width: "100%",
    boxSizing: "border-box" as const,
    background: colors.fieldBg,
    border: `1px solid ${colors.ruleMid}`,
    borderRadius: radius.control,
    padding: spacing.md,
    color: colors.inkUi,
    fontFamily: "inherit",
    fontSize: typeTokens.control,
  };
  return (
    <div style={{ display: "grid", gap: spacing.xs }}>
      <label htmlFor={id} style={{ color: colors.inkMuted, fontSize: typeTokens.label }}>
        {label}
      </label>
      {multiline ? (
        <textarea
          id={id}
          data-testid={id}
          value={value}
          rows={rows}
          placeholder={placeholder}
          onChange={(event) => onChange(event.target.value)}
          style={fieldStyle}
        />
      ) : (
        <input
          id={id}
          data-testid={id}
          type={type}
          value={value}
          placeholder={placeholder}
          onChange={(event) => onChange(event.target.value)}
          style={fieldStyle}
        />
      )}
    </div>
  );
}

/** CV-49 受控下拉原语。 */
export function DialogSelect({
  id,
  label,
  value,
  options,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  options: ReadonlyArray<{ value: string; label: string }>;
  onChange: (value: string) => void;
}) {
  return (
    <div style={{ display: "grid", gap: spacing.xs }}>
      <label htmlFor={id} style={{ color: colors.inkMuted, fontSize: typeTokens.label }}>
        {label}
      </label>
      <select
        id={id}
        data-testid={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        style={{
          width: "100%",
          boxSizing: "border-box",
          background: colors.fieldBg,
          border: `1px solid ${colors.ruleMid}`,
          borderRadius: radius.control,
          padding: spacing.md,
          color: colors.inkUi,
          fontFamily: "inherit",
          fontSize: typeTokens.control,
        }}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  );
}

/** CV-49 按钮原语：确认闸门按钮第一次点击改文案、第二次才执行。 */
export function ArmedButton({
  testId,
  label,
  armedLabel = "Confirm?",
  className,
  onArmed,
}: {
  testId: string;
  label: string;
  armedLabel?: string;
  className?: string;
  onArmed: () => void;
}) {
  const [armed, setArmed] = useState(false);
  return (
    <button
      type="button"
      className={className}
      data-testid={testId}
      data-armed={armed ? "true" : "false"}
      onClick={() => {
        if (!armed) {
          setArmed(true);
          return;
        }
        onArmed();
      }}
      style={
        className
          ? armed
            ? { background: colors.danger, color: "#0a0a0a" }
            : undefined
          : {
              border: `1px solid ${armed ? colors.danger : colors.ruleMid}`,
              borderRadius: radius.control,
              padding: `${spacing.sm} ${spacing.lg}`,
              background: armed ? colors.danger : "transparent",
              color: armed ? "#0a0a0a" : colors.inkUi,
              cursor: "pointer",
              fontSize: typeTokens.control,
            }
      }
    >
      {armed ? armedLabel : label}
    </button>
  );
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
