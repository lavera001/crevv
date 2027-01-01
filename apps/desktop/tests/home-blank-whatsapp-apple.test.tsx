import { describe, expect, it } from "vitest";
import { MOCK_DESTINATIONS } from "../src/bridge-contract.draft";
import { isPlatformLiveConnectable } from "../src/components/state/socialStatus";
import { PLATFORM_NAME } from "../src/components/icons";
describe("home blank + whatsapp/apple", () => {
  it("destinations use core registry ids and are connectable", () => {
    const ids = MOCK_DESTINATIONS.map((d) => d.id);
    expect(ids).toContain("whatsapp_business");
    expect(ids).toContain("apple_podcasts");
    expect(ids).not.toContain("whatsapp");
    expect(ids).not.toContain("podcast");
    expect(isPlatformLiveConnectable("whatsapp_business")).toBe(true);
    expect(isPlatformLiveConnectable("apple_podcasts")).toBe(true);
    expect(PLATFORM_NAME.whatsapp_business).toBe("WhatsApp Business");
    expect(PLATFORM_NAME.apple_podcasts).toBe("Apple Podcasts");
  });
});
import { createInitialWorkbenchData, createInitialWorkbenchUi } from "../src/components/state/initial";
import { workbenchReducer } from "../src/components/state/reducer";
describe("home blank on return", () => {
  it("nav to home clears active thread and composer draft", () => {
    const data = createInitialWorkbenchData();
    data.activeNav = "project"; data.activeThreadId = "th-1"; data.homeComposerDraft = "test";
    const next = workbenchReducer({ data, ui: createInitialWorkbenchUi(), dirty: false } as never, { type: "nav/set", nav: "home" });
    expect(next.data.activeThreadId).toBe("");
    expect(next.data.homeComposerDraft).toBe("");
  });
});
describe("UI random-click UX order", () => {
  it("seeded random nav clicks, return Home always blank", () => {
    const navs = ["persona","home","project","studio","canvas","workflows","campaigns","calendar"] as const;
    let seed = 42; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    let state = { data: createInitialWorkbenchData(), ui: createInitialWorkbenchUi(), dirty: false } as never;
    for (let i = 0; i < 200; i++) {
      const nav = navs[Math.floor(rnd() * navs.length)];
      state = workbenchReducer(state, { type: "nav/set", nav } as never) as never;
      if (nav === "home") {
        expect((state as {data:{activeThreadId:string}}).data.activeThreadId).toBe("");
        expect((state as {data:{homeComposerDraft:string}}).data.homeComposerDraft).toBe("");
      }
    }
    state = workbenchReducer(state, { type: "nav/set", nav: "home" } as never) as never;
    expect((state as {data:{activeNav:string}}).data.activeNav).toBe("home");
  });
});
