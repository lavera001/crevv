import { act, useEffect, useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "./render-utils";

function queryByTestId(id: string): HTMLElement | null {
  return document.querySelector(`[data-testid="${id}"]`);
}

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

function setFileInput(el: HTMLInputElement, file: File): void {
  Object.defineProperty(el, "files", { value: [file], configurable: true });
  el.dispatchEvent(new Event("change", { bubbles: true }));
}
import {
  countXWeighted,
  measureForPlatform,
  measureTightestTarget,
  splitIntoThread,
} from "../src/lib/charLimit";
import {
  buildAnalyticsItem,
  EVOLVE_MAX_ENTRIES,
  isValidIsoDate,
  parseEvolveCsv,
  validateManualMetrics,
} from "../src/lib/evolveImport";
import { createSampleWorkbenchData, SampleWorkbenchProvider } from "./sample-fixture";
import { useWorkbenchData, useWorkbenchDispatch } from "../src/components/state/WorkbenchProvider";
import { StudioView } from "../src/components/views/studio";
import { WorkflowsView } from "../src/components/views/workflows";
import { CanvasView } from "../src/components/views/canvas";
import { HomeView } from "../src/components/views/home";
import type { EngineListRow } from "../src/bridge";

const mockEnginesRef: { current: EngineListRow[] } = { current: [] };

vi.mock("../src/lib/engines", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/engines")>("../src/lib/engines");
  return {
    ...actual,
    useAvailableEngines: () => ({
      engines: mockEnginesRef.current,
      loading: false,
      error: null,
      refresh: vi.fn(async () => {}),
    }),
  };
});

function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function SeededShell({
  configure,
  children,
}: {
  configure?: (data: ReturnType<typeof createSampleWorkbenchData>) => void;
  children: ReactNode;
}) {
  const dispatch = useWorkbenchDispatch();
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (ready) return;
    const data = createSampleWorkbenchData();
    configure?.(data);
    dispatch({ type: "persist/hydrate", data });
    setReady(true);
  }, [ready, dispatch, configure]);
  return ready ? <>{children}</> : null;
}

function BodyProbe() {
  const data = useWorkbenchData();
  return <pre data-testid="probe-body">{data.studio.body}</pre>;
}

function AnalyticsProbe() {
  const data = useWorkbenchData();
  return <pre data-testid="probe-analytics">{JSON.stringify(data.closedLoop.analytics)}</pre>;
}

function renderWithStore(
  node: ReactNode,
  configure?: (data: ReturnType<typeof createSampleWorkbenchData>) => void,
) {
  return render(
    <SampleWorkbenchProvider>
      <SeededShell configure={configure}>{node}</SeededShell>
    </SampleWorkbenchProvider>,
  );
}

beforeEach(() => {
  mockEnginesRef.current = [];
});

afterEach(() => {
  cleanup();
});

describe("CV-147 charLimit helper", () => {
  it("counts Bluesky graphemes accurately including emoji ZWJ and combining marks", () => {
    expect(measureForPlatform("a".repeat(266), "bluesky")).toMatchObject({
      count: 266,
      limit: 300,
      unit: "graphemes",
      remaining: 34,
      over: false,
      overBy: 0,
    });
    expect(measureForPlatform("a".repeat(301), "bluesky")).toMatchObject({
      count: 301,
      limit: 300,
      over: true,
      overBy: 1,
    });
    // Family emoji (ZWJ sequence) is 1 grapheme cluster despite many UTF-16 code units.
    expect(measureForPlatform("👨‍👩‍👧‍👦", "bluesky").count).toBe(1);
    // "e" + combining acute accent is 1 grapheme cluster.
    expect(measureForPlatform("e\u0301", "bluesky").count).toBe(1);
  });

  it("counts X weighted length (URL=23, CJK/emoji=2, ASCII=1)", () => {
    // URL edge-case parity with crates/core/src/draft_lint.rs:
    expect(countXWeighted("See https://example.com.")).toBe(28); // trailing '.' trimmed
    expect(countXWeighted("Visit www.example.com")).toBe(29); // bare www. = 23
    expect(countXWeighted("Bad https://localhost")).toBe(21); // invalid host counted literally
    expect(countXWeighted("https://en.wikipedia.org/wiki/Foo_(bar)")).toBe(23); // balanced parens
    expect(countXWeighted("hi 中文")).toBe(3 + 4);
    expect(countXWeighted("a🚀b")).toBe(4);
    const overX = measureForPlatform(`${"a".repeat(260)} https://example.com/x`, "x");
    expect(overX.unit).toBe("weighted");
    expect(overX.count).toBe(261 + 23);
    expect(overX.over).toBe(true);
    expect(overX.overBy).toBe(4);
  });

  it("counts byte-based platforms in UTF-8 bytes and never invents unknown limits", () => {
    expect(measureForPlatform("中", "farcaster")).toMatchObject({
      count: 3,
      limit: 320,
      unit: "bytes",
    });
    expect(measureForPlatform("hello", "youtube")).toMatchObject({
      count: 5,
      limit: undefined,
      over: false,
    });
  });

  it("splits into thread strictly on grapheme boundaries without dropping characters", () => {
    const text = `${"Hello world ".repeat(24)}👨‍👩‍👧‍👦 ${"More words ".repeat(15)}`.trim();
    const parts = splitIntoThread(text, "bluesky", 120);
    expect(parts.length).toBeGreaterThan(2);
    for (const part of parts) {
      expect(measureForPlatform(part, "bluesky").count).toBeLessThanOrEqual(120);
      expect(part.includes("\uFFFD")).toBe(false);
    }
    expect(parts.join(" ")).toContain("👨‍👩‍👧‍👦");
  });

  it("picks tightest selected platform target by remaining capacity across mixed units", () => {
    expect(measureTightestTarget("hello", ["bluesky", "x"]).platform).toBe("x");
    expect(measureTightestTarget("hello", ["bluesky"]).platform).toBe("bluesky");
    expect(measureTightestTarget("hello", []).limit).toBeUndefined();
    // 120 CJK chars: x=240/280 (40 left) vs farcaster=360/320 (-40 left, over!)
    expect(measureTightestTarget("中".repeat(120), ["x", "farcaster"])).toMatchObject({
      platform: "farcaster",
      over: true,
      overBy: 40,
    });
  });
});

describe("CV-147 evolveImport helper", () => {
  it("validates calendar dates strictly", () => {
    expect(isValidIsoDate("2027-01-02")).toBe(true);
    expect(isValidIsoDate("2027-02-30")).toBe(false);
    expect(isValidIsoDate("2027-13-01")).toBe(false);
  });

  it("validates manual metrics and rejects bad inputs", () => {
    expect(validateManualMetrics({ title: "Post A", reads: "120", saves: "5", date: "2027-01-02" }).ok).toBe(true);
    const bad = validateManualMetrics({ title: "", reads: "-1", saves: "abc", date: "2027-02-30" });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errors.length).toBe(4);
  });

  it("parses RFC 4180 CSV with quoted commas and escaped quotes", () => {
    const csv = 'title,reads,saves,date,insight\r\n"Hello, ""World""",500,25,2027-01-02,"Strong hook, good saves"\r\nPost 2,0,0,,';
    const res = parseEvolveCsv(csv);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.rows.length).toBe(2);
      expect(res.rows[0].title).toBe('Hello, "World"');
      expect(res.rows[0].insight).toBe("Strong hook, good saves");
      expect(res.rows[1].reads).toBe(0);
      expect(buildAnalyticsItem(res.rows[0], "CSV: test.csv", "1").insight).toContain("[Source: CSV: test.csv · 2027-01-02]");
    }
  });

  it("rejects empty, missing-header, malformed, and >8 row CSV files wholly", () => {
    expect(parseEvolveCsv("").ok).toBe(false);
    expect(parseEvolveCsv("name,views\nA,10").ok).toBe(false);
    expect(parseEvolveCsv('title,reads,saves\n"hello"world,10,2').ok).toBe(false);
    expect(parseEvolveCsv("title,reads,saves\nGood,10,1\nBad,-5,x").ok).toBe(false);
    const tooMany = [
      "title,reads,saves",
      ...Array.from({ length: EVOLVE_MAX_ENTRIES + 1 }, (_, i) => `Post ${i + 1},10,1`),
    ].join("\n");
    const res = parseEvolveCsv(tooMany);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.errors[0].message).toContain(`max ${EVOLVE_MAX_ENTRIES}`);
  });
});

describe("CV-147 Studio live counter & over-limit actions (AC1)", () => {
  it("shows 266/300 neutral, 301 badge-red with Tighten & Split preview without altering draft body", () => {
    const { getByTestId } = renderWithStore(
      <>
        <StudioView state="populated" />
        <BodyProbe />
      </>,
      (data) => {
        data.studio.selectedPlatforms = ["bluesky"];
        data.studio.body = "b".repeat(266);
      },
    );

    const badge = getByTestId("studioCharLimitBadge");
    expect(badge.textContent).toContain("266 / 300");
    expect(badge.className).toContain("badge-neutral");
    expect(queryByTestId("studioOverLimitActions")).toBeNull();

    const bodyInput = getByTestId("studioBodyInput") as HTMLTextAreaElement;
    const overText = `${"b".repeat(150)} ${"c".repeat(150)}`;
    act(() => {
      setInputValue(bodyInput, overText);
    });

    const overBadge = getByTestId("studioCharLimitBadge");
    expect(overBadge.textContent).toContain("301 / 300");
    expect(overBadge.textContent).toContain("+1 over");
    expect(overBadge.className).toContain("badge-red");
    expect(getByTestId("studioOverLimitActions")).toBeTruthy();

    // Split preview opens without modifying body text.
    act(() => {
      getByTestId("studioSplitThreadBtn").click();
    });
    expect(getByTestId("studioSplitPreview")).toBeTruthy();
    expect(getByTestId("studioSplitSegment-0")).toBeTruthy();
    expect(getByTestId("studioSplitSegment-1")).toBeTruthy();
    expect(getByTestId("probe-body").textContent).toBe(overText);
    expect(getByTestId("probe-body").textContent).not.toContain("/ 300");

    // Tighten with no engine gives honest notice instead of pretending to rewrite.
    act(() => {
      getByTestId("studioTightenBtn").click();
    });
    expect(getByTestId("probe-body").textContent).toBe(overText);
  });

  it("updates dry-run preflight badge to badge-red using shared helper", () => {
    const { getByTestId } = renderWithStore(
      <StudioView state="populated" />,
      (data) => {
        data.studio.selectedPlatforms = ["bluesky"];
        data.studio.body = "x".repeat(302);
      },
    );

    const dryRunBtn = getByTestId("studioDryRunBtn");
    act(() => {
      dryRunBtn.click();
    });
    const preview = getByTestId("studioDryRunPreview");
    expect(preview.textContent).toContain("302/300");
    expect(preview.innerHTML).toContain("badge-red");
    expect(preview.innerHTML).not.toContain("badge-warn");
  });
});

describe("CV-147 Workflows 05 Evolve import entry (AC2)", () => {
  it("shows honest empty state and API not connected badge, supports manual preview->confirm", () => {
    const { getByTestId } = renderWithStore(
      <>
        <WorkflowsView state="populated" />
        <AnalyticsProbe />
      </>,
      (data) => {
        data.closedLoop.analytics = [];
      },
    );

    expect(getByTestId("wfEvolveEmptyState")).toBeTruthy();
    expect(getByTestId("wfEvolveApiStatus").textContent).toContain("Not connected");

    act(() => {
      getByTestId("wfEvolveManualToggle").click();
    });
    act(() => {
      setInputValue(getByTestId("wfEvolveTitleInput") as HTMLInputElement, "Launch Post");
      setInputValue(getByTestId("wfEvolveReadsInput") as HTMLInputElement, "420");
      setInputValue(getByTestId("wfEvolveSavesInput") as HTMLInputElement, "18");
      setInputValue(getByTestId("wfEvolveDateInput") as HTMLInputElement, "2027-01-02");
    });
    act(() => {
      getByTestId("wfEvolveManualPreviewBtn").click();
    });
    expect(getByTestId("wfEvolveImportPreview").textContent).toContain("Manual");
    expect(JSON.parse(getByTestId("probe-analytics").textContent || "[]")).toHaveLength(0);

    act(() => {
      getByTestId("wfEvolveConfirmImportBtn").click();
    });
    const items = JSON.parse(getByTestId("probe-analytics").textContent || "[]");
    expect(items).toHaveLength(1);
    expect(items[0].title).toBe("Launch Post");
    expect(items[0].insight).toContain("[Source: Manual · 2027-01-02]");
    expect(queryByTestId("wfEvolveEmptyState")).toBeNull();
  });

  it("imports valid CSV in deterministic order and rejects invalid CSV with zero partial apply", async () => {
    const { getByTestId } = renderWithStore(
      <>
        <WorkflowsView state="populated" />
        <AnalyticsProbe />
      </>,
      (data) => {
        data.closedLoop.analytics = Array.from({ length: 7 }, (_, i) => ({
          id: `existing-${i}`,
          title: `Old ${i}`,
          reads: "100",
          saves: "5",
          insight: "Old note",
          applied: false,
        }));
      },
    );

    act(() => {
      getByTestId("wfEvolveCsvToggle").click();
    });

    const badFile = new File(["title,reads,saves\nValid,10,1\nInvalid,-2,abc"], "bad.csv", { type: "text/csv" });
    await act(async () => {
      setFileInput(getByTestId("wfEvolveCsvInput") as HTMLInputElement, badFile);
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(getByTestId("wfEvolveImportError").textContent).toContain("Row 3");
    expect(JSON.parse(getByTestId("probe-analytics").textContent || "[]")).toHaveLength(7);

    const goodFile = new File(["title,reads,saves,date\nFirst CSV,300,12,2027-01-02\nSecond CSV,200,8,2027-01-02"], "metrics.csv", { type: "text/csv" });
    await act(async () => {
      setFileInput(getByTestId("wfEvolveCsvInput") as HTMLInputElement, goodFile);
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(getByTestId("wfEvolveCapWarning")).toBeTruthy();
    act(() => {
      getByTestId("wfEvolveConfirmImportBtn").click();
    });
    const items = JSON.parse(getByTestId("probe-analytics").textContent || "[]");
    expect(items).toHaveLength(8);
    expect(items[0].title).toBe("First CSV");
    expect(items[1].title).toBe("Second CSV");
    expect(items[0].insight).toContain("[Source: CSV: metrics.csv · 2027-01-02]");
  });
});

describe("CV-147 Canvas HUD pinning & Home popover overlap (AC3, AC4)", () => {
  it("pins canvasToggleInspBtn outside scrolling HUD container and toggles Hide Panel / Inspector", () => {
    const { getByTestId } = renderWithStore(<CanvasView state="populated" />);
    const toggle = getByTestId("canvasToggleInspBtn");
    const hud = getByTestId("canvas-hud");
    const scroll = hud.querySelector(".canvas-hud-scroll");
    const pin = hud.querySelector(".canvas-hud-pin");
    expect(scroll).toBeTruthy();
    expect(pin).toBeTruthy();
    expect(pin!.contains(toggle)).toBe(true);
    expect(scroll!.contains(toggle)).toBe(false);
    expect(toggle.textContent).toBe("Hide Panel");
    act(() => {
      toggle.click();
    });
    expect(toggle.textContent).toBe("Inspector");
    act(() => {
      toggle.click();
    });
    expect(toggle.textContent).toBe("Hide Panel");
  });

  it("renders truncated badge with full title on CLI and API options and elevates composer-card", () => {
    const longCliModel = "127.0.0.1-8082/very-long-provider-name/claude-sonnet-4-20250514-preview";
    const longApiModel = "accounts/example-org/models/extremely-long-api-model-identifier-v2";
    mockEnginesRef.current = [
      {
        engine_id: "opencode",
        provider: "opencode",
        kind: "cli",
        model: longCliModel,
        installed: true,
        supported: true,
        key_configured: true,
        keyless: true,
        active: true,
      } as unknown as EngineListRow,
      {
        engine_id: "openai-compat",
        provider: "openai-compat",
        kind: "api",
        model: longApiModel,
        installed: true,
        supported: true,
        key_configured: true,
        keyless: false,
        active: false,
      } as unknown as EngineListRow,
    ];

    const { getByTestId } = renderWithStore(<HomeView state="populated" />);
    const card = getByTestId("composer-card");
    expect(card.className).not.toContain("popover-open");

    act(() => {
      getByTestId("homeEnginePickerBtn").click();
    });
    expect(card.className).toContain("popover-open");

    const cliBadge = getByTestId("homeEngineOption-opencode").querySelector(".engine-option-badge");
    const apiBadge = getByTestId("homeEngineOption-openai-compat").querySelector(".engine-option-badge");
    expect(cliBadge?.getAttribute("title")).toContain(longCliModel);
    expect(apiBadge?.getAttribute("title")).toContain(longApiModel);
  });
});

describe("CV-147 seeded random-click / UX order fuzz (AC5)", () => {
  it("runs 64 seeded interactions across Studio, Evolve, Canvas, and Home with 0 crashes", () => {
    const rng = makeRng(14701);
    const { getByTestId } = renderWithStore(
      <>
        <StudioView state="populated" />
        <WorkflowsView state="populated" />
        <CanvasView state="populated" />
        <HomeView state="populated" />
      </>,
      (data) => {
        data.studio.selectedPlatforms = ["bluesky"];
        data.studio.body = "word ".repeat(65);
      },
    );

    const actions = [
      () => {
        queryByTestId("studioSplitThreadBtn")?.click();
      },
      () => {
        queryByTestId("studioSplitCloseBtn")?.click();
      },
      () => {
        queryByTestId("studioTightenBtn")?.click();
      },
      () => getByTestId("wfEvolveManualToggle").click(),
      () => getByTestId("wfEvolveCsvToggle").click(),
      () => {
        queryByTestId("wfEvolveCancelBtn")?.click();
      },
      () => getByTestId("canvasToggleInspBtn").click(),
      () => getByTestId("homeEnginePickerBtn").click(),
    ];

    for (let i = 0; i < 64; i += 1) {
      const idx = Math.floor(rng() * actions.length);
      act(() => {
        actions[idx]();
      });
    }
    expect(getByTestId("studioCharLimitBadge")).toBeTruthy();
    expect(getByTestId("wfEvolveApiStatus")).toBeTruthy();
    expect(getByTestId("canvasToggleInspBtn")).toBeTruthy();
    expect(getByTestId("homeEnginePickerBtn")).toBeTruthy();
  });
});
