// M1 UI visual batch 1 — prototype DOM/CSS port of the shell + home/project/canvas.
// Covers what the visual port added: SVG wires, the inspector following node
// selection, topbar/sidebar chrome and the contract hooks that moved.
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, click, render } from "./render-utils";
import { App } from "../src/App";
import { Sidebar } from "../src/components/Sidebar";
import { CanvasView } from "../src/components/views/canvas";
import { HomeView } from "../src/components/views/home";
import { ProjectView } from "../src/components/views/project";
import { NAV_BOTTOM } from "../src/nav";

afterEach(() => {
  cleanup();
});

describe("m1 visual — canvas wires and inspector", () => {
  it("draws one bezier path per mock wire with arrow markers", () => {
    const { getByTestId } = render(<CanvasView />);
    const svg = getByTestId("canvas-wires");
    const paths = svg.querySelectorAll("path.wire-line");
    expect(paths.length).toBe(4);
    paths.forEach((p) => expect(p.getAttribute("d")?.startsWith("M ")).toBe(true));
    expect(svg.querySelector("marker#wireArrowSky")).toBeTruthy();
    expect(svg.querySelector("marker#wireArrowGreen")).toBeTruthy();
    // Memory → draft is a dashed "Bible lock" wire; the rest are solid.
    expect(document.querySelector('[data-testid="canvas-wire-w-1"] .wire-line')?.getAttribute("stroke-dasharray")).toBe("4 5");
    expect(document.querySelector('[data-testid="canvas-wire-w-2"] .wire-line')?.getAttribute("stroke-dasharray")).toBeNull();
  });

  it("shows the frame, ports and every mock node", () => {
    const { getByTestId } = render(<CanvasView />);
    expect(document.querySelectorAll(".canvas-frame").length).toBe(1);
    expect(getByTestId("canvas-node-cn-mem")).toBeTruthy();
    expect(getByTestId("canvas-node-cn-write")).toBeTruthy();
    expect(getByTestId("canvas-node-cn-pic")).toBeTruthy();
    expect(getByTestId("canvas-node-cn-vid")).toBeTruthy();
    expect(getByTestId("canvas-node-cn-mus")).toBeTruthy();
    expect(document.querySelectorAll(".node-port.in").length).toBe(5);
    expect(document.querySelectorAll(".node-port.out").length).toBe(5);
  });

  it("starts with the mock-selected node in the inspector", () => {
    const { getByTestId } = render(<CanvasView />);
    expect(getByTestId("canvas-node-cn-write").className).toContain("selected");
    expect((getByTestId("canvas-inspector-title") as HTMLInputElement).value).toBe("35mm Morning Essay v1");
    expect(getByTestId("canvas-inspector-target").textContent).toBe("35mm Morning Essay v1");
    // Upstream context walks the wires: Memory → draft.
    expect(getByTestId("canvas-inspector").textContent).toContain("Maya Persona Bible");
    expect(getByTestId("canvas-inspector").textContent).toContain("2 wired node(s)");
  });

  it("moves the inspector to whichever node is clicked", async () => {
    const { getByTestId } = render(<CanvasView />);
    await click(getByTestId("canvas-node-cn-vid"));
    expect(getByTestId("canvas-node-cn-vid").className).toContain("selected");
    expect(getByTestId("canvas-node-cn-write").className).not.toContain("selected");
    expect((getByTestId("canvas-inspector-title") as HTMLInputElement).value).toBe("3-Shot Reel Storyboard");
    expect((getByTestId("canvas-inspector-body") as HTMLTextAreaElement).value).toContain("Ceramic pour");
    expect(document.querySelector(".node-attached-composer")?.textContent).toContain('Craft "3-Shot Reel Storyboard"');
  });

  it("keeps the canvas contract hooks and toggles the inspector", async () => {
    const { getByTestId } = render(<CanvasView />);
    const queryByTestId = (id: string) => document.querySelector(`[data-testid="${id}"]`);
    expect(getByTestId("page-canvas")).toBeTruthy();
    expect(getByTestId("canvas-stage")).toBeTruthy();
    expect(getByTestId("canvas-hud")).toBeTruthy();
    expect(getByTestId("canvas-tool-rail")).toBeTruthy();
    for (let i = 0; i < 10; i += 1) expect(getByTestId(`canvas-tool-${i}`)).toBeTruthy();
    expect(getByTestId("canvas-minimap")).toBeTruthy();
    expect(getByTestId("canvasDropLibBtn")).toBeTruthy();
    await click(getByTestId("canvasToggleInspBtn"));
    expect(queryByTestId("canvas-inspector")).toBeNull();
    await click(getByTestId("canvasToggleInspBtn"));
    expect(getByTestId("canvas-inspector")).toBeTruthy();
  });

  it("zoom controls update the world transform variables", async () => {
    const { getByTestId } = render(<CanvasView />);
    const stage = getByTestId("canvas-stage") as HTMLElement;
    expect(stage.style.getPropertyValue("--cv-zoom")).toBe("0.9");
    expect(document.querySelector(".hud-zoom-badge")?.textContent).toBe("90%");
    await click(getByTestId("canvas-tool-rail").parentElement!.querySelector('[aria-label="Zoom in"]')!);
    expect(stage.style.getPropertyValue("--cv-zoom")).toBe("1");
    expect(document.querySelector(".hud-zoom-badge")?.textContent).toBe("100%");
  });
});

describe("m1 visual — topbar and sidebar chrome", () => {
  it("renders the prototype topbar per page (title, sub, persona pill, + Studio)", () => {
    const { getByTestId } = render(<App />);
    expect(getByTestId("page-home").querySelector("header.topbar")).toBeTruthy();
    expect(getByTestId("page-title").textContent).toBe("Home");
    expect(getByTestId("page-subtitle").textContent).toContain("Connect your tools");
    // fix1 B1-F6: mock persona name now matches the prototype default state.
    expect(getByTestId("topbarPersonaBtn").textContent).toContain("Maya Creates");
    expect(getByTestId("topbarPersonaBtn").querySelector(".persona-chip-dot")?.textContent).toBe("M");
    expect(getByTestId("topbarQuickStudioBtn").textContent).toBe("+ Studio");
    expect(getByTestId("page-home").querySelector("main.view-wrap")).toBeTruthy();
  });

  it("+ Studio in the topbar navigates to the studio page", async () => {
    const { getByTestId } = render(<App />);
    await click(getByTestId("topbarQuickStudioBtn"));
    expect(getByTestId("page-studio")).toBeTruthy();
  });

  it("project and canvas carry the project badge in the topbar", () => {
    const { getByTestId } = render(<ProjectView />);
    expect(getByTestId("page-project").querySelector(".topbar-project-badge")?.textContent).toContain("Morning Pour & 35mm");
    cleanup();
    const canvas = render(<CanvasView />);
    expect(canvas.getByTestId("page-canvas").querySelector(".view-wrap.canvas-mode")).toBeTruthy();
  });

  it("sidebar keeps every nav testid and the prototype structure", () => {
    const { getByTestId } = render(<Sidebar active="home" onNavigate={() => {}} />);
    expect(getByTestId("sidebar").className).toBe("sidebar");
    expect(getByTestId("sidebar").querySelector("canvas.brand-lockup")).toBeTruthy();
    expect(getByTestId("mascot").className).toBe("brand-mascot");
    expect(getByTestId("openCmdkBtn").textContent).toContain("Quick jump");
    expect(getByTestId("openCmdkBtn").querySelector(".kbd-chip")?.textContent).toBe("⌘K");
    for (const id of ["home", "canvas", "studio", "library", "calendar", "campaigns", "persona", "workflows", "community", "plugins"]) {
      expect(getByTestId(`nav-${id}`).className).toContain("nav-item");
    }
    expect(getByTestId("nav-studio").querySelector(".nav-pill-count")?.textContent).toBe("Draft");
    // fix1 B1-F6: the mock calendar now carries two scheduled events (prototype default).
    expect(getByTestId("nav-calendar").querySelector(".nav-pill-count")?.textContent).toBe("2");
    expect(getByTestId("nav-project").className).toContain("recent-item");
    expect(getByTestId("nav-project").textContent).toContain("Morning Pour & 35mm");
    expect(document.querySelectorAll(".recent-item").length).toBe(2);
    expect(getByTestId("nav-projects").textContent).toBe(NAV_BOTTOM.projects);
    expect(getByTestId("nav-workspace").textContent).toBe(NAV_BOTTOM.workspace);
    expect(getByTestId("nav-settings").className).toBe("sr-only");
    expect(getByTestId("sidebarSpaceBtn").textContent).toContain("Maya Space");
    expect(getByTestId("sidebarInviteBtn")).toBeTruthy();
    expect(getByTestId("flyoutProfileBtn").querySelector(".user-avatar-badge")?.textContent).toBe("M");
    expect(getByTestId("notifyBtn").querySelector(".bell-dot")).toBeTruthy();
    expect(document.querySelectorAll('[data-testid^="nav-group-"]').length).toBe(3);
  });

  it("sidebar collapse toggles the prototype collapsed class", async () => {
    const { getByTestId } = render(<Sidebar active="home" onNavigate={() => {}} />);
    const btn = getByTestId("sidebar").querySelector(".sidebar-collapse-btn") as HTMLElement;
    await click(btn);
    expect(getByTestId("sidebar").className).toBe("sidebar sidebar-collapsed");
    await click(btn);
    expect(getByTestId("sidebar").className).toBe("sidebar");
  });

  it("marking a recent project as active follows the mock active project", () => {
    const { getByTestId } = render(<Sidebar active="project" onNavigate={() => {}} />);
    expect(getByTestId("nav-project").className).toContain("active");
    expect(getByTestId("nav-home").className).not.toContain("active");
  });
});

describe("m1 visual — home and project structure", () => {
  it("home renders the prototype path nodes, chat stream and composer", () => {
    const { getByTestId } = render(<HomeView />);
    for (const step of ["tools", "draft", "destinations", "finalise"]) {
      expect(getByTestId(`home-step-${step}`).className).toContain("home-path-node");
    }
    expect(document.querySelectorAll(".home-path-link").length).toBe(3);
    expect(getByTestId("home-hero").querySelector(".home-hero-title")?.textContent).toBe("Your Publishing Workbench");
    expect(getByTestId("home-thread-active").textContent).toContain("Morning Pour & 35mm");
    expect(getByTestId("chat-stream").querySelectorAll(".chat-msg.ai").length).toBe(1);
    expect(getByTestId("composer-input")).toBeTruthy();
    expect(getByTestId("composer-card").querySelector(".seg-tab.active")?.textContent).toContain("Quick Post");
    expect(getByTestId("homePathWorkflowBtn").className).toContain("home-path-linkbtn");
  });

  it("home composer popovers open from their triggers", async () => {
    const { getByTestId } = render(<HomeView />);
    const queryByTestId = (id: string) => document.querySelector(`[data-testid="${id}"]`);
    expect(queryByTestId("homePickLibraryBtn")).toBeNull();
    await click(getByTestId("homePlusMenuBtn"));
    expect(getByTestId("homePickLibraryBtn")).toBeTruthy();
    expect(document.querySelectorAll(".composer-popover").length).toBe(1);
    await click(getByTestId("homeEnginePickerBtn"));
    expect(document.querySelector(".composer-popover.align-right")?.textContent).toContain("Crevv CLI");
  });

  it("project renders the head card, bundle grid and copilot", () => {
    const { getByTestId } = render(<ProjectView />);
    expect(getByTestId("project-space-grid").querySelector(".project-head-card")).toBeTruthy();
    expect(getByTestId("project-bundle-grid").querySelectorAll(".card").length).toBe(4);
    expect(getByTestId("project-copilot-panel").querySelector(".project-copilot-stream")?.textContent).toContain("Workbench ready");
    expect(document.querySelectorAll(".prj-milestone").length).toBe(6);
    expect(getByTestId("prjOpenCanvasBtn")).toBeTruthy();
    expect(getByTestId("prjPromoteWfBtn")).toBeTruthy();
    expect(getByTestId("prjQuickScheduleBtn")).toBeTruthy();
  });

  it("fix1 — home composer carries the linked-tool attachment row and the prototype placeholder", () => {
    const { getByTestId } = render(<HomeView />);
    const row = getByTestId("home-attach-row");
    expect(row.textContent).toContain("Crevv Local Workspace MCP");
    expect(row.querySelectorAll(".attach-chip.home-linked-tool").length).toBe(1);
    expect(row.querySelector('button[aria-label="Unlink tool"]')?.textContent).toBe("×");
    // The attachment row sits between the intent bar and the textarea, as in the prototype.
    const card = getByTestId("composer-card");
    const order = Array.from(card.children).map((el) => el.className.split(" ")[0]);
    expect(order.slice(0, 3)).toEqual(["home-intent-bar", "od-cluster", "composer-textarea"]);
    expect((getByTestId("composer-input") as HTMLTextAreaElement).placeholder).toBe("Draft a quick post idea (e.g. ");
  });

  it("fix1 — home quick chips and destination footnote follow the prototype default state", () => {
    const { getByTestId } = render(<HomeView />);
    const chips = Array.from(document.querySelectorAll(".home-studio-quick .pill-btn")).map((b) => b.textContent?.trim());
    expect(chips).toEqual(["Draft", "Images", "Video", "Audio"]);
    expect(getByTestId("home-step-destinations").querySelectorAll(".home-path-chips .plat-mark").length).toBe(3);
    expect(getByTestId("home-step-destinations").textContent).toContain("3 chosen · 8 connected");
    expect(getByTestId("home-step-destinations").textContent).toContain("29 more coming soon");
    expect(getByTestId("home-step-finalise").textContent).toContain("2 workflows");
  });

  it("fix1 — project carousel button sits directly under the card title; readiness follows the mock", () => {
    const { getByTestId } = render(<ProjectView />);
    const carousel = Array.from(getByTestId("project-bundle-grid").querySelectorAll(".card")).find((c) => c.textContent?.includes("Image carousel"))!;
    const order = Array.from(carousel.children).map((el) => el.className.split(" ")[0]);
    expect(order).toEqual(["od-row", "pill-btn", "prj-carousel-img"]);
    expect(carousel.textContent).toContain("2 frame(s)");
    expect(document.querySelector(".project-head-card")?.textContent).toContain("5 Canvas nodes · 2 locked");
    expect(document.querySelector(".prj-readiness-label")?.textContent).toContain("3/6 milestones");
  });

  it("fix1 — canvas default state selects the draft node and opens its attached composer with removable lock tags", () => {
    const { getByTestId } = render(<CanvasView />);
    expect(getByTestId("canvas-node-cn-write").className).toContain("selected");
    const composer = document.querySelector(".node-attached-composer")!;
    expect(composer.textContent).toContain('Craft "35mm Morning Essay v1"');
    expect(composer.querySelectorAll(".node-preset-pill").length).toBe(3);
    expect(composer.querySelector(".composer-prompt")).toBeTruthy();
    expect(composer.textContent).toContain("Upload");
    expect(composer.textContent).toContain("+ Lib");
    expect(composer.textContent).toContain("Refine");
    const pills = document.querySelectorAll('[data-testid="canvas-lock-pill"]');
    expect(pills.length).toBe(1);
    expect(pills[0].textContent).toContain("Storyline Arc");
    expect(pills[0].querySelector('button[aria-label="Remove lock"]')?.textContent).toBe("×");
  });

  it("project page buttons navigate inside the frozen shell", async () => {
    const { getByTestId } = render(<App />);
    await click(getByTestId("nav-project"));
    expect(getByTestId("page-project")).toBeTruthy();
    await click(getByTestId("prjOpenCanvasBtn"));
    expect(getByTestId("page-canvas")).toBeTruthy();
  });
});
