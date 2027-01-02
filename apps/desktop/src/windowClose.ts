// CV-144: X minimizes to Dock (core stays alive); Cmd+Q quits (Rust
// ExitRequested shuts the core down). On close-request we flush the latest
// workbench snapshot, then minimize. No bridge_shutdown, no destroy.

import { getCurrentWindow } from "@tauri-apps/api/window";
import { flushOnClose } from "./components/state/localSave";

export type CloseLikeWindow = {
  onCloseRequested: (handler: (event: { preventDefault: () => void }) => void) => void;
  minimize: () => Promise<void> | void;
};

export function installMinimizeOnClose(
  resolveWindow: () => CloseLikeWindow | null = resolveTauriWindow,
): (() => void) | null {
  const win = resolveWindow();
  if (!win) return null;
  win.onCloseRequested(async (event) => {
    event.preventDefault();
    try { await flushOnClose(); } catch { /* best effort */ }
    try { await win.minimize(); } catch { /* window may already be minimized */ }
  });
  const flush = () => { void flushOnClose().catch(() => {}); };
  const onVis = () => { if (document.visibilityState === "hidden") flush(); };
  document.addEventListener("visibilitychange", onVis);
  window.addEventListener("beforeunload", flush);
  return () => {
    document.removeEventListener("visibilitychange", onVis);
    window.removeEventListener("beforeunload", flush);
  };
}

function resolveTauriWindow(): CloseLikeWindow | null {
  try {
    return getCurrentWindow() as unknown as CloseLikeWindow;
  } catch {
    return null;
  }
}
