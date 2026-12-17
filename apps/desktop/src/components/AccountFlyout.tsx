/**
 * AccountFlyout.tsx — 侧栏底部登录角色的账户浮层（原型 #accountFlyout 移植，CV-48）
 *
 * 负责：F03–F12。头部（头像 / 名字 / 邮箱 / plan 徽标）、"Runs on" 说明卡、
 * Quick Preferences（Layout Density / Auto-save locally / Persona）、四个操作行
 * （Switch to Alex/Maya、Profile & Plan Details、Settings、Sign Out）；点浮层外
 * / Esc 关闭（Esc 在 capture 阶段拦截，优先于底层 modal 的 Esc）。
 * 不负责：localStorage 读写（AuthGate.tsx，经 authBus 广播变更）；页面导航
 * 状态（navigate.ts）；弹窗宿主（DialogHost，经 useOpenDialog 打开 account）。
 * 存在理由：参考里点登录角色打开的是浮层而非账户资料窗（F03 差距）；浮层
 * position:fixed + z-index:95 与参考一致，避免与 modal 或页面内容重叠错层。
 */

import { useEffect, type CSSProperties } from "react";
import { readAuthState, persistAuth, type AuthSnapshot } from "./AuthGate";
import { notifyAuthChanged } from "./authBus";
import { navigateTo } from "./navigate";
import { UiIcon } from "./icons";
import { useOpenDialog } from "./dialogs/DialogHost";
import { useWorkbenchData, useWorkbenchDispatch, useWorkbenchUi } from "./state/WorkbenchProvider";

export function AccountFlyout() {
  const data = useWorkbenchData();
  const ui = useWorkbenchUi();
  const dispatch = useWorkbenchDispatch();
  const openDialogById = useOpenDialog();
  const open = ui.accountFlyoutOpen;

  // 点浮层外关闭（参考 L7969：非 #accountFlyout 且非 #personalAccountBtn）。
  useEffect(() => {
    if (!open) return;
    const onClick = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('[data-testid="accountFlyout"]')) return;
      if (target?.closest('[data-testid="personalAccountBtn"]')) return;
      dispatch({ type: "ui/setAccountFlyout", open: false });
    };
    document.addEventListener("click", onClick);
    return () => document.removeEventListener("click", onClick);
  }, [open, dispatch]);

  // Esc 优先关浮层：capture 阶段拦截，压过 Modal 的 bubble 阶段 Esc（参考 L7490）。
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopImmediatePropagation();
      dispatch({ type: "ui/setAccountFlyout", open: false });
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [open, dispatch]);

  if (!open) return null;

  const auth: AuthSnapshot = readAuthState();
  const user = auth.user;
  const persona = data.personas.find((p) => p.id === data.activePersonaId) ?? data.personas[0];
  const gen = data.settings.general;
  const toAlex = user.name.includes("Maya");

  const close = () => dispatch({ type: "ui/setAccountFlyout", open: false });

  const handleSwitchUser = () => {
    const next: AuthSnapshot = {
      ...auth,
      user: {
        ...user,
        name: toAlex ? "Alex Chen" : "Maya Lin",
        email: toAlex ? "alex@crevv.studio" : "maya@crevv.studio",
        initial: toAlex ? "A" : "M",
        plan: toAlex ? "Editorial team" : "Local workspace",
      },
    };
    persistAuth(next);
    notifyAuthChanged();
    close();
    dispatch({ type: "ui/toast", text: `Switched account to ${next.user.name}` });
  };

  return (
    <div className="account-flyout" data-testid="accountFlyout" role="menu" aria-label="Account and quick preferences">
      <div className="od-row" style={{ justifyContent: "space-between" } as CSSProperties}>
        <div className="od-row" style={{ "--od-gap": "9px" } as CSSProperties}>
          <span className="user-avatar-badge" style={{ width: 34, height: 34, fontSize: 14 }}>
            {user.initial}
          </span>
          <div className="od-stack" style={{ "--od-gap": "1px" } as CSSProperties}>
            <strong style={{ fontSize: "13.5px", lineHeight: 1.2 }}>{user.name}</strong>
            <span style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>{user.email}</span>
          </div>
        </div>
        <span className="badge-pill badge-sky">{user.plan}</span>
      </div>

      <div className="card-subtle od-stack" style={{ "--od-gap": "6px", padding: 10 } as CSSProperties}>
        <div className="od-row" style={{ justifyContent: "space-between", fontSize: "11.5px" } as CSSProperties}>
          <span style={{ color: "var(--ink-muted)", fontWeight: 600 }}>Runs on</span>
          <strong style={{ fontFamily: "var(--font-mono)", fontSize: "11px" }}>Your CLI + your keys</strong>
        </div>
        <div style={{ fontSize: "11px", color: "var(--ink-subtle)" }}>
          Nothing is metered by Crevv. Model usage bills to your own providers.
        </div>
      </div>

      <div className="od-stack" style={{ "--od-gap": "7px" } as CSSProperties}>
        <div
          style={{
            fontSize: "10.5px",
            fontWeight: 700,
            textTransform: "uppercase",
            letterSpacing: "0.6px",
            color: "var(--ink-subtle)",
          }}
        >
          Quick Preferences
        </div>
        <div className="od-row" style={{ justifyContent: "space-between", fontSize: "12.5px" } as CSSProperties}>
          <span>Layout Density</span>
          <div className="seg-tabs" style={{ padding: 2 } as CSSProperties}>
            <button
              type="button"
              className={`seg-tab ${gen.density !== "compact" ? "active" : ""}`}
              data-testid="flyoutDensityStandard"
              data-flyout-density="standard"
              style={{ padding: "3px 9px", fontSize: "11px" }}
              onClick={() => dispatch({ type: "settings/setDensity", density: "standard" })}
            >
              Standard
            </button>
            <button
              type="button"
              className={`seg-tab ${gen.density === "compact" ? "active" : ""}`}
              data-testid="flyoutDensityCompact"
              data-flyout-density="compact"
              style={{ padding: "3px 9px", fontSize: "11px" }}
              onClick={() => dispatch({ type: "settings/setDensity", density: "compact" })}
            >
              Compact
            </button>
          </div>
        </div>
        <div className="od-row" style={{ justifyContent: "space-between", fontSize: "12.5px" } as CSSProperties}>
          <span>Auto-save locally</span>
          <button
            type="button"
            className={`pill-btn pill-sm ${gen.autoSave ? "pill-sky" : "pill-light"}`}
            id="flyoutToggleAutoSave"
            data-testid="flyoutToggleAutoSave"
            style={{ padding: "3px 10px", fontSize: "11px" }}
            onClick={() => dispatch({ type: "settings/toggleAutoSave" })}
          >
            {gen.autoSave ? "On" : "Off"}
          </button>
        </div>
        <div className="od-row" style={{ justifyContent: "space-between", fontSize: "12.5px" } as CSSProperties}>
          <span>Persona</span>
          <select
            className="select"
            id="flyoutPersonaSelect"
            data-testid="flyoutPersonaSelect"
            aria-label="Active Persona"
            style={{ width: "auto", padding: "3px 8px", fontSize: "11.5px" }}
            value={persona?.id ?? ""}
            onChange={(event) => dispatch({ type: "persona/setActive", personaId: event.target.value })}
          >
            {data.personas.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div style={{ borderTop: "1px solid var(--rule-light)", paddingTop: 8, display: "flex", flexDirection: "column", gap: 2 }}>
        <button type="button" className="flyout-row" id="flyoutSwitchUserBtn" data-testid="flyoutSwitchUserBtn" onClick={handleSwitchUser}>
          <span className="flyout-row-left">
            <UiIcon name="switchUser" size={15} />
            <span>{toAlex ? "Switch to Alex Chen (Editor)" : "Switch to Maya Lin (Owner)"}</span>
          </span>
          <span className="kbd-chip">Demo</span>
        </button>
        <button
          type="button"
          className="flyout-row"
          id="flyoutProfileBtn"
          data-testid="flyoutProfileBtn"
          onClick={() => {
            close();
            // 宿主仍是 DialogHost 自管打开态（batch3 架构）；store 的 ui/openDialog
            // 留给 CV-49 弹窗入 store 时接线，此处不双写。
            openDialogById("accountDialog");
          }}
        >
          <span className="flyout-row-left">
            <UiIcon name="person" size={15} />
            <span>Profile &amp; Plan Details</span>
          </span>
          <span>›</span>
        </button>
        <button
          type="button"
          className="flyout-row"
          id="flyoutSettingsBtn"
          data-testid="flyoutSettingsBtn"
          onClick={() => {
            close();
            // 双写：store.activeNav 镜像 + App.tsx 冻结的 active 页（F10）。
            dispatch({ type: "nav/set", nav: "settings" });
            navigateTo("settings");
          }}
        >
          <span className="flyout-row-left">
            <UiIcon name="sliders" size={15} />
            <span>Settings</span>
          </span>
          <span className="kbd-chip">8 tabs</span>
        </button>
        <button
          type="button"
          className="flyout-row danger"
          id="flyoutSignOutBtn"
          data-testid="flyoutSignOutBtn"
          onClick={() => {
            persistAuth({ ...auth, signedIn: false });
            notifyAuthChanged();
            close();
          }}
        >
          <span className="flyout-row-left">
            <UiIcon name="logout" size={15} />
            <span>Sign Out</span>
          </span>
        </button>
      </div>
    </div>
  );
}
