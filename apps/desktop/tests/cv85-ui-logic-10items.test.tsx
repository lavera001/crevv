import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SampleWorkbenchProvider } from "./sample-fixture";
import { act } from "react";
import { cleanup, click, render } from "./render-utils";
import { shellCss } from "../src/components/shell.css";
import { workflowsCss } from "../src/components/views/workflows.css";
import { studioCss } from "../src/components/views/studio.css";
import { canvasCss } from "../src/components/views/canvas.css";
import {  createInitialWorkbenchUi } from "../src/components/state/initial";
import { createSampleWorkbenchData as createInitialWorkbenchData } from "./sample-fixture";
import { workbenchReducer } from "../src/components/state/reducer";
import type { WorkbenchStore } from "../src/components/state/types";
import { useWorkbenchData, useWorkbenchDispatch } from "../src/components/state/WorkbenchProvider";
import { DialogHost } from "../src/components/dialogs/DialogHost";
import { resetLocalSaveForTests } from "../src/components/state/localSave";
import { AccountFlyout } from "../src/components/AccountFlyout";
import { Sidebar } from "../src/components/Sidebar";
import { HomeView } from "../src/components/views/home";
import { PersonaView } from "../src/components/views/persona";
import { ProjectView } from "../src/components/views/project";
import { StudioView } from "../src/components/views/studio";
import { WorkflowsView } from "../src/components/views/workflows";
import { DarkSelect } from "../src/components/ui/DarkSelect";
import { setInvoke } from "../src/bridge";

const componentSources = import.meta.glob("../src/components/**/*.{ts,tsx}", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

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

function stripComments(source: string): string {
  return source
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

function withWorkbench(node: React.ReactNode, seedData?: WorkbenchStore["data"]) {
  let latestData: WorkbenchStore["data"] | null = null;
  let dispatchFn: ReturnType<typeof useWorkbenchDispatch> | null = null;
  function Probe() {
    latestData = useWorkbenchData();
    dispatchFn = useWorkbenchDispatch();
    return null;
  }
  const view = render(
    <SampleWorkbenchProvider>
      <DialogHost>
        {node}
        <Probe />
      </DialogHost>
    </SampleWorkbenchProvider>,
  );
  if (seedData) {
    act(() => {
      dispatchFn!({ type: "persist/hydrate", data: seedData });
    });
  }
  return {
    view,
    data: () => latestData!,
    dispatch: (a: Parameters<NonNullable<typeof dispatchFn>>[0]) => act(() => { dispatchFn!(a); }),
  };
}

async function pressKey(key: string, target: EventTarget = document) {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
}

async function typeText(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  await act(async () => {
    setter?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    await Promise.resolve();
  });
}

beforeEach(() => {
  localStorage.clear();
  resetLocalSaveForTests();
  setInvoke(async () => ({ ok: true, result: { main: null, backup: null } }));
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe("CV-85 Item 1: Home clearing, per-project thread isolation & cross-view cascade delete", () => {
  it("creating a project from Home isolates its thread and clears Home chat stream", async () => {
    const seed = createInitialWorkbenchData();
    seed.activeThreadId = "th-2";
    const { view, data } = withWorkbench(<HomeView />, seed);
    await click(view.getByTestId("homeIntentProject"));
    await typeText(view.getByTestId("composer-input") as HTMLTextAreaElement, "history post");
    await click(view.getByTestId("homeSendBtn"));

    const created = data().projects.find((p) => p.name === "history post");
    expect(created).toBeTruthy();
    expect(created!.threadId).not.toBe("th-2");
    expect(data().activeThreadId).toBe("");
    const newThread = data().chatThreads.find((t) => t.id === created!.threadId);
    expect(newThread?.messages.map((m) => m.text)).toEqual(["history post"]);
    const oldThread = data().chatThreads.find((t) => t.id === "th-2");
    expect(oldThread?.messages.some((m) => m.text === "history post")).toBe(false);
    expect(document.querySelectorAll('[data-testid^="chat-bubble-"]').length).toBe(0);

    // Project view displays ONLY the new project's own message
    const snapshot = data();
    cleanup();
    const prjView = withWorkbench(<ProjectView />, snapshot);
    const streamText = prjView.view.getByTestId("project-copilot-stream").textContent ?? "";
    expect(streamText).toContain("history post");
    expect(streamText).not.toContain("Harbor Noir");
  });

  it("deleting a project cascades across sidebar, library, calendar, canvas, workflows & plans", () => {
    let s = makeStore();
    const prj = s.data.projects.find((p) => p.id === "prj-1")!;
    s = workbenchReducer(s, {
      type: "calendar/upsertEvent",
      createLibraryAsset: false,
      event: {
        id: "ev-prj1-extra",
        date: "2026-12-26",
        time: "10:00",
        title: "Prj1 Extra",
        body: "test",
        status: "scheduled",
        personaId: "per-maya",
        platforms: ["x"],
        hashtags: [],
        bundleSummary: "",
        projectId: "prj-1",
        assetIds: [],
      },
    });
    s = workbenchReducer(s, { type: "library/setProjectFilter", projectId: "prj-1" });
    s = workbenchReducer(s, { type: "project/delete", projectId: "prj-1" });

    expect(s.data.projects.some((p) => p.id === "prj-1")).toBe(false);
    expect(s.data.studioByProject["prj-1"]).toBeUndefined();
    expect(s.data.libraryProjectFilter).toBe("all");
    expect(s.data.library.some((a) => a.projectId === "prj-1")).toBe(false);
    expect(s.data.calendar.events.some((ev) => ev.projectId === "prj-1")).toBe(false);
    expect(s.data.chatThreads.some((t) => t.id === prj.threadId)).toBe(false);
    // brd-1 is still referenced by prj-3, so it stays alive; deleting prj-2 removes its unique brd-2.
    expect(s.data.canvas.boards.some((b) => b.id === prj.boardId)).toBe(true);
    const prj2 = s.data.projects.find((p) => p.id === "prj-2")!;
    s = workbenchReducer(s, { type: "project/delete", projectId: "prj-2" });
    expect(s.data.canvas.boards.some((b) => b.id === prj2.boardId)).toBe(false);
  });

  it("deleting the last project leaves a safe empty state", () => {
    let s = makeStore();
    s.data.projects = [s.data.projects[0]];
    s.data.activeProjectId = s.data.projects[0].id;
    s = workbenchReducer(s, { type: "project/delete", projectId: s.data.projects[0].id });
    expect(s.data.projects).toHaveLength(0);
    expect(s.data.activeProjectId).toBe("");
    const { view } = withWorkbench(<ProjectView />, s.data);
    expect(view.getByTestId("project-empty-state")).toBeTruthy();
  });

  it("deleting a calendar event cascades to Project Schedule and workflow receipt", () => {
    let s = makeStore();
    s.data.workflows = s.data.workflows.map((w, i) =>
      i === 0
        ? { ...w, lastRunReceipt: { assetId: "lib-1", eventId: "ev-1", title: "Run", live: true, date: "2026-12-26", time: "09:00" } }
        : w,
    );
    s = workbenchReducer(s, { type: "calendar/deleteEvent", eventId: "ev-1" });
    expect(s.data.calendar.events.some((e) => e.id === "ev-1")).toBe(false);
    expect(s.data.workflows[0].lastRunReceipt).toBeUndefined();

    withWorkbench(<ProjectView />, s.data);
    expect(document.querySelector('[data-testid="prjScheduleRow-ev-1"]')).toBeNull();
  });
});

describe("CV-85 Item 2: Custom opaque dark dropdown select", () => {
  it("opens a dark listbox, selects an option, and closes on Escape or outside click", async () => {
    let picked = "a";
    const view = render(
      <DarkSelect
        data-testid="test-dark-select"
        aria-label="Test select"
        value={picked}
        options={[
          { value: "a", label: "Alpha" },
          { value: "b", label: "Beta" },
        ]}
        onValueChange={(v) => { picked = v; }}
      />,
    );
    const select = view.getByTestId("test-dark-select");
    expect(select.getAttribute("data-dark-select")).toBe("true");
    expect(select.getAttribute("aria-expanded")).toBe("false");

    await click(select);
    const menu = document.querySelector('[data-dark-select-menu="true"]') as HTMLElement;
    expect(menu).toBeTruthy();
    expect(menu.getAttribute("role")).toBe("listbox");
    expect(shellCss).toMatch(/\.dark-select-menu\s*\{[^}]*background:\s*#1a1a1c;/);

    const betaOpt = Array.from(menu.querySelectorAll('[role="option"]')).find((el) => el.textContent?.includes("Beta")) as HTMLElement;
    await click(betaOpt);
    expect(picked).toBe("b");
    expect(document.querySelector('[data-dark-select-menu="true"]')).toBeNull();

    // Reopen and close via Escape
    await click(select);
    expect(document.querySelector('[data-dark-select-menu="true"]')).toBeTruthy();
    await pressKey("Escape");
    expect(document.querySelector('[data-dark-select-menu="true"]')).toBeNull();

    // Reopen and close via outside mousedown
    await click(select);
    expect(document.querySelector('[data-dark-select-menu="true"]')).toBeTruthy();
    await act(async () => {
      document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      await Promise.resolve();
    });
    expect(document.querySelector('[data-dark-select-menu="true"]')).toBeNull();
  });

  it("replaces all raw <select> elements across components outside DarkSelect.tsx", () => {
    const offenders: string[] = [];
    for (const [file, source] of Object.entries(componentSources)) {
      if (file.endsWith("DarkSelect.tsx")) continue;
      if (/<select\b/.test(stripComments(source))) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });
});

describe("CV-85 Item 3: Global brand-lime checkbox and radio styles", () => {
  it("uses accent color with dark high-contrast check mark", () => {
    expect(shellCss).toMatch(/input\[type="checkbox"\][\s\S]*accent-color:\s*var\(--sky-accent\)/);
    expect(shellCss).toMatch(/input\[type="checkbox"\]:checked[\s\S]*background-color:\s*var\(--sky-accent\)/);
    expect(shellCss).toMatch(/input\[type="radio"\]:checked::before[\s\S]*background:\s*#0a0a0a/);
  });
});

describe("CV-85 Item 4: Workflows card header vertical alignment", () => {
  it("uses flex center alignment and uniform control heights in workflowsCss", () => {
    expect(workflowsCss).toMatch(/\.wf-head-row\s*\{[^}]*display:\s*flex;[^}]*align-items:\s*center;/);
    expect(workflowsCss).toMatch(/\.wf-head-inputs \.input\s*\{[^}]*height:\s*30px;/);
    expect(workflowsCss).toMatch(/\.wf-head-actions\s*\{[^}]*display:\s*flex;[^}]*align-items:\s*center;/);
    expect(workflowsCss).toMatch(/height:\s*30px;/);
  });

  it("renders Last run below .wf-head-row rather than inside it", () => {
    const seed = createInitialWorkbenchData();
    const { view } = withWorkbench(<WorkflowsView />, seed);
    const head = view.getByTestId("workflow-head");
    expect(head.classList.contains("wf-head-row")).toBe(true);
    expect(head.textContent).not.toContain("Last run");
    expect(head.querySelector('[data-testid="wfNameInput"]')).toBeTruthy();
    expect(head.querySelector('[data-testid="wfScheduleInput"]')).toBeTruthy();
    expect(head.querySelector('[data-testid="wfAutoApprove"]')).toBeTruthy();
    expect(head.querySelector('[data-testid="wfPauseBtn"]')).toBeTruthy();
    expect(head.querySelector('[data-testid="wfMoreBtn"]')).toBeTruthy();

    const lastRunRow = head.nextElementSibling;
    expect(lastRunRow?.textContent).toContain("Last run · Never");
    expect(head.closest(".card")?.textContent).not.toContain("Today 08:42");
  });
});

describe("CV-85 Item 5: Refined compact modal close button", () => {
  it("shrinks .close-x to 28px with subtle 1px border", () => {
    expect(shellCss).toMatch(/\.close-x\s*\{[^}]*width:\s*28px;[^}]*height:\s*28px;/);
    expect(shellCss).toMatch(/\.close-x\s*\{[^}]*border:\s*1px solid var\(--rule-light\);/);
    expect(shellCss).toMatch(/\.close-x\s*\{[^}]*font-size:\s*14px;/);
  });
});

describe("CV-85 Item 6: Workflows more menu auto-close & real deletion down to 0", () => {
  it("closes menu on Dry Run, outside click, Escape, and deletes down to empty state", async () => {
    const seed = createInitialWorkbenchData();
    seed.workflows = [seed.workflows[0]];
    const { view, data } = withWorkbench(<WorkflowsView />, seed);

    // Open -> Dry Run -> menu closes
    await click(view.getByTestId("wfMoreBtn"));
    expect(document.querySelector("#wfMorePopover")?.hasAttribute("hidden")).toBe(false);
    await click(view.getByTestId("wfDryRunBtn"));
    expect(document.querySelector("#wfMorePopover")?.hasAttribute("hidden")).toBe(true);

    // Open -> Escape -> menu closes
    await click(view.getByTestId("wfMoreBtn"));
    expect(document.querySelector("#wfMorePopover")?.hasAttribute("hidden")).toBe(false);
    await pressKey("Escape");
    expect(document.querySelector("#wfMorePopover")?.hasAttribute("hidden")).toBe(true);

    // Open -> outside mousedown -> menu closes
    await click(view.getByTestId("wfMoreBtn"));
    await act(async () => {
      document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      await Promise.resolve();
    });
    expect(document.querySelector("#wfMorePopover")?.hasAttribute("hidden")).toBe(true);

    // Open -> Delete workflow (last one!) -> menu closes -> confirm modal -> empty state
    await click(view.getByTestId("wfMoreBtn"));
    await click(view.getByTestId("wfDeleteBtn"));
    expect(document.querySelector("#wfMorePopover")?.hasAttribute("hidden")).toBe(true);
    expect(view.getByTestId("workflow-confirm-delete")).toBeTruthy();
    await click(view.getByTestId("workflow-confirm-delete"));
    expect(data().workflows).toHaveLength(0);
    expect(view.getByTestId("workflows-empty-state")).toBeTruthy();
  });
});

describe("CV-85 Item 7: Delete buttons on Sidebar and Project page", () => {
  it("deletes a project from Sidebar and Project page", async () => {
    const { view, data } = withWorkbench(
      <>
        <Sidebar active="project" onNavigate={() => {}} />
        <ProjectView />
      </>,
      createInitialWorkbenchData(),
    );
    expect(view.getByTestId("sidebar-delete-project-prj-1")).toBeTruthy();
    // Two-click ArmedButton on ProjectView
    await click(view.getByTestId("prjDeleteBtn"));
    expect(data().projects.some((p) => p.id === "prj-1")).toBe(true);
    await click(view.getByTestId("prjDeleteBtn"));
    expect(data().projects.some((p) => p.id === "prj-1")).toBe(false);
  });
});

describe("CV-85 Item 8: Zero internal card codes in user-visible UI & polished Studio media tabs", () => {
  it("contains zero 本卡不接 / CV-54 / CV-70 in non-comment component source", () => {
    const hits: string[] = [];
    for (const [file, source] of Object.entries(componentSources)) {
      if (/本卡不接|CV-\d+/.test(stripComments(source))) hits.push(file);
    }
    expect(hits).toEqual([]);
  });

  it("renders all four Studio media stages cleanly without internal banner", async () => {
    for (const mode of ["picture", "video", "audio", "music"] as const) {
      const { view } = withWorkbench(<StudioView />);
      await click(view.getByTestId(`studio-mode-${mode}`));
      expect(document.querySelector('[data-testid="studioModeNotWired"]')).toBeNull();
      const stageId = mode === "picture" ? "studioPictureStage" : mode === "video" ? "studioVideoStage" : mode === "audio" ? "studioAudioStage" : "studioMusicStage";
      expect(view.getByTestId(stageId)).toBeTruthy();
      cleanup();
    }
  });
});

describe("CV-85 Item 9: Studio right-side tabs single active highlight", () => {
  it("highlights strictly one tab across Distribute, Previews, Checks, and Copilot", async () => {
    const { view } = withWorkbench(<StudioView />);
    for (const tab of ["distribute", "previews", "checks", "copilot"] as const) {
      await click(view.getByTestId(`studioTab-${tab}`));
      const tabButtons = Array.from(view.getByTestId("studio-seg-tabs").querySelectorAll('[role="tab"]'));
      const activeButtons = tabButtons.filter((btn) => btn.classList.contains("active"));
      expect(activeButtons).toHaveLength(1);
      expect(activeButtons[0].getAttribute("data-testid")).toBe(`studioTab-${tab}`);
      expect(activeButtons[0].getAttribute("aria-selected")).toBe("true");
    }
    expect(studioCss).toMatch(/\.studio-right-tabs \.seg-tab\.active/);
  });
});

describe("CV-85 Item 10: Persona-Project linkage & AccountFlyout cleanup", () => {
  it("removes Persona selector from AccountFlyout", async () => {
    const { view, dispatch } = withWorkbench(<AccountFlyout />, createInitialWorkbenchData());
    dispatch({ type: "ui/setAccountFlyout", open: true });
    expect(view.getByTestId("accountFlyout")).toBeTruthy();
    expect(document.querySelector('[data-testid="flyoutPersonaSelect"]')).toBeNull();
  });

  it("syncs Persona ↔ Space ↔ Projects bidirectionally from Persona view and Space switcher", async () => {
    const seed = createInitialWorkbenchData();
    // Simulate the mismatched screenshot state: Maya selected while Space is still Editorial Lab.
    seed.activePersonaId = "per-maya";
    seed.activeWorkspaceId = "ws-editorial";
    seed.activeProjectId = "prj-3";

    const { view, data } = withWorkbench(
      <>
        <Sidebar active="persona" onNavigate={() => {}} />
        <PersonaView />
      </>,
      seed,
    );
    const spaceBtn = view.getByTestId("sidebarSpaceBtn");
    const sidebar = view.getByTestId("sidebar");

    // Direction A: click Maya Creates -> Space becomes Maya Space & shows Maya's projects.
    await click(view.getByTestId("personaChip-per-maya"));
    expect(data().activePersonaId).toBe("per-maya");
    expect(data().activeWorkspaceId).toBe("ws-personal");
    expect(spaceBtn.textContent).toContain("Maya Space");
    expect(sidebar.textContent).toContain("Morning Pour & 35mm");
    expect(sidebar.textContent).not.toContain("Q4 Creator Audio Series");

    // Direction A: click Harbor Fiction Desk -> Space becomes Editorial Lab & shows Harbor's projects.
    await click(view.getByTestId("personaChip-per-noir"));
    expect(data().activePersonaId).toBe("per-noir");
    expect(data().activeWorkspaceId).toBe("ws-editorial");
    expect(spaceBtn.textContent).toContain("Editorial Lab");
    expect(sidebar.textContent).toContain("Harbor Noir Ch.4");
    expect(sidebar.textContent).toContain("Q4 Creator Audio Series");
    expect(sidebar.textContent).not.toContain("Morning Pour & 35mm");

    // Direction B: switch Space via bottom-left switcher -> Persona & Projects sync back to Maya.
    await click(spaceBtn);
    await click(view.getByTestId("workspace-switch-ws-personal"));
    expect(data().activeWorkspaceId).toBe("ws-personal");
    expect(data().activePersonaId).toBe("per-maya");
    expect(data().activeProjectId).toBe("prj-1");
    expect(spaceBtn.textContent).toContain("Maya Space");
    expect(sidebar.textContent).toContain("Morning Pour & 35mm");
    expect(sidebar.textContent).not.toContain("Harbor Noir Ch.4");
  });

  it("filters Sidebar projects by activePersonaId and switches activeProjectId on persona change", async () => {
    const { view, data, dispatch } = withWorkbench(<Sidebar active="home" onNavigate={() => {}} />, createInitialWorkbenchData());
    const sidebar = view.getByTestId("sidebar");
    expect(sidebar.textContent).toContain("Morning Pour & 35mm");
    expect(sidebar.textContent).not.toContain("Harbor Noir Ch.4");

    dispatch({ type: "persona/setActive", personaId: "per-noir" });
    expect(data().activeProjectId).toBe("prj-2");
    expect(sidebar.textContent).toContain("Harbor Noir Ch.4");
    expect(sidebar.textContent).not.toContain("Morning Pour & 35mm");

    // Newly created project inherits activePersonaId
    dispatch({ type: "project/create", name: "Noir Episode 5" });
    const created = data().projects.find((p) => p.name === "Noir Episode 5");
    expect(created?.personaId).toBe("per-noir");
  });
});

describe("CV-85 Item 11: Frosted glass sticky topbar vs opaque overlays", () => {
  it("restores translucent frosted blur on .topbar while keeping overlays opaque", () => {
    expect(shellCss).toMatch(/\.topbar\s*\{[^}]*background:\s*rgba\(20,\s*20,\s*20,\s*0\.26\)/);
    expect(shellCss).toMatch(/\.topbar\s*\{[^}]*backdrop-filter:\s*blur\(34px\)/);
    expect(shellCss).toMatch(/--surface-modal:\s*#1a1a1c;/);
    expect(shellCss).toMatch(/\.account-flyout\s*\{[^}]*background:\s*var\(--surface-modal\)/);
    expect(shellCss).toMatch(/dialog\.modal\s*\{[^}]*background:\s*#1a1a1c;/);
    expect(canvasCss).toMatch(/\.canvas-skill-popover\s*\{[^}]*background:\s*var\(--surface-modal\)/);
  });
});
