// CV-144 seeded random ops: close/visibility/beforeunload interleaved.
import { describe, expect, it } from "vitest";
import { installMinimizeOnClose, type CloseLikeWindow } from "../src/windowClose";
import { setInvoke } from "../src/bridge";

describe("CV-144 random-click/ops seed144", () => {
  it("60 ops: every close preventDefault+minimize, zero shutdown", async () => {
    const sent: string[] = [];
    setInvoke(async (c) => { sent.push(c); return { ok:true, result:null }; });
    let handler: ((e:{preventDefault:()=>void})=>void)|null=null;
    let minimized=0, prevented=0, closes=0;
    const win: CloseLikeWindow = { onCloseRequested(h){handler=h;}, minimize(){minimized++;} };
    const dispose = installMinimizeOnClose(() => win);
    let seed=144; const rnd=()=>{ seed=(seed*1103515245+12345)%2147483648; return seed/2147483648; };
    for(let i=0;i<60;i++){
      const r=rnd();
      if(r<0.5){ closes++; handler!({preventDefault:()=>{prevented++;}}); }
      else if(r<0.75){ document.dispatchEvent(new Event("visibilitychange")); }
      else { window.dispatchEvent(new Event("beforeunload")); }
      await new Promise(res=>setTimeout(res,0));
    }
    expect(closes).toBeGreaterThan(0);
    expect(prevented).toBe(closes);
    expect(minimized).toBe(closes);
    expect(sent).not.toContain("bridge_shutdown");
    dispose?.();
  });
});
