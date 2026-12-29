import { useEffect } from "react";

export const MACOS_TAURI_CLASS = "is-macos-tauri";
export const MACOS_TITLEBAR_SAFE_HEIGHT = 36;

type WindowLike = { __TAURI_INTERNALS__?: unknown } | null | undefined;
type NavigatorLike = Pick<Navigator, "platform" | "userAgent"> | null | undefined;

/** Returns true when running inside the Tauri desktop webview. */
export function isTauriDesktop(win?: WindowLike): boolean {
  const target = win ?? (typeof window !== "undefined" ? window : null);
  return Boolean(target && target.__TAURI_INTERNALS__);
}

/** Returns true on macOS browsers and webviews. */
export function isMacOsPlatform(nav?: NavigatorLike): boolean {
  const target = nav ?? (typeof navigator !== "undefined" ? navigator : null);
  if (!target) return false;
  return /mac/i.test(target.platform ?? "") || /macintosh|mac os x/i.test(target.userAgent ?? "");
}

/** Returns true only for the macOS Tauri desktop overlay-titlebar shell. */
export function isMacTauriDesktop(win?: WindowLike, nav?: NavigatorLike): boolean {
  return isTauriDesktop(win) && isMacOsPlatform(nav);
}

/** Returns the deep Tauri drag-region attribute value on macOS desktop, or undefined elsewhere. */
export function desktopDragRegion(win?: WindowLike, nav?: NavigatorLike): "deep" | undefined {
  return isMacTauriDesktop(win, nav) ? "deep" : undefined;
}

/** Applies or clears the root class that scopes macOS overlay-titlebar spacing. */
export function installDesktopTitlebar(
  doc?: Document | null,
  win?: WindowLike,
  nav?: NavigatorLike,
): boolean {
  const enabled = isMacTauriDesktop(win, nav);
  const targetDoc = doc ?? (typeof document !== "undefined" ? document : null);
  targetDoc?.documentElement?.classList.toggle(MACOS_TAURI_CLASS, enabled);
  return enabled;
}

/** Keeps the root macOS titlebar class synced for mounted app roots and restores it on unmount. */
export function useDesktopTitlebar(): void {
  useEffect(() => {
    if (typeof document === "undefined") return;
    const root = document.documentElement;
    const hadClass = root.classList.contains(MACOS_TAURI_CLASS);
    installDesktopTitlebar(document);
    return () => {
      root.classList.toggle(MACOS_TAURI_CLASS, hadClass);
    };
  }, []);
}

export function DesktopTitlebarDragStrip({ variant }: { variant: "sidebar" | "overlay" }) {
  const isSidebar = variant === "sidebar";
  return (
    <div
      className={isSidebar ? "sidebar-titlebar-drag" : "desktop-titlebar-drag-overlay"}
      data-testid={isSidebar ? "sidebar-titlebar-drag" : "auth-titlebar-drag"}
      data-tauri-drag-region="deep"
      aria-hidden="true"
    />
  );
}
