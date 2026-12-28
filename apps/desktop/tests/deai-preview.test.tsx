// deai-preview.test.tsx — phase-1 desktop deai components: render, decision
// callbacks, per-hint accept/ignore, and the hint-only copy contract. These
// components are props-driven; no bridge or Tauri is involved.
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, click, render } from "./render-utils";
import { HumanizeComparePreview } from "../src/components/deai/HumanizeComparePreview";
import { AiMarkerHints } from "../src/components/deai/AiMarkerHints";
import type { DeaiMarkerHint, DeaiPreview } from "../src/components/deai/deaiContract";

afterEach(() => {
  cleanup();
});

function makePreview(): DeaiPreview {
  return {
    original: "In today's world, we delve into things. We shipped in May.",
    rewritten: "We looked into things. We shipped 3 builds in May for NASA.",
    segments: [
      { op: "Delete", text: "In today's world, we delve into things." },
      { op: "Insert", text: "We looked into things." },
      { op: "Equal", text: "We shipped in May." },
      { op: "Insert", text: "We shipped 3 builds in May for NASA." },
    ],
    added_numbers: [{ kind: "number", excerpt: "3", start: 24, end: 25 }],
    added_names: [{ kind: "name", excerpt: "NASA", start: 42, end: 46 }],
    added_claims: [],
    markers_before: [],
    markers_after: [],
  };
}

function makeHints(): DeaiMarkerHint[] {
  return [
    {
      hint_id: "en.phrase.delve",
      category: "phrase",
      start: 18,
      end: 23,
      excerpt: "delve",
      reason: "This word shows up often in templated writing and can feel vague.",
      suggestion: "Consider a more specific verb, or add one concrete fact.",
      lexicon_version: "en-1.0.0",
    },
    {
      hint_id: "en.phrase.tapestry",
      category: "phrase",
      start: 40,
      end: 48,
      excerpt: "tapestry",
      reason: "Metaphors like this are common filler in templated writing.",
      suggestion: "Consider describing the specifics you actually mean.",
      lexicon_version: "en-1.0.0",
    },
  ];
}

describe("HumanizeComparePreview", () => {
  it("renders original and rewritten text with diff segments", () => {
    const { getByTestId } = render(
      <HumanizeComparePreview preview={makePreview()} onAccept={() => {}} onDiscard={() => {}} />,
    );
    expect(getByTestId("deai-original").textContent).toContain("In today's world");
    expect(getByTestId("deai-rewritten").textContent).toContain("We looked into things");
  });

  it("flags added numbers and names for the author to verify", () => {
    const { getByTestId } = render(
      <HumanizeComparePreview preview={makePreview()} onAccept={() => {}} onDiscard={() => {}} />,
    );
    expect(getByTestId("deai-added-numbers").textContent).toContain("3");
    expect(getByTestId("deai-added-names").textContent).toContain("NASA");
  });

  it("fires onAccept only from an explicit click and onDiscard keeps the original", async () => {
    let accepted = 0;
    let discarded = 0;
    const { getByTestId } = render(
      <HumanizeComparePreview
        preview={makePreview()}
        onAccept={() => {
          accepted += 1;
        }}
        onDiscard={() => {
          discarded += 1;
        }}
      />,
    );
    expect(accepted).toBe(0);
    expect(discarded).toBe(0);
    await click(getByTestId("deai-discard"));
    expect(discarded).toBe(1);
    expect(accepted).toBe(0);
    await click(getByTestId("deai-accept"));
    expect(accepted).toBe(1);
  });

  it("uses decision copy without verdict wording", () => {
    const { getByTestId } = render(
      <HumanizeComparePreview preview={makePreview()} onAccept={() => {}} onDiscard={() => {}} />,
    );
    const text = getByTestId("deai-compare-preview").textContent ?? "";
    expect(text).toContain("Use rewrite");
    expect(text).toContain("Discard");
    expect(text).not.toContain("判定");
    expect(text).not.toContain("AI 概率");
    expect(text).not.toContain("通过检测");
  });
});

describe("AiMarkerHints", () => {
  it("renders every hint as a hint with reason and suggestion", () => {
    const { getByTestId } = render(
      <AiMarkerHints hints={makeHints()} ignored={new Set()} onAccept={() => {}} onIgnore={() => {}} />,
    );
    const root = getByTestId("deai-marker-hints");
    expect(root.textContent).toContain("Editorial hints");
    expect(root.textContent).toContain("delve");
    expect(root.textContent).toContain("templated writing");
    expect(root.textContent).not.toContain("判定");
    expect(root.textContent).not.toContain("AI 概率");
    expect(root.textContent).not.toContain("通过检测");
    expect(root.textContent).not.toContain("error");
    expect(root.textContent).not.toContain("warn");
  });

  it("shows the empty state when there are no hints", () => {
    const { getByTestId } = render(
      <AiMarkerHints hints={[]} ignored={new Set()} onAccept={() => {}} onIgnore={() => {}} />,
    );
    expect(getByTestId("deai-hints-empty").textContent).toContain("No suggestions yet");
  });

  it("accept and ignore fire per hint id", async () => {
    const accepted: string[] = [];
    const ignored: string[] = [];
    const { getByTestId } = render(
      <AiMarkerHints
        hints={makeHints()}
        ignored={new Set()}
        onAccept={(id) => accepted.push(id)}
        onIgnore={(id) => ignored.push(id)}
      />,
    );
    await click(getByTestId("deai-hint-accept-en.phrase.delve"));
    expect(accepted).toEqual(["en.phrase.delve"]);
    await click(getByTestId("deai-hint-ignore-en.phrase.tapestry"));
    expect(ignored).toEqual(["en.phrase.tapestry"]);
  });

  it("ignored hints offer restore instead of accept/ignore", async () => {
    const accepted: string[] = [];
    const { getByTestId } = render(
      <AiMarkerHints
        hints={makeHints()}
        ignored={new Set(["en.phrase.delve"])}
        onAccept={(id) => accepted.push(id)}
        onIgnore={() => {}}
      />,
    );
    await click(getByTestId("deai-hint-restore-en.phrase.delve"));
    expect(accepted).toEqual(["en.phrase.delve"]);
    expect(() => getByTestId("deai-hint-accept-en.phrase.delve")).toThrow();
  });
});
