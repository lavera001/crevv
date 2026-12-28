/**
 * AuthGate.tsx — 施工图 §4 的本地假登录门 + 登录态存储助手
 *
 * 负责：未登录时的 gate 视觉（容器/卡片/品牌行/两字段/两入口）与两条假登录
 * 路径；读写 localStorage 键 crevv_v3_workbench 的 auth 片段；存储不可用时
 * 返回失败标记供上层 toast；导出 signOut 供后续飞出层/账户弹窗复用。
 *
 * 批④（b4）双改造：
 * 1. 像素对齐 — 渲染结构改为原型 renderAuthGate（原型 L3283-3315）的逐字
 *    DOM：.auth-gate 容器（authGate.css.ts）+ .auth-card.od-stack（--od-gap:
 *    16px）+ BrandLockup canvas(106) + badge-sky + .field-label/.input +
 *    .pill-btn.pill-dark + 下划线 demo 按钮。类样式全部来自 shell.css.ts
 *    原语（od-stack/od-row/badge-pill/pill-btn/input/field-label/section-sub），
 *    不再逐属性 inline token。表单仅作提交语义容器（display:contents，
 *    不产生布局盒，子元素仍是 od-stack 的直接 flex item，视觉与原型一致）。
 * 2. 三态登录 — 未登录（对齐像素）/ 登录中（signingIn：主按钮 disabled 且
 *    文案 "Entering…"、demo 按钮 disabled，~600ms 假延迟）/ 已登录（到期后
 *    onSignIn 进 workbench）。防重入用 ref，定时器在卸载时清理。
 *
 * 不负责：真实鉴权、密码校验、网络请求、URL 跳转（本卡明令禁止）；不负责
 * 应用外壳与页面内容（App.tsx / pageRegistry.ts）；不负责决定登录后显示什么
 * （AppWithAuth.tsx 负责）。
 *
 * 存在理由：原型以 localStorage 假登录态驱动 shell/gate 切换，React 端需要
 * 一个可测、离线、无依赖的等价实现；存储助手集中在此，后续 dialog 的退出
 * 回路调 signOut 即可，不必各自拼 JSON。
 */

import { useEffect, useRef, useState, type CSSProperties, type FormEvent } from "react";
import { colors, shadow } from "../tokens";
import { BrandLockup } from "./BrandLockup";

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

export const STORAGE_TOAST = "Local storage is unavailable: this sign-in applies only to the current session";

/// 假登录延迟（ms）：登录中态的最短停留，测试用 vi.advanceTimersByTime 推进。
export const SIGN_IN_DELAY_MS = 600;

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
  const [signingIn, setSigningIn] = useState(false);
  const pendingRef = useRef(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  /// 进入登录中态；600ms 后才真正 onSignIn（上层切 shell）。防重入。
  const beginSignIn = (next: AuthSnapshot) => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setSigningIn(true);
    timerRef.current = window.setTimeout(() => {
      onSignIn(next, persistAuth(next));
    }, SIGN_IN_DELAY_MS);
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (pendingRef.current) return;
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
    beginSignIn(next);
  };

  const demoAlex = () => {
    if (pendingRef.current) return;
    const next: AuthSnapshot = {
      signedIn: true,
      user: { ...user, name: "Alex Chen", email: "alex@crevv.studio", plan: "Editorial Team", initial: "A" },
    };
    beginSignIn(next);
  };

  return (
    <div id="authGate" className="auth-gate" data-testid="auth-gate">
      <style>{focusCss}</style>
      <div
        className="auth-card od-stack"
        data-testid="auth-card"
        style={{ "--od-gap": "16px" } as CSSProperties}
      >
        <div className="od-row" style={{ justifyContent: "space-between" }}>
          <BrandLockup />
          <span className="badge-pill badge-sky" data-testid="auth-badge">Creator Studio</span>
        </div>
        <div>
          <h1 style={{ fontSize: "22px", fontWeight: 700, letterSpacing: "-0.4px" }}>
            Sign in to your Creator Space
          </h1>
          <p className="section-sub">
            Resume your isolated Projects, Spatial Canvas, Studio bundles, and closed-loop workflows.
          </p>
        </div>
        <form data-testid="auth-form" onSubmit={submit} style={{ display: "contents" }}>
          <div>
            <label className="field-label" htmlFor="authEmailInput">Workspace Email</label>
            <input
              className="input"
              id="authEmailInput"
              data-testid="auth-email-input"
              type="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          </div>
          <div>
            <label className="field-label" htmlFor="authNameInput">Creator Name</label>
            <input
              className="input"
              id="authNameInput"
              data-testid="auth-name-input"
              type="text"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <button
            type="submit"
            className="pill-btn pill-dark"
            id="authSignInSubmitBtn"
            data-testid="auth-sign-in"
            style={{ width: "100%" }}
            disabled={signingIn}
          >
            {signingIn ? "Entering…" : "Enter Crevv Studio"}
          </button>
        </form>
        <div
          className="od-row"
          style={{ justifyContent: "space-between", fontSize: "12px", color: "var(--ink-muted)" }}
        >
          <span>Local-first storage active</span>
          <button
            type="button"
            id="authDemoAlexBtn"
            data-testid="auth-demo-alex"
            onClick={demoAlex}
            disabled={signingIn}
            style={{ textDecoration: "underline", color: "var(--sky-ink)" }}
          >
            Continue as Alex Chen (Editor)
          </button>
        </div>
      </div>
    </div>
  );
}
