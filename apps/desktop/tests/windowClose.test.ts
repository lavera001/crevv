// CV-144: X minimizes (flush first), never shutdown/destroy. Cmd+Q quits via Rust.
import { describe, expect, it } from "vitest";
import { installMinimizeOnClose, type CloseLikeWindow } from "../src/windowClose";
import { setInvoke } from "../src/bridge";

function fakeWindow() {
  const win = {
    handlers: [] as Array<(e:{preventDefault:()=>void})=>void>,
    minimized: 0,
    onCloseRequested(h:(e:{preventDefault:()=>void})=>void){ win.handlers.push(h); },
    minimize(){ win.minimized++; },
  };
  return win;
}
describe("CV-144 minimize on close", () => {
  it("preventDefault + minimize, no bridge_shutdown", async () => {
    const sent: string[] = [];
    setInvoke(async (c) => { sent.push(c); return { ok:true, result:null }; });
    const win = fakeWindow();
    const dispose = installMinimizeOnClose(() => win as unknown as CloseLikeWindow);
    expect(dispose).not.toBeNull();
    let prevented=false;
    win.handlers[0]({ preventDefault: () => { prevented=true; } });
    await new Promise(r=>setTimeout(r,0));
    expect(prevented).toBe(true);
    expect(win.minimized).toBe(1);
    expect(sent).not.toContain("bridge_shutdown");
    dispose?.();
  });
  it("null when no Tauri window", () => {
    expect(installMinimizeOnClose(() => null)).toBeNull();
  });
});
