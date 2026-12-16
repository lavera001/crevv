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
import { colors, fonts, radius, shadow, spacing, type as typeTokens } from "../../tokens";
import { MOCK_WORKBENCH } from "../../bridge-contract.draft";
import { DialogTrigger } from "../dialogs/Trigger";
import { UiIcon } from "../icons";
import { navigateTo } from "../navigate";

export type ViewState = "populated" | "loading" | "empty" | "error";

/// 把测试用的状态枚举翻译成 PageStates 的 props；错误文案由各页按 §2 传入。
export function stateFlags(state: ViewState, errorText: string) {
  return {
    loading: state === "loading",
    empty: state === "empty",
    error: state === "error" ? errorText : undefined,
  };
}

/**
 * 原型 `#mainTopbar` + `#mainViewWrap` 的原样移植。App.tsx 冻结后 `<main>` 只是
 * 一个 flex 容器，所以顶栏由每页自己渲染（.main-area > .topbar + .view-wrap）。
 * `badge`：项目页 / Studio / Canvas 的项目名徽标（原型 nav ∈ project|studio|canvas 时
 * 在标题行渲染 `button.badge-pill.badge-sky`）；`canvasMode`：去掉 1380px 宽度约束。
 */
export function PageFrame({
  id,
  title,
  subtitle,
  badge,
  canvasMode = false,
  children,
}: {
  id: string;
  title: string;
  subtitle?: string;
  badge?: string;
  canvasMode?: boolean;
  children: ReactNode;
}) {
  const persona = MOCK_WORKBENCH.personas.find((p) => p.id === MOCK_WORKBENCH.activePersonaId) ?? MOCK_WORKBENCH.personas[0];
  return (
    <div className="main-area" data-testid={`page-${id}`}>
      <header className="topbar">
        <div>
          <div className="od-cluster topbar-title-row">
            <h1 className="page-title" data-testid="page-title">{title}</h1>
            {badge ? (
              <button type="button" className="badge-pill badge-sky topbar-project-badge" onClick={() => navigateTo("project")}>
                <UiIcon name="image" size={11} /> {badge}
              </button>
            ) : null}
          </div>
          {subtitle ? <p className="page-sub" data-testid="page-subtitle">{subtitle}</p> : null}
        </div>
        <div className="od-cluster">
          <DialogTrigger id="personaDialog" testid="topbarPersonaBtn" className="pill-btn pill-light pill-sm">
            <span className="persona-chip-dot">{persona.initial ?? persona.name.slice(0, 1)}</span>
            <span>{persona.name}</span>
          </DialogTrigger>
          <button type="button" className="pill-btn pill-dark pill-sm" data-testid="topbarQuickStudioBtn" onClick={() => navigateTo("studio")}>
            + Studio
          </button>
        </div>
      </header>
      <main className={`view-wrap${canvasMode ? " canvas-mode" : ""}`}>{children}</main>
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
