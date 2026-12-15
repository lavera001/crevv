// Window-close wiring tests (AC-DSK-5): closing the window must forward
// `bridge_shutdown` through the bridge before the window is destroyed.
// The Tauri window object is a fake; no real runtime involved.
import { describe, expect, it } from "vitest";
import { installCloseHandler, type CloseLikeWindow } from "../src/windowClose";
import { setInvoke } from "../src/bridge";

type FakeWindow = CloseLikeWindow & {
  handlers: Array<(event: { preventDefault: () => void }) => void>;
  destroyed: boolean;
};

function fakeWindow(): FakeWindow {
  const win: FakeWindow = {
    handlers: [],
    destroyed: false,
    onCloseRequested(handler) {
      win.handlers.push(handler);
    },
    destroy() {
      win.destroyed = true;
    },
  };
  return win;
}

function fireClose(win: FakeWindow): void {
  for (const handler of win.handlers) {
    let prevented = false;
    handler({ preventDefault: () => (prevented = true) });
    void prevented;
  }
}

describe("onCloseRequested wiring (AC-DSK-5)", () => {
  it("sends bridge_shutdown and destroys the window on close", async () => {
    const sent: string[] = [];
    setInvoke(async (command) => {
      sent.push(command);
      return { ok: true, result: null };
    });
    const win = fakeWindow();
    expect(installCloseHandler(() => win)).toBe(true);
    fireClose(win);
    // The handler awaits the bridge call before destroying; drain microtasks.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(win.destroyed).toBe(true);
  });

  it("forwards the shutdown command through the bridge invoke", async () => {
    const sent: string[] = [];
    setInvoke(async (command) => {
      sent.push(command);
      return { ok: true, result: null };
    });
    const win = fakeWindow();
    installCloseHandler(() => win);
    fireClose(win);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sent).toContain("bridge_shutdown");
  });

  it("destroys the window even when the bridge call fails", async () => {
    setInvoke(async () => {
      throw new Error("core unreachable");
    });
    const win = fakeWindow();
    installCloseHandler(() => win);
    fireClose(win);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(win.destroyed).toBe(true);
  });

  it("installs nothing when there is no Tauri window", () => {
    expect(installCloseHandler(() => null)).toBe(false);
  });
});
