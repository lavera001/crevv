import { useState } from "react";
import { describe, expect, it, afterEach } from "vitest";
import { cleanup, click, render } from "./render-utils";
import { PlatformSignalCards } from "../src/components/platformSignalCard";
import { parseDisplayCount, perReachFeedback } from "../src/lib/evolvePerReach";
import type { PlatformDescriptorWire } from "../src/bridge";

afterEach(() => cleanup());

function desc(id: string, name: string, model: string, signals: string[]): PlatformDescriptorWire {
  return {
    id, display_name: name, category: "social", batch: 0, auth_modes: [],
    capabilities: {} as PlatformDescriptorWire["capabilities"],
    ai_disclosure: { requires_label_or_throttles: false, has_api_label_field: false },
    strategy: {
      rewrite_guide: "", hook_guide: "", link_and_compliance_guide: "",
      preflight_summary: "", recommended_formats: [], auto_adapt_prompt_hint: "",
      preflight_rules: [], distribution_model: model, primary_signals: signals,
      signal_guide: "Hook, share reason, completion.", evolve_focus: `Watch ${signals[0]} per reach.`,
    },
    metrics_capability: { mode: "partial", summary: "", fields: [], honest_note: "" },
  };
}

const ALL = [
  desc("instagram", "Instagram", "recommendation", ["sends per reach", "watch time"]),
  desc("bluesky", "Bluesky", "chronological", ["replies", "reposts"]),
  desc("pinterest", "Pinterest", "search", ["saves", "outbound clicks"]),
];

describe("CV-139 per-reach Evolve", () => {
  it("computes rates per reach and names the weakest signal", () => {
    const r = perReachFeedback({ reach: 2000, likes: 200, sends: 10, saves: 100 });
    expect(r.hasData).toBe(true);
    expect(r.rates.sends).toBeCloseTo(0.005);
    expect(r.suggestion).toMatch(/sends per reach/);
  });
  it("zero or missing reach is honest no-data, never a fake rate", () => {
    expect(perReachFeedback({ reach: 0, likes: 5 }).hasData).toBe(false);
    expect(perReachFeedback({}).suggestion).toMatch(/No per-reach data yet/);
    expect(parseDisplayCount("1,420")).toBe(1420);
    expect(parseDisplayCount("12k reads")).toBe(12000);
    expect(parseDisplayCount("")).toBeNull();
  });
});

describe("CV-139 signal card random-click", () => {
  it("50 seeded platform switches keep cards honest, no undefined", async () => {
    function Harness() {
      const [sel, setSel] = useState<string[]>(["instagram"]);
      return (
        <div>
          {ALL.map((d) => (
            <button key={d.id} data-testid={`pick-${d.id}`} onClick={() =>
              setSel((s) => (s.includes(d.id) ? s.filter((x) => x !== d.id) : [...s, d.id]))}>
              {d.display_name}
            </button>
          ))}
          <PlatformSignalCards descriptors={ALL.filter((d) => sel.includes(d.id))} />
        </div>
      );
    }
    render(<Harness />);
    let seed = 139;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let i = 0; i < 50; i++) {
      const d = ALL[Math.floor(rand() * ALL.length)];
      const el = document.querySelector(`[data-testid="pick-${d.id}"]`);
      if (el) await click(el as HTMLElement);
      expect(document.body.textContent ?? "").not.toContain("undefined");
    }
    // Chronological/search labels stay honest when shown.
    for (const d of ALL) {
      const el = document.querySelector(`[data-testid="pick-${d.id}"]`);
      if (el && !document.querySelector(`[data-testid="signalCard-${d.id}"]`)) await click(el as HTMLElement);
    }
    expect(document.body.textContent).toMatch(/Chronological — no recommendation feed/);
    expect(document.body.textContent).toMatch(/Search-driven/);
    expect(document.body.textContent).toMatch(/sends per reach/);
  });
});
