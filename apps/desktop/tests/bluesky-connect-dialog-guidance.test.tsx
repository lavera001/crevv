import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { cleanup, render } from "./render-utils";
import { currentInvoke, setInvoke, type BridgeInvoke } from "../src/bridge";
import {
  BLUESKY_APP_PASSWORDS_URL,
  SocialAuthDialog,
} from "../src/components/dialogs/socialAuthDialog";
import { SampleWorkbenchProvider } from "./sample-fixture";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");

function restoreGlobals() {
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

let savedInvoke: BridgeInvoke;

beforeEach(() => {
  savedInvoke = currentInvoke();
});

afterEach(() => {
  cleanup();
  setInvoke(savedInvoke);
  restoreGlobals();
  vi.restoreAllMocks();
});

describe("Bluesky connect dialog guidance", () => {
  it("shows placeholders, app password warning, path, and controlled action button without auto-opening on mount", () => {
    const invoke = vi.fn(async () => ({ ok: true, result: {} }));
    setInvoke(invoke);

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

    expect(view.getByTestId("social-bluesky-password-warning").textContent).toContain(
      "Use a Bluesky app password, not your main Bluesky password.",
    );

    const btn = view.getByTestId("social-bluesky-open-passwords-btn") as HTMLButtonElement;
    expect(btn.tagName).toBe("BUTTON");
    expect(btn.textContent).toContain("Open Bluesky App Passwords");
    expect(document.querySelector('a[target="_blank"]')).toBeNull();

    expect(invoke).not.toHaveBeenCalled();
  });

  it("opens the exact Bluesky app passwords URL via controlled open_external_url command", async () => {
    const invoke = vi.fn(async () => ({ ok: true, result: undefined }));
    setInvoke(invoke);

    const view = renderBlueskyDialog();
    const btn = view.getByTestId("social-bluesky-open-passwords-btn") as HTMLButtonElement;

    await act(async () => {
      btn.click();
    });
    await flush();

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith("open_external_url", { url: BLUESKY_APP_PASSWORDS_URL });
    expect(document.querySelector('[data-testid="external-url-error"]')).toBeNull();
  });

  it("shows a fixed English fallback alert with visible and copyable URL when open_external_url fails", async () => {
    const invoke = vi.fn(async () => {
      throw new Error("System browser opener exited with status 1");
    });
    const writeText = vi.fn(async () => {});
    setInvoke(invoke);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const view = renderBlueskyDialog();
    const btn = view.getByTestId("social-bluesky-open-passwords-btn") as HTMLButtonElement;

    await act(async () => {
      btn.click();
    });
    await flush();

    const alert = view.getByTestId("external-url-error");
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toContain(
      "Could not open the link in your browser. Please copy and open it manually.",
    );
    expect(view.getByTestId("external-url-fallback").textContent).toBe(BLUESKY_APP_PASSWORDS_URL);

    const copyBtn = view.getByTestId("external-url-copy-btn");
    await act(async () => {
      copyBtn.click();
    });
    await flush();

    expect(writeText).toHaveBeenCalledWith(BLUESKY_APP_PASSWORDS_URL);
    expect(copyBtn.textContent).toBe("Copied");
  });

  it("never falls back to in-webview anchor navigation", () => {
    const view = renderBlueskyDialog();
    const btn = view.getByTestId("social-bluesky-open-passwords-btn");
    expect(btn.tagName).toBe("BUTTON");
    expect(document.querySelector('a[target="_blank"]')).toBeNull();
    expect(document.querySelector('[data-testid="external-url-error"]')).toBeNull();
  });

  it("does not render Bluesky guidance for other platforms", () => {
    const view = render(
      <SampleWorkbenchProvider>
        <SocialAuthDialog onClose={() => {}} payload={{ platformId: "instagram", personaId: "per-maya" }} />
      </SampleWorkbenchProvider>,
    );

    expect(view.getByTestId("social-coming-soon-badge").textContent).toBe("Coming soon");
    expect(document.querySelector('[data-testid="social-bluesky-guidance"]')).toBeNull();
    expect(document.querySelector('[data-testid="social-bluesky-open-passwords-btn"]')).toBeNull();
  });
});
