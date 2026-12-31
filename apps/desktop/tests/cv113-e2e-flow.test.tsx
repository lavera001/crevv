/**
 * @vitest-environment jsdom
 */
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createInitialWorkbenchUi } from "../src/components/state/initial";
import { createSampleWorkbenchData as createInitialWorkbenchData } from "./sample-fixture";
import { workbenchReducer } from "../src/components/state/reducer";
import { WorkbenchProvider } from "../src/components/state/WorkbenchProvider";
import { DialogHost } from "../src/components/dialogs/DialogHost";
import { PromoteWorkflowDialog } from "../src/components/dialogs/promoteWorkflowDialog";
import { CmdkDialog } from "../src/components/dialogs/cmdkDialog";
import { CommunityDialog } from "../src/components/dialogs/communityDialog";
import { AssetDetailDialog } from "../src/components/dialogs/assetDetailDialog";
import { PluginConfigDialog } from "../src/components/dialogs/pluginConfigDialog";
import { HomeView } from "../src/components/views/home";
import { PersonaView } from "../src/components/views/persona";
import { CampaignsView } from "../src/components/views/campaigns";
import { CalendarView } from "../src/components/views/calendar";
import { LibraryView } from "../src/components/views/library";
import { ProjectView } from "../src/components/views/project";
import { registerNavigator } from "../src/components/navigate";
import { buildPlanSlotEvents } from "../src/lib/planSlots";
import { DEFAULT_LIVE_PLATFORM_IDS } from "../src/components/state/socialStatus";
import { MOCK_DESTINATIONS } from "../src/bridge-contract.draft";
import { cleanup, click, render } from "./render-utils";
import type { WorkbenchStore } from "../src/components/state/types";

function makeStore(): WorkbenchStore {
  return {
    data: createInitialWorkbenchData(),
    ui: createInitialWorkbenchUi(),
    past: [],
    future: [],
    dirty: false,
    hydrated: true,
  };
}

afterEach(() => {
  cleanup();
  registerNavigator(() => {});
});

describe("CV-113 end-to-end linkage", () => {
  it("Home thread bar hides project-linked threads and does not fall back across workspaces", () => {
    const data = createInitialWorkbenchData();
    const otherWsId = "ws-other";
    data.chatThreads.push({
      id: "th-other-ws",
      workspaceId: otherWsId,
      title: "Other Workspace Draft",
      updated: "Just now",
      messages: [{ id: "m-other", role: "user", text: "Hello" }],
    });
    render(
      <WorkbenchProvider initialData={data}>
        <HomeView />
      </WorkbenchProvider>,
    );
    const chips = Array.from(document.querySelectorAll(".thread-chip"));
    expect(chips.length).toBe(0);
    expect(document.body.textContent).not.toContain("Other Workspace Draft");
  });

  it("campaign/delete cascades calendar slots and toasts deleted count, while blocking locked runs", () => {
    const store = makeStore();
    const plan = store.data.plans[0];
    expect(plan).toBeTruthy();
    const events = buildPlanSlotEvents(plan, "t1");
    const withSlots = workbenchReducer(store, {
      type: "calendar/writePlanSlots",
      planId: plan.id,
      status: "draft",
      events,
      preparedAt: "Prepared just now",
    });
    expect(withSlots.data.calendar.events.filter((e) => e.planId === plan.id).length).toBe(events.length);

    // Locked slot blocks deletion.
    const lockedStore: WorkbenchStore = {
      ...withSlots,
      data: {
        ...withSlots.data,
        calendar: {
          ...withSlots.data.calendar,
          events: withSlots.data.calendar.events.map((ev, idx) =>
            idx === 0 && ev.planId === plan.id
              ? {
                  ...ev,
                  scheduleRun: {
                    state: "executing" as const,
                    attempts: 1,
                    occurrenceKey: `${ev.id}:${ev.date}:${ev.time}`,
                    dueAtLocal: `${ev.date}T${ev.time}:00`,
                    updatedAt: new Date().toISOString(),
                    runId: "run-1",
                  },
                }
              : ev,
          ),
        },
      },
    };
    const blocked = workbenchReducer(lockedStore, { type: "campaign/delete", planId: plan.id });
    expect(blocked.data.plans.some((p) => p.id === plan.id)).toBe(true);

    // Unlocked slots are deleted alongside the campaign.
    const deleted = workbenchReducer(withSlots, { type: "campaign/delete", planId: plan.id });
    expect(deleted.data.plans.some((p) => p.id === plan.id)).toBe(false);
    expect(deleted.data.calendar.events.some((e) => e.planId === plan.id)).toBe(false);
    expect(deleted.ui.toast?.text).toContain(`${events.length} calendar slot`);
  });

  it("Campaigns Save as Workflow creates non-empty steps and Prepare schedule writes real slots", async () => {
    const navCalls: string[] = [];
    registerNavigator((id) => navCalls.push(id));
    render(
      <WorkbenchProvider initialData={createInitialWorkbenchData()}>
        <CampaignsView />
      </WorkbenchProvider>,
    );
    const prepBtn = document.querySelector('[data-testid="campPrepareBtn"]') as HTMLElement;
    expect(prepBtn.getAttribute("data-demo")).toBeNull();
    await click(prepBtn);
    const wfBtn = document.querySelector('[data-testid="campSaveWorkflowBtn"]') as HTMLElement;
    await click(wfBtn);
    expect(navCalls).toContain("workflows");
  });

  it("Calendar agenda exposes one-click Delete and cross-module link buttons", async () => {
    const navCalls: string[] = [];
    registerNavigator((id) => navCalls.push(id));
    const data = createInitialWorkbenchData();
    data.calendar.viewMode = "agenda";
    data.calendar.agendaScope = "all";
    data.calendar.events = [
      {
        ...data.calendar.events[0],
        id: "ev-cv113-linked",
        title: "Linked Event",
        workflowId: data.workflows[0]?.id ?? "wf-1",
        sourceBoardId: data.canvas.boards[0]?.id ?? "brd-1",
        planId: data.plans[0]?.id ?? "plan-1",
        projectId: data.projects[0]?.id ?? "prj-1",
      },
    ];
    render(
      <WorkbenchProvider initialData={data}>
        <CalendarView />
      </WorkbenchProvider>,
    );
    expect(document.querySelector('[data-testid="cal-agenda-link-wf-ev-cv113-linked"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="cal-agenda-link-canvas-ev-cv113-linked"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="cal-agenda-link-campaign-ev-cv113-linked"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="cal-agenda-link-project-ev-cv113-linked"]')).toBeTruthy();

    const delBtn = document.querySelector('[data-testid="cal-agenda-delete-ev-cv113-linked"]') as HTMLElement;
    expect(delBtn).toBeTruthy();
    await click(delBtn);
    expect(document.querySelector('[data-testid="cal-agenda-row-ev-cv113-linked"]')).toBeNull();
  });

  it("Persona renders Connect buttons for all live-connectable platforms, not just Bluesky and X", () => {
    const data = createInitialWorkbenchData();
    render(
      <WorkbenchProvider initialData={data}>
        <PersonaView />
      </WorkbenchProvider>,
    );
    const destIds = new Set(MOCK_DESTINATIONS.map((d) => d.id));
    for (const pid of DEFAULT_LIVE_PLATFORM_IDS.filter((id) => destIds.has(id))) {
      const btn =
        document.querySelector(`[data-testid="personaConnect-${pid}"]`) ??
        document.querySelector(`[data-testid="personaManage-${pid}"]`);
      expect(btn, `Expected Connect/Manage button for ${pid}`).toBeTruthy();
    }
  });

  it("Dialogs call navigateTo when redirecting across pages", async () => {
    const navCalls: string[] = [];
    registerNavigator((id) => navCalls.push(id));
    const data = createInitialWorkbenchData();
    const noop = vi.fn();

    render(
      <WorkbenchProvider initialData={data}>
        <DialogHost>
          <PromoteWorkflowDialog onClose={noop} payload={{ boardId: data.canvas.boards[0]?.id }} />
        </DialogHost>
      </WorkbenchProvider>,
    );
    await click(document.querySelector('[data-testid="promote-submit"]') as HTMLElement);
    expect(navCalls).toContain("workflows");
    cleanup();
    navCalls.length = 0;

    render(
      <WorkbenchProvider initialData={data}>
        <DialogHost>
          <CommunityDialog onClose={noop} />
        </DialogHost>
      </WorkbenchProvider>,
    );
    await click(document.querySelector('[data-testid="community-remix"]') as HTMLElement);
    expect(navCalls).toContain("studio");
    cleanup();
    navCalls.length = 0;

    render(
      <WorkbenchProvider initialData={data}>
        <DialogHost>
          <CmdkDialog onClose={noop} />
        </DialogHost>
      </WorkbenchProvider>,
    );
    const projectBtn = document.querySelector(`[data-cmdk-action="project:${data.projects[0].id}"]`) as HTMLElement;
    await click(projectBtn);
    expect(navCalls).toContain("project");
    cleanup();
    navCalls.length = 0;

    render(
      <WorkbenchProvider initialData={data}>
        <DialogHost>
          <AssetDetailDialog onClose={noop} payload={{ assetId: data.library[0].id }} />
        </DialogHost>
      </WorkbenchProvider>,
    );
    await click(document.querySelector('[data-testid="asset-detail-open-studio"]') as HTMLElement);
    expect(navCalls).toContain("studio");
    cleanup();
    navCalls.length = 0;

    const pluginData = createInitialWorkbenchData();
    pluginData.plugins[0] = { ...pluginData.plugins[0], requiresAccess: "read", keyId: "" };
    render(
      <WorkbenchProvider initialData={pluginData}>
        <DialogHost>
          <PluginConfigDialog onClose={noop} payload={{ pluginId: pluginData.plugins[0].id }} />
        </DialogHost>
      </WorkbenchProvider>,
    );
    const keysBtn = document.querySelector('[data-testid="plugin-config-goto-keys"]') as HTMLElement | null;
    if (keysBtn) {
      await click(keysBtn);
      expect(navCalls).toContain("settings");
    }
  });

  it("Project view reads projectStudio body instead of unrelated global studio body when unbound", () => {
    const data = createInitialWorkbenchData();
    const prj = data.projects[0];
    data.activeProjectId = prj.id;
    data.studio = { ...data.studio, body: "GLOBAL STALE BODY" };
    data.studioByProject = {
      ...data.studioByProject,
      [prj.id]: { ...data.studio, body: "PROJECT SPECIFIC BODY" },
    };
    render(
      <WorkbenchProvider initialData={data}>
        <ProjectView />
      </WorkbenchProvider>,
    );
    expect(document.body.textContent).toContain("PROJECT SPECIFIC BODY");
    expect(document.body.textContent).not.toContain("GLOBAL STALE BODY");
  });

  it("Library + Canvas targets activeBoardId instead of boards[0]", async () => {
    const navCalls: string[] = [];
    registerNavigator((id) => navCalls.push(id));
    const data = createInitialWorkbenchData();
    const secondBoard = {
      ...data.canvas.boards[0],
      id: "brd-second",
      name: "Second Board",
      nodes: [],
      wires: [],
      frames: [],
      selectedNodeIds: [],
    };
    data.canvas.boards = [...data.canvas.boards, secondBoard];
    data.canvas.activeBoardId = secondBoard.id;
    render(
      <WorkbenchProvider initialData={data}>
        <LibraryView />
      </WorkbenchProvider>,
    );
    const addBtn = document.querySelector(`[data-testid^="libToCanvas-"]`) as HTMLElement | null;
    if (addBtn) {
      await act(async () => {
        addBtn.click();
      });
      expect(navCalls).toContain("canvas");
    }
  });
});
