import { afterEach, describe, expect, it } from "vitest";
import { act } from "react";
import { cleanup, render } from "./render-utils";
import { createSampleWorkbenchData } from "./sample-fixture";
import {
  buildConversationContextBlock,
  buildGenerationContext,
  filterMemoryForContext,
  stripCharCountAnnotations,
  thinkingStatusLabel,
} from "../src/lib/generationContext";
import {
  clearActiveGeneration,
  getActiveGeneration,
  patchActiveGeneration,
  resetActiveGenerationsForTests,
  setActiveGeneration,
} from "../src/lib/activeGeneration";
import { engineModelLabel } from "../src/lib/engines";
import { WorkbenchProvider } from "../src/components/state/WorkbenchProvider";
import { PersonaView } from "../src/components/views/persona";
import { ProjectView } from "../src/components/views/project";

afterEach(() => {
  cleanup();
  resetActiveGenerationsForTests();
});

describe("stripCharCountAnnotations", () => {
  it("strips standalone and inline English and Chinese character/word count annotations", () => {
    expect(stripCharCountAnnotations("Ship fast, learn faster.\n\n(24 chars)")).toBe("Ship fast, learn faster.");
    expect(stripCharCountAnnotations("Quiet morning espresso.\n[23/280]")).toBe("Quiet morning espresso.");
    expect(stripCharCountAnnotations("Draft body here.\n---\n*180 characters*")).toBe("Draft body here.");
    expect(stripCharCountAnnotations("Draft body here.\nCharacter count: 16")).toBe("Draft body here.");
    expect(stripCharCountAnnotations("Draft body here.\nWord count: 3")).toBe("Draft body here.");
    expect(stripCharCountAnnotations("Hello world. (12 chars)")).toBe("Hello world.");
    expect(stripCharCountAnnotations("Hello world — 11 characters")).toBe("Hello world");
    expect(stripCharCountAnnotations("今天写点真东西。\n字数：8")).toBe("今天写点真东西。");
    expect(stripCharCountAnnotations("今天写点真东西。（共8字）")).toBe("今天写点真东西。");
  });

  it("preserves legitimate prose and numbers inside sentences", () => {
    const prose = "We shipped 240 fixes in 2026 and kept the app under 50MB.";
    expect(stripCharCountAnnotations(prose)).toBe(prose);
    expect(stripCharCountAnnotations("")).toBe("");
  });
});

describe("generation context & shared memory", () => {
  const persona = {
    id: "per-maya",
    name: "Maya",
    tagline: "Calm product storyteller",
    tone: "Direct, warm, concise",
    audience: "Indie founders",
    complianceDefault: "global" as const,
    driftTopics: ["hype", "clickbait"],
  };

  it("filters shared memory by global, persona, project, and locked rules", () => {
    const entries = [
      { id: "m1", scope: "global", title: "Brand voice", text: "No exclamation spam", locked: false },
      { id: "m2", scope: "Maya", title: "Maya rule", text: "Lead with a concrete detail", locked: false },
      { id: "m3", scope: "prj-other", title: "Other project", text: "Should be excluded", locked: false },
      { id: "m4", scope: "custom", title: "Locked rule", text: "Always cite sources", locked: true },
    ];
    const filtered = filterMemoryForContext(entries, {
      personaId: "per-maya",
      personaName: "Maya",
      projectId: "prj-1",
    });
    expect(filtered.map((m) => m.id)).toEqual(["m4", "m1", "m2"]);
  });

  it("builds structured context with persona, memory, brief, conversation, and current draft", () => {
    const ctx = buildGenerationContext({
      persona,
      memoryEntries: [
        { id: "m1", scope: "Maya", title: "Style", text: "Short sentences", locked: true },
      ],
      projectId: "prj-1",
      projectBrief: "Launch week announcement thread",
      messages: [
        { role: "user", text: "Make it punchy" },
        { role: "ai", text: "Here is angle one" },
      ],
      currentDraft: "Old draft body",
    });
    expect(ctx).toContain("Persona: Maya");
    expect(ctx).toContain("Voice & Tone: Direct, warm, concise");
    expect(ctx).toContain("Target Audience: Indie founders");
    expect(ctx).toContain("Avoid / Drift Guard: hype, clickbait");
    expect(ctx).toContain("Shared Memory:");
    expect(ctx).toContain("[Locked] Style: Short sentences");
    expect(ctx).toContain("Project Brief: Launch week announcement thread");
    expect(ctx).toContain("Recent Conversation:");
    expect(ctx).toContain("User: Make it punchy");
    expect(ctx).toContain("Current Draft:\nOld draft body");
    expect(ctx).toContain("Do not append character counts");
  });

  it("limits recent conversation turns and derives thinking status labels", () => {
    const msgs = Array.from({ length: 12 }, (_, i) => ({ role: "user", text: `msg-${i}` }));
    const block = buildConversationContextBlock(msgs, 4);
    expect(block).not.toContain("msg-0");
    expect(block).toContain("msg-11");
    expect(thinkingStatusLabel("queued", false, false)).toBe("Queued…");
    expect(thinkingStatusLabel("waiting", false, false)).toBe("Thinking…");
    expect(thinkingStatusLabel("streaming", true, false)).toBe("Thinking…");
    expect(thinkingStatusLabel("streaming", true, true)).toBe("Drafting…");
  });
});

describe("engineModelLabel", () => {
  it("never returns bare 'default' and prefers detected or explicit models", () => {
    expect(engineModelLabel({ model: "" })).toBe("Auto");
    expect(engineModelLabel({ model: "CLI default" })).toBe("Auto");
    expect(engineModelLabel({ model: "default" })).toBe("Auto");
    expect(engineModelLabel({ model: "default" }, ["claude-sonnet-4-5"])).toBe("Auto (claude-sonnet-4-5)");
    expect(engineModelLabel({ model: "gpt-5.2" }, ["claude-sonnet-4-5"])).toBe("gpt-5.2");
  });
});

describe("Home-to-Project active generation & shared memory UI", () => {
  it("tracks in-flight thinking/streaming state in Project Copilot", async () => {
    const data = createSampleWorkbenchData();
    const prj = data.projects[0]!;
    setActiveGeneration(prj.id, {
      projectId: prj.id,
      phase: "waiting",
      engineLabel: "Pi (Auto)",
      streamText: "",
      thinkingText: "Checking audience and tone…",
      progressHint: "Thinking",
      error: null,
      stalled: false,
      startedAt: Date.now(),
    });

    const view = render(
      <WorkbenchProvider initialData={data}>
        <ProjectView />
      </WorkbenchProvider>,
    );
    expect(view.getByTestId("prjCopilotThinking").textContent).toContain("Checking audience and tone");

    await act(async () => {
      patchActiveGeneration(prj.id, { phase: "streaming", streamText: "Draft token chunk" });
    });
    expect(view.getByTestId("prjCopilotStream").textContent).toContain("Draft token chunk");

    await act(async () => {
      clearActiveGeneration(prj.id);
    });
    expect(getActiveGeneration(prj.id)).toBeNull();
  });

  it("lets users add shared memory from Persona space", async () => {
    const data = createSampleWorkbenchData();
    const view = render(
      <WorkbenchProvider initialData={data}>
        <PersonaView />
      </WorkbenchProvider>,
    );
    expect(view.getByTestId("persona-shared-memory")).toBeTruthy();
    const input = view.getByTestId("personaMemoryInput") as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(input, "Always open with a concrete hook");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      view.getByTestId("personaMemoryAddBtn").click();
    });
    expect(view.getByTestId("persona-shared-memory").textContent).toContain("Always open with a concrete hook");
  });
});
