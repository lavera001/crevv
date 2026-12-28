/**
 * PageStates.tsx — 12 页共用的三态互斥容器（施工图 §0 / §2）
 *
 * 负责：按 error > loading/skeleton > empty > populated 的优先级只渲染一种
 * 状态；把骨架态延迟 150ms 显示，避免 bridge 快返回时闪屏；导出可单独复用
 * 的 EmptyState / Skeleton / ErrorState。
 *
 * 不负责：页面自己的内容与骨架结构（各页组件按 §2 提供 children 与骨架
 * 结构）；不负责数据获取与错误码翻译（bridge.ts::errorHint 的返回值由调用
 * 方作为 error 文案传入）；不负责路由（components/pageRegistry.ts）。
 *
 * 存在理由：12 页的三态优先级与骨架延迟必须逐页一致，写在共享基座里才不
 * 会出现某页漏掉错误优先、某页闪骨架；页面只声明状态与内容。
 */

import { useEffect, useState, type ReactNode } from "react";
import { colors, fonts, radius, spacing, type, shadow } from "../../tokens";

/// 骨架延迟：bridge 请求发出后 150ms 仍未返回才显示。
export const SKELETON_DELAY_MS = 150;

export interface PageStatesProps {
  /// 已翻译好的错误文案（通常来自 errorHint）；非空即最高优先级。
  error?: string | null;
  /// bridge 请求是否仍在飞行中。
  loading?: boolean;
  /// 已返回且确认无数据。
  empty?: boolean;
  /// 空态文案；由各页按施工图 §2 传入。
  emptyTitle?: string;
  emptyBody?: string;
  /// 错误态「重试」回调；不传则不渲染重试按钮。
  onRetry?: () => void;
  /// populated 态内容（页面真实结构）。
  children?: ReactNode;
  /// 各页 §2 的特化骨架结构；不传则用通用灰条 Skeleton。
  skeleton?: ReactNode;
  /// 空态按钮（开始创作 / 清除筛选等）。
  emptyActions?: ReactNode;
}

export function Skeleton({ count = 3 }: { count?: number }) {
  return (
    <div data-testid="state-skeleton" style={{ display: "grid", gap: spacing.sm }}>
      {Array.from({ length: count }, (_, index) => (
        <div
          key={index}
          data-testid={`skeleton-bar-${index}`}
          style={{
            height: index === 0 ? 28 : 14,
            width: index === 0 ? "60%" : "100%",
            background: colors.groundSubtle,
            borderRadius: radius.small,
          }}
        />
      ))}
    </div>
  );
}

export function EmptyState({
  title,
  body,
  actions,
}: {
  title: string;
  body?: string;
  actions?: ReactNode;
}) {
  return (
    <div data-testid="state-empty" style={{ display: "grid", gap: spacing.sm }}>
      <div style={{ color: colors.inkUi, fontSize: type.sectionTitle }}>{title}</div>
      {body ? <div style={{ color: colors.inkMuted, fontSize: type.caption }}>{body}</div> : null}
      {actions ? <div style={{ display: "flex", gap: spacing.sm }}>{actions}</div> : null}
    </div>
  );
}

export function ErrorState({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div data-testid="state-error" style={{ display: "grid", gap: spacing.sm }}>
      <div style={{ color: colors.redInk, fontSize: type.body }}>{message}</div>
      {onRetry ? (
        <button
          type="button"
          data-testid="state-retry"
          onClick={onRetry}
          style={{
            justifySelf: "start",
            padding: `${spacing.sm} ${spacing.xl}`,
            borderRadius: radius.chip,
            border: `1px solid ${colors.ruleMid}`,
            background: colors.btnLight,
            color: colors.inkUi,
            fontFamily: fonts.ui,
            cursor: "pointer",
            boxShadow: shadow.card,
          }}
        >
          Retry
        </button>
      ) : null}
    </div>
  );
}

/// 单页状态闸门：四个条件同时成立时只渲染优先级最高的一态。
export function PageStates({
  error,
  loading,
  empty,
  emptyTitle = "No data yet",
  emptyBody,
  onRetry,
  children,
  skeleton,
  emptyActions,
}: PageStatesProps) {
  const [showSkeleton, setShowSkeleton] = useState(false);

  useEffect(() => {
    if (!loading) {
      setShowSkeleton(false);
      return;
    }
    const timer = window.setTimeout(() => setShowSkeleton(true), SKELETON_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [loading]);

  if (error) {
    return <ErrorState message={error} onRetry={onRetry} />;
  }
  if (loading && showSkeleton) {
    return <>{skeleton ?? <Skeleton />}</>;
  }
  if (loading) {
    return null;
  }
  if (empty) {
    return <EmptyState title={emptyTitle} body={emptyBody} actions={emptyActions} />;
  }
  return <div data-testid="state-populated">{children}</div>;
}
