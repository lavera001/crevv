// authGate (batch1): offline fake sign-in, storage fallback, exit loop.
// batch4: three-state fake sign-in (idle -> signing-in -> signed-in) with a
// ~600ms simulated delay. Interactions use a local click helper because the
// shared click() awaits a real setTimeout, which never fires under fake timers.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSampleWorkbenchData } from "./sample-fixture";
import { act } from "react";
import { cleanup, render } from "./render-utils";
import { AppWithAuth } from "../src/components/AppWithAuth";
import { SIGN_IN_DELAY_MS, STORAGE_KEY, STORAGE_TOAST, type AuthSnapshot } from "../src/components/AuthGate";

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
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

/// Fake-timer-safe click: dispatch and flush state inside act(), with no
/// reliance on real timers (render-utils click() awaits setTimeout).
async function clickEl(el: HTMLElement) {
  await act(async () => {
    el.click();
  });
}

/// 推进假登录延迟（三态：登录中 -> 已登录）。
async function completeSignIn() {
  await act(async () => {
    vi.advanceTimersByTime(SIGN_IN_DELAY_MS);
  });
}

describe("authGate visual and fake sign-in (§4)", () => {
  it("renders the gate with prototype fields and hides the shell", () => {
    const { getByTestId } = render(<AppWithAuth initialWorkbenchData={createSampleWorkbenchData()} />);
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
    vi.useFakeTimers();
    const { getByTestId } = render(<AppWithAuth initialWorkbenchData={createSampleWorkbenchData()} />);
    await setInput(getByTestId("auth-email-input") as HTMLInputElement, "");
    await setInput(getByTestId("auth-name-input") as HTMLInputElement, "");
    await submitForm(getByTestId("auth-form"));
    await completeSignIn();
    expect(storedAuth()?.signedIn).toBe(true);
    expect(storedAuth()?.user.name).toBe("Maya Lin");
    expect(storedAuth()?.user.email).toBe("maya@crevv.studio");
    expect(getByTestId("app")).toBeTruthy();
    expect(() => getByTestId("auth-gate")).toThrow();
  });

  it("entry A keeps a custom identity", async () => {
    vi.useFakeTimers();
    const { getByTestId } = render(<AppWithAuth initialWorkbenchData={createSampleWorkbenchData()} />);
    await setInput(getByTestId("auth-email-input") as HTMLInputElement, " Custom Lin ");
    await setInput(getByTestId("auth-name-input") as HTMLInputElement, "Custom Lin");
    await submitForm(getByTestId("auth-form"));
    await completeSignIn();
    expect(storedAuth()?.user.name).toBe("Custom Lin");
    expect(storedAuth()?.user.email).toBe("Custom Lin");
    expect(storedAuth()?.user.initial).toBe("C");
  });

  it("entry B signs in as Demo Alex with no network", async () => {
    vi.useFakeTimers();
    const { getByTestId } = render(<AppWithAuth initialWorkbenchData={createSampleWorkbenchData()} />);
    await clickEl(getByTestId("auth-demo-alex"));
    await completeSignIn();
    expect(storedAuth()?.user.name).toBe("Alex Chen");
    expect(storedAuth()?.user.email).toBe("alex@crevv.studio");
    expect(storedAuth()?.user.plan).toBe("Editorial Team");
    expect(storedAuth()?.user.initial).toBe("A");
    expect(getByTestId("app")).toBeTruthy();
  });

  it("enters the session with a toast when storage is unavailable", async () => {
    vi.useFakeTimers();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("storage denied");
    });
    const { getByTestId } = render(<AppWithAuth initialWorkbenchData={createSampleWorkbenchData()} />);
    await clickEl(getByTestId("auth-demo-alex"));
    await completeSignIn();
    expect(getByTestId("auth-storage-toast").textContent).toContain(STORAGE_TOAST);
    expect(getByTestId("app")).toBeTruthy();
    expect(() => getByTestId("auth-gate")).toThrow();
  });

  it("signs out from the account dialog back to the gate and persists it", async () => {
    vi.useFakeTimers();
    const { getByTestId } = render(<AppWithAuth initialWorkbenchData={createSampleWorkbenchData()} />);
    await clickEl(getByTestId("auth-demo-alex"));
    await completeSignIn();
    // CV-48: the login chip opens the account flyout; "Profile & Plan Details"
    // opens the account dialog (prototype openAccountModal path).
    await clickEl(getByTestId("personalAccountBtn"));
    expect(getByTestId("accountFlyout")).toBeTruthy();
    await clickEl(getByTestId("flyoutProfileBtn"));
    expect(getByTestId("dialog-accountDialog")).toBeTruthy();
    await clickEl(getByTestId("accSignOutBtn"));
    expect(getByTestId("auth-gate")).toBeTruthy();
    expect(storedAuth()?.signedIn).toBe(false);
  });

  it("restores a persisted signed-in session on mount and focuses the shell", async () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ auth: { signedIn: true, user: { name: "Alex Chen", email: "alex@crevv.studio", initial: "A" } } }),
    );
    const { getByTestId } = render(<AppWithAuth initialWorkbenchData={createSampleWorkbenchData()} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(getByTestId("app")).toBeTruthy();
    expect(() => getByTestId("auth-gate")).toThrow();
    expect(document.activeElement?.getAttribute("data-testid")).toBe("auth-shell");
  });
});

describe("authGate three-state fake sign-in (batch4)", () => {
  it("signing-in state disables both entries, shows Entering… and stays on the gate", async () => {
    vi.useFakeTimers();
    const { getByTestId } = render(<AppWithAuth initialWorkbenchData={createSampleWorkbenchData()} />);
    await clickEl(getByTestId("auth-sign-in"));
    const submitBtn = getByTestId("auth-sign-in") as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);
    expect(submitBtn.textContent).toBe("Entering…");
    expect((getByTestId("auth-demo-alex") as HTMLButtonElement).disabled).toBe(true);
    expect(getByTestId("auth-gate")).toBeTruthy();
    expect(() => getByTestId("app")).toThrow();
    expect(storedAuth()?.signedIn).toBeUndefined();
  });

  it("advancing the fake delay completes sign-in, exits the gate and persists auth", async () => {
    vi.useFakeTimers();
    const { getByTestId } = render(<AppWithAuth initialWorkbenchData={createSampleWorkbenchData()} />);
    await clickEl(getByTestId("auth-sign-in"));
    await completeSignIn();
    expect(() => getByTestId("auth-gate")).toThrow();
    expect(getByTestId("app")).toBeTruthy();
    expect(storedAuth()?.signedIn).toBe(true);
    expect(storedAuth()?.user.name).toBe("Maya Lin");
  });

  it("demo entry follows the same signing-in path (disabled then Alex session)", async () => {
    vi.useFakeTimers();
    const { getByTestId } = render(<AppWithAuth initialWorkbenchData={createSampleWorkbenchData()} />);
    await clickEl(getByTestId("auth-demo-alex"));
    const submitBtn = getByTestId("auth-sign-in") as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);
    expect(submitBtn.textContent).toBe("Entering…");
    expect((getByTestId("auth-demo-alex") as HTMLButtonElement).disabled).toBe(true);
    await completeSignIn();
    expect(() => getByTestId("auth-gate")).toThrow();
    expect(getByTestId("app")).toBeTruthy();
    expect(storedAuth()?.user.name).toBe("Alex Chen");
  });
});
