/**
 * AppWithAuth.tsx — 登录态闸门（施工图 §4.2 的 shell/gate 切换）
 *
 * 负责：启动时读 localStorage 判 signedIn；未登录挂载 AuthGate、已登录挂载
 * <App/>；接住 AuthGate 的写入结果，存储失败时给 toast 而不卡在 gate；把
 * signOut 回调交给 DialogHost（退出动作在 account dialog 的 #accSignOutBtn）；
 * 登录后把焦点交给外壳容器。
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
import { onAuthChanged } from "./authBus";
import { colors, fonts, radius, shadow, spacing, type as typeTokens } from "../tokens";
import { DialogHost } from "./dialogs/DialogHost";
import { WorkbenchToast } from "./workbenchToast";
import { WorkbenchSkin } from "./workbenchSkin";
import { WorkbenchProvider, useWorkbenchHotkeys } from "./state/WorkbenchProvider";
import type { WorkbenchData } from "./state/types";
import { SocialStatusProvider } from "./state/socialStatus";
import { WorkbenchLocalSave } from "./state/localSaveHooks";
import {
  DesktopTitlebarDragStrip,
  isMacTauriDesktop,
  useDesktopTitlebar,
} from "./desktopTitlebar";

export function AppWithAuth({ initialWorkbenchData }: { initialWorkbenchData?: WorkbenchData } = {}) {
  const [auth, setAuth] = useState<AuthSnapshot>(() => readAuthState());
  const [toast, setToast] = useState<string | null>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const macDesktop = isMacTauriDesktop();

  useDesktopTitlebar();

  useEffect(() => {
    if (auth.signedIn) shellRef.current?.focus();
  }, [auth.signedIn]);

  // 账户浮层经 authBus 改写 localStorage（Switch account / Sign Out / Save
  // Profile）后重读登录态，与参考的 renderAll 等价。
  useEffect(() => onAuthChanged(() => setAuth(readAuthState())), []);

  const handleSignIn = (next: AuthSnapshot, storageOk: boolean) => {
    setAuth(next);
    setToast(storageOk ? null : STORAGE_TOAST);
  };

  const handleSignOut = () => {
    setAuth(signOut());
    setToast(null);
  };

  if (!auth.signedIn) {
    return (
      <>
        {macDesktop ? <DesktopTitlebarDragStrip variant="overlay" /> : null}
        <AuthGate initial={auth} onSignIn={handleSignIn} />
      </>
    );
  }

  return (
    <div ref={shellRef} tabIndex={-1} data-testid="auth-shell" style={{ outline: "none" }}>
      <WorkbenchProvider initialData={initialWorkbenchData}>
        <SocialStatusProvider>
          <WorkbenchHotkeys />
          <WorkbenchLocalSave />
          <WorkbenchSkin />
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
              background: "#1a1a1c",
              border: `1px solid ${colors.hairStrong}`,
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
          <DialogHost onSignOut={handleSignOut}>
            <App />
          </DialogHost>
          <WorkbenchToast />
        </SocialStatusProvider>
      </WorkbenchProvider>
    </div>
  );
}

/// ⌘Z / ⌘⇧Z 全局监听（Provider 内部组件，避免 AppWithAuth 顶层多一个 hook 依赖）。
function WorkbenchHotkeys() {
  useWorkbenchHotkeys();
  return null;
}
