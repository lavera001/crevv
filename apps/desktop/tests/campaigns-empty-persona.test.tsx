import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, click, flushEffects, render } from "./render-utils";
import { setInvoke } from "../src/bridge";
import { WorkbenchProvider } from "../src/components/state/WorkbenchProvider";
import { createInitialWorkbenchData } from "../src/components/state/initial";
import { CampaignsView } from "../src/components/views/campaigns";
import type { Campaign, Persona } from "../src/bridge-contract.draft";

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/;

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makePlan(overrides: Partial<Campaign> = {}): Campaign {
  return {
    id: "plan-test-1",
    name: "Spring launch batch",
    kind: "batch",
    startDate: "2026-12-30",
    days: 7,
    perDay: 2,
    platforms: ["bluesky"],
    personaId: "",
    autoApprove: false,
    status: "draft",
    assetIds: [],
    source: "Studio drafts",
    preparedAt: "",
    dryRunAt: "",
    expanded: false,
    lastAction: "Not prepared yet",
    ...overrides,
  };
}

function makePersona(overrides: Partial<Persona> = {}): Persona {
  return {
    id: "per-test-1",
    name: "Maya Lin",
    initial: "M",
    tagline: "Indie product maker",
    tone: "Direct and practical",
    voice: "Direct and practical",
    audience: "Builders and creators",
    complianceDefault: "global",
    driftTopics: [],
    lockedRules: [],
    accounts: {},
    ...overrides,
  };
}

beforeEach(() => {
  setInvoke(async () => ({
    ok: true,
    result: { main: null, backup: null, engines: [], drafts: [], events: [] },
  }));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("CampaignsView with empty personas", () => {
  it("renders an existing campaign plan without crashing and shows the missing-persona fallback", async () => {
    const data = createInitialWorkbenchData();
    data.personas = [];
    data.activePersonaId = "";
    data.plans = [makePlan({ id: "plan-1", name: "Existing campaign", personaId: "per-missing" })];
    data.activePlanId = "plan-1";

    const view = render(
      <WorkbenchProvider initialData={data} initialHydrated>
        <CampaignsView />
      </WorkbenchProvider>,
    );
    await flushEffects();

    const shell = view.getByTestId("campaign-shell");
    const head = view.getByTestId("campaign-head");
    const nameInput = view.getByTestId("campPlanNameInput") as HTMLInputElement;

    expect(nameInput.value).toBe("Existing campaign");
    expect(shell.textContent).toContain("Existing campaign");
    expect(head.textContent).toContain("No persona");
    expect(shell.textContent).not.toMatch(CJK_RE);
  });

  it("keeps the campaign shell and handles clicking New campaign plan when no personas or plans exist", async () => {
    const data = createInitialWorkbenchData();
    data.personas = [];
    data.activePersonaId = "";
    data.plans = [];
    data.activePlanId = "";

    const view = render(
      <WorkbenchProvider initialData={data} initialHydrated>
        <CampaignsView />
      </WorkbenchProvider>,
    );
    await flushEffects();

    const shell = view.getByTestId("campaign-shell");
    const list = view.getByTestId("campaign-list");
    const empty = view.getByTestId("campaigns-empty-state");
    expect(list.textContent).toContain("Batch plans");
    expect(list.querySelector('[data-testid="campNewPlanBtn"]')).not.toBeNull();
    expect(empty.textContent).toContain("No campaign plans yet");
    expect(shell.textContent).not.toMatch(CJK_RE);

    await click(view.getByTestId("campEmptyNewPlanBtn"));
    await flushEffects();

    const nextShell = view.getByTestId("campaign-shell");
    const head = view.getByTestId("campaign-head");
    const nameInput = view.getByTestId("campPlanNameInput") as HTMLInputElement;

    expect(nameInput.value).toBe("New campaign plan");
    expect(nextShell.textContent).toContain("New campaign plan");
    expect(head.textContent).toContain("No persona");
    expect(nextShell.textContent).not.toMatch(CJK_RE);
  });

  it("keeps showing the persona name when a persona exists", async () => {
    const data = createInitialWorkbenchData();
    data.personas = [makePersona({ id: "per-1", name: "Maya Lin" })];
    data.activePersonaId = "per-1";
    data.plans = [makePlan({ id: "plan-2", name: "Creator weekly", personaId: "per-1" })];
    data.activePlanId = "plan-2";

    const view = render(
      <WorkbenchProvider initialData={data} initialHydrated>
        <CampaignsView />
      </WorkbenchProvider>,
    );
    await flushEffects();

    const head = view.getByTestId("campaign-head");
    expect(head.textContent).toContain("Maya Lin");
    expect(head.textContent).not.toContain("No persona");
    expect(head.textContent).not.toMatch(CJK_RE);
  });

  it("allows deleting the last remaining campaign plan, keeps the shell, and creates a new plan from the empty state CTA", async () => {
    const data = createInitialWorkbenchData();
    data.personas = [];
    data.activePersonaId = "";
    data.plans = [makePlan({ id: "plan-only", name: "Only remaining plan" })];
    data.activePlanId = "plan-only";

    const view = render(
      <WorkbenchProvider initialData={data} initialHydrated>
        <CampaignsView />
      </WorkbenchProvider>,
    );
    await flushEffects();

    const deleteBtn = view.getByTestId("campDeletePlanBtn");
    await click(deleteBtn);
    await flushEffects();

    const shellAfterDelete = view.getByTestId("campaign-shell");
    const listAfterDelete = view.getByTestId("campaign-list");
    const empty = view.getByTestId("campaigns-empty-state");
    expect(listAfterDelete.textContent).toContain("Batch plans");
    expect(listAfterDelete.querySelector('[data-testid="campNewPlanBtn"]')).not.toBeNull();
    expect(empty.textContent).toContain("No campaign plans yet");
    expect(shellAfterDelete.textContent).not.toMatch(CJK_RE);

    const newBtn = view.getByTestId("campEmptyNewPlanBtn");
    expect(newBtn.textContent).toContain("New campaign plan");

    await click(newBtn);
    await flushEffects();

    const shell = view.getByTestId("campaign-shell");
    const nameInput = view.getByTestId("campPlanNameInput") as HTMLInputElement;
    expect(nameInput.value).toBe("New campaign plan");
    expect(shell.textContent).toContain("New campaign plan");
    expect(shell.textContent).not.toMatch(CJK_RE);
  });

  it("creates a new plan and enters the editor view when clicking the left + button after deleting the last plan", async () => {
    const data = createInitialWorkbenchData();
    data.personas = [];
    data.activePersonaId = "";
    data.plans = [makePlan({ id: "plan-only", name: "Only remaining plan" })];
    data.activePlanId = "plan-only";

    const view = render(
      <WorkbenchProvider initialData={data} initialHydrated>
        <CampaignsView />
      </WorkbenchProvider>,
    );
    await flushEffects();

    await click(view.getByTestId("campDeletePlanBtn"));
    await flushEffects();

    const list = view.getByTestId("campaign-list");
    expect(list.textContent).toContain("Batch plans");
    const leftAddBtn = list.querySelector('[data-testid="campNewPlanBtn"]') as HTMLElement;
    expect(leftAddBtn).not.toBeNull();
    expect(view.getByTestId("campaigns-empty-state").textContent).toContain("No campaign plans yet");

    await click(leftAddBtn);
    await flushEffects();

    const shell = view.getByTestId("campaign-shell");
    const head = view.getByTestId("campaign-head");
    const nameInput = view.getByTestId("campPlanNameInput") as HTMLInputElement;
    expect(nameInput.value).toBe("New batch plan");
    expect(shell.textContent).toContain("New batch plan");
    expect(head.textContent).toContain("No persona");
    expect(shell.textContent).not.toMatch(CJK_RE);
  });
});
