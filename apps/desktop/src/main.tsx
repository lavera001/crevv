import { createRoot } from "react-dom/client";
import { AppWithAuth } from "./components/AppWithAuth";
import { setInvoke, type BridgeResult } from "./bridge";
import { installGlobalStyles } from "./styles";
import { installMinimizeOnClose } from "./windowClose";
import { installDesktopTitlebar } from "./components/desktopTitlebar";
import { installFileDropGuard } from "./fileDropGuard";

installGlobalStyles();
installDesktopTitlebar();
installMinimizeOnClose();
installFileDropGuard();

// Wire the Tauri invoke bridge when running inside the desktop host.
// `window.__TAURI_INTERNALS__` only exists in the packaged/dev Tauri webview;
// outside it (plain browser, tests) the UI stays on its mock-free error path.

type TauriInternals = {
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
};

declare global {
  interface Window {
    __TAURI_INTERNALS__?: TauriInternals;
  }
}

function forward(_command: string, _args?: Record<string, unknown>): never {
  throw new Error("Bridge unavailable: desktop host did not inject invoke");
}

if (typeof window !== "undefined" && window.__TAURI_INTERNALS__) {
  const tauriInvoke = window.__TAURI_INTERNALS__.invoke;
  setInvoke(async (command, args) => {
    // The Rust host returns BridgeResponse { ok, result } / { ok, code,
    // message, data }; a rejected promise maps to the transport-error family.
    try {
      const raw = (await tauriInvoke(command, args)) as BridgeResult;
      return raw;
    } catch (error) {
      return {
        ok: false,
        code: -32004,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  });
} else {
  setInvoke(forward);
}

const rootElement = document.getElementById("root");
if (rootElement) {
  createRoot(rootElement).render(<AppWithAuth />);
}
