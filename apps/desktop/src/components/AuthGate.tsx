/**
 * AuthGate.tsx — 施工图 §4 的本地假登录门 + 登录态存储助手
 *
 * 负责：未登录时的 gate 视觉（容器/卡片/品牌行/两字段/两入口）与两条假登录
 * 路径；读写 localStorage 键 crevv_v3_workbench 的 auth 片段；存储不可用时
 * 返回失败标记供上层 toast；导出 signOut 供后续飞出层/账户弹窗复用。
 *
 * 不负责：真实鉴权、密码校验、网络请求、URL 跳转（本卡明令禁止）；不负责
 * 应用外壳与页面内容（App.tsx / pageRegistry.ts）；不负责决定登录后显示什么
 * （AppWithAuth.tsx 负责）。
 *
 * 存在理由：原型以 localStorage 假登录态驱动 shell/gate 切换，React 端需要
 * 一个可测、离线、无依赖的等价实现；存储助手集中在此，后续 dialog 的退出
 * 回路调 signOut 即可，不必各自拼 JSON。
 */

import { useState, type FormEvent } from "react";
import { colors, fonts, layout, radius, shadow, spacing, type } from "../tokens";
import { Logo } from "./Logo";

export const STORAGE_KEY = "crevv_v3_workbench";

export interface AuthUser {
  name: string;
  email: string;
  plan: string;
  initial: string;
  quotaUsed: number;
  quotaLimit: number;
}

export interface AuthSnapshot {
  signedIn: boolean;
  user: AuthUser;
}

const DEFAULT_USER: AuthUser = {
  name: "Maya Lin",
  email: "maya@crevv.studio",
  plan: "Local workspace",
  initial: "M",
  quotaUsed: 0,
  quotaLimit: 0,
};

export const STORAGE_TOAST = "本地存储不可用：本次登录仅在当前会话生效";

export function defaultAuth(): AuthSnapshot {
  return { signedIn: false, user: { ...DEFAULT_USER } };
}

/// 读取 auth 片段；坏 JSON / 无存储均回落默认未登录态（原型 memoryFallback）。
export function readAuthState(): AuthSnapshot {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaultAuth();
    const parsed = JSON.parse(raw) as { auth?: Partial<AuthSnapshot> };
    const auth = parsed?.auth;
    if (!auth || typeof auth !== "object") return defaultAuth();
    return {
      signedIn: Boolean(auth.signedIn),
      user: { ...DEFAULT_USER, ...(auth.user ?? {}) },
    };
  } catch {
    return defaultAuth();
  }
}

/// 只覆盖 auth 片段，保留工作台其他键；返回 false 表示存储不可用。
export function persistAuth(auth: AuthSnapshot): boolean {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    let payload: Record<string, unknown> = {};
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed && typeof parsed === "object") payload = parsed;
    }
    payload.auth = auth;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

export function signOut(): AuthSnapshot {
  const next = { ...readAuthState(), signedIn: false };
  persistAuth(next);
  return next;
}

export interface AuthGateProps {
  initial?: AuthSnapshot;
  /// 返回写入后的登录态与存储是否成功（失败时上层给 toast，但仍进入会话）。
  onSignIn: (auth: AuthSnapshot, storageOk: boolean) => void;
}

const focusCss = `
  #authGate button:focus-visible, #authGate input:focus-visible {
    outline: 2px solid ${colors.accent};
    outline-offset: 2px;
  }
  #authGate input:focus {
    border-color: ${colors.accent};
    box-shadow: ${shadow.focus};
    outline: none;
  }
`;

export function AuthGate({ initial, onSignIn }: AuthGateProps) {
  const user = initial?.user ?? DEFAULT_USER;
  const [email, setEmail] = useState(user.email);
  const [name, setName] = useState(user.name);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const resolvedName = name.trim() || DEFAULT_USER.name;
    const resolvedEmail = email.trim() || DEFAULT_USER.email;
    const next: AuthSnapshot = {
      signedIn: true,
      user: {
        ...user,
        name: resolvedName,
        email: resolvedEmail,
        initial: resolvedName.charAt(0).toUpperCase(),
      },
    };
    onSignIn(next, persistAuth(next));
  };

  const demoAlex = () => {
    const next: AuthSnapshot = {
      signedIn: true,
      user: { ...user, name: "Alex Chen", email: "alex@crevv.studio", plan: "Editorial Team", initial: "A" },
    };
    onSignIn(next, persistAuth(next));
  };

  return (
    <div
      id="authGate"
      data-testid="auth-gate"
      style={{
        minHeight: "100vh",
        display: "grid",
        placeItems: "center",
        padding: spacing["6xl"],
        background: colors.bg,
        fontFamily: fonts.ui,
      }}
    >
      <style>{focusCss}</style>
      <div
        className="auth-card"
        data-testid="auth-card"
        style={{
          width: `min(${layout.authCardWidth}, 100%)`,
          background: colors.groundWhite,
          border: `1px solid ${colors.ruleLight}`,
          borderRadius: radius.card,
          padding: spacing["7xl"],
          boxShadow: shadow.elevated,
          display: "grid",
          gap: spacing["4xl"],
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <Logo />
          <span
            className="badge-pill badge-sky"
            data-testid="auth-badge"
            style={{
              background: colors.accentSoft,
              color: colors.accent,
              borderRadius: radius.pill,
              padding: `${spacing.xs} ${spacing.md}`,
              fontSize: type.micro,
            }}
          >
            Creator Studio
          </span>
        </div>
        <div>
          <h1 style={{ fontSize: 22, fontWeight: 700, letterSpacing: "-0.4px", margin: 0, color: colors.inkStrong }}>
            Sign in to your Creator Space
          </h1>
          <p style={{ color: colors.inkMuted, fontSize: type.caption, margin: `${spacing.sm} 0 0` }}>
            Resume your isolated Projects, Spatial Canvas, Studio bundles, and closed-loop workflows.
          </p>
        </div>
        <form data-testid="auth-form" onSubmit={submit} style={{ display: "grid", gap: spacing["4xl"] }}>
          <div>
            <label htmlFor="authEmailInput" style={{ display: "block", color: colors.inkUi, fontSize: type.label, marginBottom: spacing.xs }}>
              Workspace Email
            </label>
            <input
              id="authEmailInput"
              data-testid="auth-email-input"
              type="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              style={{
                width: "100%",
                boxSizing: "border-box",
                background: colors.fieldBg,
                border: `1px solid ${colors.ruleMid}`,
                borderRadius: radius.control,
                padding: `${spacing.md} ${spacing.lg}`,
                color: colors.inkStrong,
                fontFamily: fonts.ui,
                fontSize: type.control,
              }}
            />
          </div>
          <div>
            <label htmlFor="authNameInput" style={{ display: "block", color: colors.inkUi, fontSize: type.label, marginBottom: spacing.xs }}>
              Creator Name
            </label>
            <input
              id="authNameInput"
              data-testid="auth-name-input"
              type="text"
              value={name}
              onChange={(event) => setName(event.target.value)}
              style={{
                width: "100%",
                boxSizing: "border-box",
                background: colors.fieldBg,
                border: `1px solid ${colors.ruleMid}`,
                borderRadius: radius.control,
                padding: `${spacing.md} ${spacing.lg}`,
                color: colors.inkStrong,
                fontFamily: fonts.ui,
                fontSize: type.control,
              }}
            />
          </div>
          <button
            id="authSignInSubmitBtn"
            data-testid="auth-sign-in"
            type="submit"
            style={{
              width: "100%",
              padding: `${spacing.md} ${spacing.xl}`,
              border: "none",
              borderRadius: radius.pill,
              background: colors.accent,
              color: colors.onAccent,
              fontFamily: fonts.ui,
              fontSize: type.control,
              cursor: "pointer",
            }}
          >
            Enter Crevv Studio
          </button>
        </form>
        <div style={{ display: "flex", justifyContent: "space-between", fontSize: type.label, color: colors.inkMuted }}>
          <span>Local-first storage active</span>
          <button
            id="authDemoAlexBtn"
            data-testid="auth-demo-alex"
            type="button"
            onClick={demoAlex}
            style={{
              border: "none",
              background: "transparent",
              color: colors.accent,
              textDecoration: "underline",
              cursor: "pointer",
              fontFamily: fonts.ui,
              fontSize: type.label,
            }}
          >
            Continue as Alex Chen (Editor)
          </button>
        </div>
      </div>
    </div>
  );
}
