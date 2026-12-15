// authGate (batch1): offline fake sign-in, storage fallback, exit loop.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { cleanup, click, render } from "./render-utils";
import { AppWithAuth } from "../src/components/AppWithAuth";
import { STORAGE_KEY, STORAGE_TOAST, type AuthSnapshot } from "../src/components/AuthGate";

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function storedAuth(): AuthSnapshot | undefined {
  const raw = localStorage.getItem(STORAGE_KEY);
  return raw ? (JSON.parse(raw) as { auth: AuthSnapshot }).auth : undefined;
}

async function setInput(input: HTMLInputElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function submitForm(form: HTMLElement) {
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

describe("authGate visual and fake sign-in (§4)", () => {
  it("renders the gate with prototype fields and hides the shell", () => {
    const { getByTestId } = render(<AppWithAuth />);
    expect(getByTestId("auth-gate")).toBeTruthy();
    expect(getByTestId("auth-card")).toBeTruthy();
    expect(getByTestId("auth-badge").textContent).toBe("Creator Studio");
    expect((getByTestId("auth-email-input") as HTMLInputElement).value).toBe("maya@crevv.studio");
    expect((getByTestId("auth-name-input") as HTMLInputElement).value).toBe("Maya Lin");
    expect(getByTestId("auth-sign-in").textContent).toBe("Enter Crevv Studio");
    expect(getByTestId("auth-demo-alex")).toBeTruthy();
    expect(() => getByTestId("app")).toThrow();
  });

  it("entry A falls back to Maya Lin when both fields are empty", async () => {
    const { getByTestId } = render(<AppWithAuth />);
    await setInput(getByTestId("auth-email-input") as HTMLInputElement, "");
    await setInput(getByTestId("auth-name-input") as HTMLInputElement, "");
    await submitForm(getByTestId("auth-form"));
    expect(storedAuth()?.signedIn).toBe(true);
    expect(storedAuth()?.user.name).toBe("Maya Lin");
    expect(storedAuth()?.user.email).toBe("maya@crevv.studio");
    expect(getByTestId("app")).toBeTruthy();
    expect(() => getByTestId("auth-gate")).toThrow();
  });

  it("entry A keeps a custom identity", async () => {
    const { getByTestId } = render(<AppWithAuth />);
    await setInput(getByTestId("auth-email-input") as HTMLInputElement, " Custom Lin ");
    await setInput(getByTestId("auth-name-input") as HTMLInputElement, "Custom Lin");
    await submitForm(getByTestId("auth-form"));
    expect(storedAuth()?.user.name).toBe("Custom Lin");
    expect(storedAuth()?.user.email).toBe("Custom Lin");
    expect(storedAuth()?.user.initial).toBe("C");
  });

  it("entry B signs in as Demo Alex with no network", async () => {
    const { getByTestId } = render(<AppWithAuth />);
    await click(getByTestId("auth-demo-alex"));
    expect(storedAuth()?.user.name).toBe("Alex Chen");
    expect(storedAuth()?.user.email).toBe("alex@crevv.studio");
    expect(storedAuth()?.user.plan).toBe("Editorial Team");
    expect(storedAuth()?.user.initial).toBe("A");
    expect(getByTestId("app")).toBeTruthy();
  });

  it("enters the session with a toast when storage is unavailable", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("storage denied");
    });
    const { getByTestId } = render(<AppWithAuth />);
    await click(getByTestId("auth-demo-alex"));
    expect(getByTestId("auth-storage-toast").textContent).toContain(STORAGE_TOAST);
    expect(getByTestId("app")).toBeTruthy();
    expect(() => getByTestId("auth-gate")).toThrow();
  });

  it("signs out from the account dialog back to the gate and persists it", async () => {
    const { getByTestId } = render(<AppWithAuth />);
    await click(getByTestId("auth-demo-alex"));
    await click(getByTestId("flyoutProfileBtn"));
    expect(getByTestId("dialog-accountDialog")).toBeTruthy();
    await click(getByTestId("accSignOutBtn"));
    expect(getByTestId("auth-gate")).toBeTruthy();
    expect(storedAuth()?.signedIn).toBe(false);
  });

  it("restores a persisted signed-in session on mount and focuses the shell", async () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ auth: { signedIn: true, user: { name: "Alex Chen", email: "alex@crevv.studio", initial: "A" } } }),
    );
    const { getByTestId } = render(<AppWithAuth />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(getByTestId("app")).toBeTruthy();
    expect(() => getByTestId("auth-gate")).toThrow();
    expect(document.activeElement?.getAttribute("data-testid")).toBe("auth-shell");
  });
});
