/**
 * AppWithAuth.tsx — 登录态闸门（施工图 §4.2 的 shell/gate 切换）
 *
 * 负责：启动时读 localStorage 判 signedIn；未登录挂载 AuthGate、已登录挂载
 * <App/>；接住 AuthGate 的写入结果，存储失败时给 toast 而不卡在 gate；提供
 * 退出按钮回到 gate；登录后把焦点交给外壳容器。
 *
 * 不负责：gate 的视觉与字段（AuthGate.tsx）；应用外壳/路由（App.tsx 永久
 * 冻结）；存储格式本身（AuthGate 的 readAuthState / persistAuth / signOut）。
 *
 * 存在理由：App.tsx 永久冻结，登录判定必须在它之外完成；把判定放在 components/
 * 下使 main.tsx 只改挂载点，且后续 dialog 的退出回路可复用 signOut。
 */

import { useEffect, useRef, useState } from "react";
import { App } from "../App";
import {
  AuthGate,
  STORAGE_TOAST,
  readAuthState,
  signOut,
  type AuthSnapshot,
} from "./AuthGate";
import { colors, fonts, radius, shadow, spacing, type as typeTokens } from "../tokens";

export function AppWithAuth() {
  const [auth, setAuth] = useState<AuthSnapshot>(() => readAuthState());
  const [toast, setToast] = useState<string | null>(null);
  const shellRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (auth.signedIn) shellRef.current?.focus();
  }, [auth.signedIn]);

  const handleSignIn = (next: AuthSnapshot, storageOk: boolean) => {
    setAuth(next);
    setToast(storageOk ? null : STORAGE_TOAST);
  };

  const handleSignOut = () => {
    setAuth(signOut());
    setToast(null);
  };

  if (!auth.signedIn) {
    return <AuthGate initial={auth} onSignIn={handleSignIn} />;
  }

  return (
    <div ref={shellRef} tabIndex={-1} data-testid="auth-shell" style={{ outline: "none" }}>
      <button
        type="button"
        data-testid="auth-sign-out"
        onClick={handleSignOut}
        style={{
          position: "fixed",
          right: spacing.md,
          top: spacing.md,
          zIndex: 10,
          border: `1px solid ${colors.ruleLight}`,
          borderRadius: radius.chip,
          background: colors.surfaceChrome,
          color: colors.inkMuted,
          fontFamily: fonts.ui,
          fontSize: typeTokens.label,
          padding: `${spacing.xs} ${spacing.md}`,
          cursor: "pointer",
        }}
      >
        退出
      </button>
      {toast ? (
        <div
          role="status"
          data-testid="auth-storage-toast"
          style={{
            position: "fixed",
            left: "50%",
            top: spacing.md,
            transform: "translateX(-50%)",
            zIndex: 11,
            background: colors.toastBg,
            color: colors.inkUi,
            borderRadius: radius.chip,
            padding: `${spacing.sm} ${spacing.xl}`,
            fontFamily: fonts.ui,
            fontSize: typeTokens.caption,
            boxShadow: shadow.hud,
          }}
        >
          {toast}
        </div>
      ) : null}
      <App />
    </div>
  );
}
