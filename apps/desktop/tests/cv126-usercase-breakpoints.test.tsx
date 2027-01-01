/** @vitest-environment jsdom */
import { describe, expect, it } from "vitest";
import { stripCharCountAnnotations } from "../src/lib/generationContext";
import { createInitialWorkbenchUi } from "../src/components/state/initial";
import { createSampleWorkbenchData } from "./sample-fixture";
import { workbenchReducer } from "../src/components/state/reducer";
import type { WorkbenchStore } from "../src/components/state/types";
function makeStore(): WorkbenchStore { return { data: createSampleWorkbenchData(), ui: createInitialWorkbenchUi(), past: [], future: [], dirty: false, hydrated: true }; }
describe("CV-126 user-case breakpoints", () => {
  it("strips bold character-count header", () => {
    const out = stripCharCountAnnotations("# Bluesky Post\n\n**Character count:** 248/300 \u2713\n\n---\n\nBody text here. #buildinpublic");
    expect(out).toBe("Body text here. #buildinpublic");
  });
  it("preserves normal prose with numbers", () => {
    expect(stripCharCountAnnotations("We shipped 300 features in 2027.")).toContain("300 features");
  });
  it("writePlanSlots preserves draftId, syncs plan status, rejects duplicates", () => {
    const store = makeStore(); const plan = store.data.plans[0]!;
    const ev = (id: string, draftId: string) => ({ id, date: "2027-01-02", time: "09:00", title: id, body: "b", personaId: plan.personaId ?? "", platforms: ["bluesky"], assetIds: [], draftId });
    const next = workbenchReducer(store, { type: "calendar/writePlanSlots", planId: plan.id, status: "draft", events: [ev("e1","d1"), ev("e2","d2")], preparedAt: "now" });
    expect(next.data.calendar.events.find(e=>e.id==="e1")?.draftId).toBe("d1");
    expect(next.data.plans.find(p=>p.id===plan.id)?.status).toBe("prepared");
    const dup = workbenchReducer(store, { type: "calendar/writePlanSlots", planId: plan.id, status: "draft", events: [ev("e3","d1"), ev("e4","d1")], preparedAt: "now" });
    expect(dup).toBe(store);
    const bindDup = workbenchReducer(next, { type: "calendar/bindDraft", eventId: "e2", draftId: "d1" });
    expect(bindDup.data.calendar.events.find(e=>e.id==="e2")?.draftId).toBe("d2");
    expect(bindDup.ui.toast?.text).toContain("already bound");
  });
  it("workflow create appends approval Distribute Evolve", () => {
    const store = makeStore();
    const wf = { id: "wf126", name: "Case", steps: [{ id: "s1", kind: "craft", title: "03 Draft", enabled: true }] } as never;
    const next = workbenchReducer(store, { type: "workflow/create", workflow: wf });
    expect(next.data.workflows[0]!.steps.map(s=>s.kind)).toEqual(["craft","approval","publish","evolve"]);
  });
  it("random UX-order navigation keeps Home blank invariant", () => {
    let store = makeStore(); let seed = 126;
    const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const navs = ["persona","home","project","studio","canvas","workflows","campaigns","calendar"] as const;
    for (let i=0;i<200;i++) {
      const nav = navs[Math.floor(rnd()*navs.length)]!;
      store = workbenchReducer(store, { type: "nav/set", nav } as never);
      if (nav === "home") { expect(store.data.activeThreadId ?? "").toBeFalsy(); }
    }
  });
});
