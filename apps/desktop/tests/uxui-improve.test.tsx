import { act } from "react";
import { cleanup, render } from "./render-utils";
import { afterEach, describe, expect, it } from "vitest";
import { Sidebar } from "../src/components/Sidebar";
import { HomeView } from "../src/components/views/home";
import { WorkflowsView } from "../src/components/views/workflows";
import { ThinkingPanelMeta } from "../src/components/ThinkingPanel";
import { useWorkbenchData, useWorkbenchDispatch } from "../src/components/state/WorkbenchProvider";
import { NAV_GROUPS } from "../src/nav";
import { createInitialWorkbenchData } from "../src/components/state/initial";
import { useEffect, useState } from "react";
import { SampleWorkbenchProvider, createSampleWorkbenchData } from "./sample-fixture";

function Seed({ children }: { children: React.ReactNode }) {
  const dispatch = useWorkbenchDispatch();
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (ready) return;
    const data = createSampleWorkbenchData();
    data.settings.lastSelfCheck = { passed: 4, failed: 1, at: "2026-12-31T10:00:00.000Z" };
    data.calendar.events = [
      {
        id: "ev-reason-1",
        title: "Launch thread",
        date: "2026-12-31",
        time: "18:00",
        platforms: ["x"],
        status: "scheduled",
        personaId: data.activePersonaId,
        body: "Draft body",
        hashtags: [],
        scheduleRun: {
          state: "failed",
          occurrenceKey: "ev-reason-1|2026-12-31T18:00|d-1",
          dueAtLocal: "2026-12-31T18:00",
          updatedAt: "2026-12-31T18:01:00.000Z",
          attempts: 1,
          runId: "srun-1",
          reason: "X authorization expired. Reconnect X in Persona.",
        },
      } as never,
      ...data.calendar.events,
    ];
    dispatch({ type: "persist/hydrate", data });
    setReady(true);
  }, [dispatch, ready]);
  return ready ? <>{children}</> : null;
}

afterEach(cleanup);

function ActiveNavProbe() {
  const wb = useWorkbenchData();
  return <div data-testid="active-nav-probe">{wb.activeNav}</div>;
}

function SignalProbe() {
  const wb = useWorkbenchData();
  return <div data-testid="selected-signal-probe">{wb.closedLoop.selectedSignalId}</div>;
}

describe("UXUI improvements", () => {
  it("places active Persona pill directly under the crevv brand bar and syncs activeNav", async () => {
    const navs: string[] = [];
    const view = render(
      <SampleWorkbenchProvider>
        <Sidebar active="home" onNavigate={(id) => navs.push(id)} />
        <ActiveNavProbe />
      </SampleWorkbenchProvider>,
    );
    await act(async () => { await Promise.resolve(); });

    const brandBar = document.querySelector(".brand-bar");
    const personaBadge = view.getByTestId("sidebarPersonaBadge");
    const cmdk = view.getByTestId("openCmdkBtn");
    expect(brandBar).toBeTruthy();
    // personaBadge must appear after brandBar and before cmdk trigger
    expect(brandBar!.compareDocumentPosition(personaBadge) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(personaBadge.compareDocumentPosition(cmdk) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    await act(async () => { personaBadge.click(); });
    expect(navs).toContain("persona");
    expect(view.getByTestId("active-nav-probe").textContent).toBe("persona");
  });

  it("keeps Home first by default and renders first-step onboarding hint", async () => {
    expect(NAV_GROUPS[0].items[0].id).toBe("home");
    expect(createInitialWorkbenchData().activeNav).toBe("home");

    const view = render(
      <SampleWorkbenchProvider>
        <HomeView />
      </SampleWorkbenchProvider>,
    );
    await act(async () => { await Promise.resolve(); });

    const hint = view.getByTestId("homeFirstHint");
    expect(hint.textContent).toContain("Start here");
    expect(view.getByTestId("homeHintPersonaBtn")).toBeTruthy();
    expect(view.getByTestId("homeHintSettingsBtn")).toBeTruthy();
  });

  it("renders thinking panel self-check summary and schedule reasons", async () => {
    const view = render(
      <SampleWorkbenchProvider>
        <Seed>
          <ThinkingPanelMeta testIdPrefix="testGen" personaName="Alex" memoryCount={2} />
        </Seed>
      </SampleWorkbenchProvider>,
    );
    await act(async () => { await Promise.resolve(); });

    expect(view.getByTestId("testGenSelfCheckSummary").textContent).toContain("4 passed / 1 failed");
    expect(view.getByTestId("testGenScheduleReasons").textContent).toContain("X authorization expired");
    expect(view.getByTestId("testGenScheduleReason-ev-reason-1").textContent).toContain("Launch thread");
  });

  it("shows Evolve feedback and links signals across modules in Workflows", async () => {
    const view = render(
      <SampleWorkbenchProvider>
        <Seed>
          <WorkflowsView />
          <SignalProbe />
        </Seed>
      </SampleWorkbenchProvider>,
    );
    await act(async () => { await Promise.resolve(); });

    const badge = view.getByTestId("wfEvolveAppliedBadge");
    const beforeMatch = badge.textContent?.match(/^(\d+)\/(\d+) applied$/);
    expect(beforeMatch).toBeTruthy();
    const beforeCount = Number(beforeMatch![1]);

    const applyBtn = document.body.querySelector('[data-testid^="wfApplyInsight-"]:not([disabled])') as HTMLButtonElement | null;
    expect(applyBtn).toBeTruthy();
    const insightId = applyBtn!.getAttribute("data-testid")!.replace("wfApplyInsight-", "");

    await act(async () => { applyBtn!.click(); });

    expect(applyBtn!.disabled).toBe(true);
    expect(view.getByTestId(`wfInsightApplied-${insightId}`).textContent).toContain("Saved to Memory");
    expect(view.getByTestId(`wfEvolveViewPersonaBtn-${insightId}`)).toBeTruthy();
    const afterMatch = view.getByTestId("wfEvolveAppliedBadge").textContent?.match(/^(\d+)\/(\d+) applied$/);
    expect(Number(afterMatch![1])).toBe(beforeCount + 1);

    const signalStudioBtn = document.body.querySelector('[data-testid^="wfSignalStudio-"]') as HTMLButtonElement | null;
    expect(signalStudioBtn).toBeTruthy();
    const sigId = signalStudioBtn!.getAttribute("data-testid")!.replace("wfSignalStudio-", "");
    await act(async () => { signalStudioBtn!.click(); });
    expect(view.getByTestId("selected-signal-probe").textContent).toBe(sigId);
  });
});
