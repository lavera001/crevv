import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { cleanup, render } from "./render-utils";
import {
  BLUESKY_APP_PASSWORDS_URL,
  OPEN_BLUESKY_APP_PASSWORDS_CMD,
  SocialAuthDialog,
} from "../src/components/dialogs/socialAuthDialog";
import { SampleWorkbenchProvider } from "./sample-fixture";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const originalTauriDescriptor = Object.getOwnPropertyDescriptor(window, "__TAURI_INTERNALS__");
const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");

function restoreGlobals() {
  if (originalTauriDescriptor) {
    Object.defineProperty(window, "__TAURI_INTERNALS__", originalTauriDescriptor);
  } else {
    delete window.__TAURI_INTERNALS__;
  }
  if (originalClipboardDescriptor) {
    Object.defineProperty(navigator, "clipboard", originalClipboardDescriptor);
  } else {
    Reflect.deleteProperty(navigator, "clipboard");
  }
}

function flush() {
  return act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
}

function renderBlueskyDialog() {
  return render(
    <SampleWorkbenchProvider>
      <SocialAuthDialog onClose={() => {}} payload={{ platformId: "bluesky", personaId: "per-maya" }} />
    </SampleWorkbenchProvider>,
  );
}

afterEach(() => {
  cleanup();
  restoreGlobals();
  vi.restoreAllMocks();
});

describe("Bluesky connect dialog guidance", () => {
  it("shows placeholders, app password warning, path, and safe external link without auto-opening on mount", () => {
    const invoke = vi.fn(async () => undefined);
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      value: { invoke },
      configurable: true,
    });

    const view = renderBlueskyDialog();

    const handleInput = document.querySelector("#social-handle") as HTMLInputElement;
    const passwordInput = document.querySelector("#social-app-password") as HTMLInputElement;
    expect(handleInput.placeholder).toBe("yourname.bsky.social");
    expect(passwordInput.placeholder).toBe("xxxx-xxxx-xxxx-xxxx");

    const guidance = view.getByTestId("social-bluesky-guidance").textContent ?? "";
    expect(guidance).toContain("Do not enter your main Bluesky account password.");
    expect(guidance).toContain("Settings → Privacy and Security → App Passwords → Add App Password");
    expect(guidance).toContain("Add App Password");
    expect(guidance).toContain("copy and paste");

    const link = view.getByTestId("social-open-app-passwords") as HTMLAnchorElement;
    expect(link.tagName).toBe("A");
    expect(link.href).toBe(BLUESKY_APP_PASSWORDS_URL);
    expect(link.target).toBe("_blank");
    expect(link.rel).toBe("noopener noreferrer");
    expect(link.textContent).toContain("Open Bluesky App Passwords");

    expect(invoke).not.toHaveBeenCalled();
  });

  it("invokes the fixed Tauri host command with no URL argument and prevents webview navigation", async () => {
    const invoke = vi.fn(async () => undefined);
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      value: { invoke },
      configurable: true,
    });

    const view = renderBlueskyDialog();
    const link = view.getByTestId("social-open-app-passwords") as HTMLAnchorElement;

    const clickEvent = new MouseEvent("click", { bubbles: true, cancelable: true });
    await act(async () => {
      link.dispatchEvent(clickEvent);
    });
    await flush();

    expect(clickEvent.defaultPrevented).toBe(true);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith(OPEN_BLUESKY_APP_PASSWORDS_CMD);
    expect(document.querySelector('[data-testid="social-open-app-passwords-error"]')).toBeNull();
  });

  it("shows an English fallback alert with visible and copyable URL when the Tauri command fails", async () => {
    const invoke = vi.fn(async () => {
      throw new Error("System browser opener exited with status 1");
    });
    const writeText = vi.fn(async () => {});
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      value: { invoke },
      configurable: true,
    });
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const view = renderBlueskyDialog();
    const link = view.getByTestId("social-open-app-passwords") as HTMLAnchorElement;

    await act(async () => {
      link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    await flush();

    const alert = view.getByTestId("social-open-app-passwords-error");
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toContain("Could not open your browser automatically.");
    expect(alert.textContent).toContain("System browser opener exited with status 1");
    expect(view.getByTestId("social-app-passwords-url").textContent).toBe(BLUESKY_APP_PASSWORDS_URL);

    const copyBtn = view.getByTestId("social-copy-app-passwords-url");
    await act(async () => {
      copyBtn.click();
    });
    await flush();

    expect(writeText).toHaveBeenCalledWith(BLUESKY_APP_PASSWORDS_URL);
    expect(copyBtn.textContent).toBe("Copied");
  });

  it("leaves the standard target=_blank link behavior intact outside Tauri", async () => {
    delete window.__TAURI_INTERNALS__;

    const view = renderBlueskyDialog();
    const link = view.getByTestId("social-open-app-passwords") as HTMLAnchorElement;

    const clickEvent = new MouseEvent("click", { bubbles: true, cancelable: true });
    await act(async () => {
      link.dispatchEvent(clickEvent);
    });
    await flush();

    expect(clickEvent.defaultPrevented).toBe(false);
    expect(link.href).toBe(BLUESKY_APP_PASSWORDS_URL);
    expect(link.target).toBe("_blank");
    expect(link.rel).toBe("noopener noreferrer");
    expect(document.querySelector('[data-testid="social-open-app-passwords-error"]')).toBeNull();
  });

  it("does not render Bluesky guidance for other platforms", () => {
    const view = render(
      <SampleWorkbenchProvider>
        <SocialAuthDialog onClose={() => {}} payload={{ platformId: "instagram", personaId: "per-maya" }} />
      </SampleWorkbenchProvider>,
    );

    expect(view.getByTestId("social-coming-soon-badge").textContent).toBe("Coming soon");
    expect(document.querySelector('[data-testid="social-bluesky-guidance"]')).toBeNull();
    expect(document.querySelector('[data-testid="social-open-app-passwords"]')).toBeNull();
  });
});
