/**
 * shared.tsx — 12 页共用的页面外壳与小构件
 *
 * 负责：`page-<id>` 容器、原型 `#mainTopbar` 语义的标题/副标题条、`.view-wrap`
 * 宽度约束区、`.card` / `.pill-btn` 的最小视觉原语，以及三态开关的辅助函数。
 *
 * 不负责：页面业务内容与数据结构（各 views/<page>.tsx 自行实现）；不负责
 * 状态互斥与骨架延迟（components/ui/PageStates.tsx）；不负责路由
 * （components/pageRegistry.ts）；不接 bridge，只用草案 mock。
 *
 * 存在理由：施工图 §2 每页都套同一外壳与卡片语义，集中一份可避免 12 页各写
 * 一份不同的宽度/间距，也让 `data-testid="page-<id>"` 永远只有一个来源。
 */

import type { ReactNode } from "react";
import { colors, fonts, layout, radius, shadow, spacing, type as typeTokens } from "../../tokens";
import { DialogTrigger } from "../dialogs/Trigger";

export type ViewState = "populated" | "loading" | "empty" | "error";

/// 把测试用的状态枚举翻译成 PageStates 的 props；错误文案由各页按 §2 传入。
export function stateFlags(state: ViewState, errorText: string) {
  return {
    loading: state === "loading",
    empty: state === "empty",
    error: state === "error" ? errorText : undefined,
  };
}

export function PageFrame({
  id,
  title,
  subtitle,
  children,
}: {
  id: string;
  title: string;
  subtitle?: string;
  children: ReactNode;
}) {
  return (
    <div
      data-testid={`page-${id}`}
      style={{
        flex: 1,
        minWidth: 0,
        background: colors.bg,
        color: colors.textPrimary,
        fontFamily: fonts.ui,
      }}
    >
      <div
        className="view-wrap"
        style={{
          maxWidth: layout.viewMaxWidth,
          width: "100%",
          margin: "0 auto",
          padding: `${spacing.xl} ${spacing["5xl"]}`,
          boxSizing: "border-box",
        }}
      >
        <div
          className="page-header"
          style={{
            background: colors.pageHeaderBg,
            borderBottom: `1px solid ${colors.ruleSoft}`,
            paddingBottom: spacing.md,
            marginBottom: spacing.xl,
          }}
        >
          <h1 className="page-title" data-testid="page-title" style={{ fontSize: typeTokens.pageTitle, margin: 0 }}>
            {title}
          </h1>
          {subtitle ? (
            <p className="page-sub" data-testid="page-subtitle" style={{ color: colors.inkMuted, fontSize: typeTokens.caption, margin: `${spacing.xs} 0 0` }}>
              {subtitle}
            </p>
          ) : null}
        </div>
        <div style={{ display: "grid", gap: spacing.xl }}>{children}</div>
      </div>
    </div>
  );
}

export function Panel({
  id,
  children,
  cols,
}: {
  id?: string;
  children: ReactNode;
  cols?: string;
}) {
  return (
    <section
      className="card"
      data-testid={id}
      style={{
        background: colors.surfaceCard,
        border: `1px solid ${colors.hair}`,
        borderRadius: radius.card,
        padding: spacing["4xl"],
        boxShadow: shadow.card,
        display: "grid",
        gap: spacing.md,
        gridTemplateColumns: cols,
      }}
    >
      {children}
    </section>
  );
}

export function Chip({ children, id }: { children: ReactNode; id?: string }) {
  return (
    <span
      data-testid={id}
      style={{
        background: colors.accentTint06,
        color: colors.inkUi,
        border: `1px solid ${colors.ruleLight}`,
        borderRadius: radius.pill,
        padding: `${spacing.xs} ${spacing.md}`,
        fontSize: typeTokens.micro,
      }}
    >
      {children}
    </span>
  );
}

export function ActionButton({
  children,
  onClick,
  id,
}: {
  children: ReactNode;
  onClick?: () => void;
  id?: string;
}) {
  return (
    <button
      type="button"
      data-testid={id}
      onClick={onClick}
      style={{
        justifySelf: "start",
        background: colors.accent,
        color: colors.onAccent,
        border: "none",
        borderRadius: radius.pill,
        padding: `${spacing.sm} ${spacing.xl}`,
        fontFamily: fonts.ui,
        fontSize: typeTokens.label,
        cursor: "pointer",
      }}
    >
      {children}
    </button>
  );
}

/// 页面级 dialog 触发条：每项为 [dialogId, 原型入口 testid, 文案]。
export function TriggerBar({ items }: { items: Array<[string, string, string]> }) {
  return (
    <div data-testid="dialog-triggers" style={{ display: "flex", flexWrap: "wrap", gap: spacing.sm }}>
      {items.map(([dialogId, testid, label]) => (
        <DialogTrigger key={testid} id={dialogId} testid={testid}>
          {label}
        </DialogTrigger>
      ))}
    </div>
  );
}

export function Block({ w, h, id }: { w: number | string; h: number; id?: string }) {
  return (
    <div
      data-testid={id}
      style={{
        width: w,
        height: h,
        background: colors.groundSubtle,
        borderRadius: radius.small,
      }}
    />
  );
}
