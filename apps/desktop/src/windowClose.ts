// Window-close wiring (AC-DSK-5: closing the app must send `shutdown` so no
// orphan core survives). Listens to the Tauri window close request, forwards
// `bridge_shutdown` through the bridge, then closes the window. Tests inject
// a fake window object; the browser (non-Tauri) path is a no-op.

import { getCurrentWindow } from "@tauri-apps/api/window";
import { callBridge } from "./bridge";
import { flushOnClose } from "./components/state/localSave";

export type CloseLikeWindow = {
  onCloseRequested: (handler: (event: { preventDefault: () => void }) => void) => void;
  destroy: () => void;
};

/// Install the shutdown-on-close handler. Returns whether a Tauri window was
/// present (tests assert on the injected fake instead).
export function installCloseHandler(
  resolveWindow: () => CloseLikeWindow | null = resolveTauriWindow,
): boolean {
  const win = resolveWindow();
  if (!win) return false;
  win.onCloseRequested(async (event) => {
    event.preventDefault();
    // CV-52 AC-15: flush the latest workbench snapshot before the core goes
    // away, so a kill/shutdown cannot lose the last gesture commit. This is
    // the immediate channel: no 250ms debounce, no autoSave gate. Failure must
    // never block window destruction (the core may already be gone).
    try {
      await flushOnClose();
    } catch {
      // Best effort only; exit continues regardless.
    }
    try {
      await callBridge("bridge_shutdown");
    } catch {
      // The core may already be gone; the window must close regardless.
    } finally {
      win.destroy();
    }
  });
  return true;
}

function resolveTauriWindow(): CloseLikeWindow | null {
  try {
    return getCurrentWindow() as unknown as CloseLikeWindow;
  } catch {
    return null;
  }
}
