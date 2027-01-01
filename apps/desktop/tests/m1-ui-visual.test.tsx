// M1 UI visual batch 1 — prototype DOM/CSS port of the shell + home/project/canvas.
// Covers what the visual port added: SVG wires, the inspector following node
// selection, topbar/sidebar chrome and the contract hooks that moved.
// m1-ui-visual-b2 — studio / library / calendar 默认态移植断言（见文件尾 describe）。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { cleanup, click, render } from "./render-utils";
import { App } from "../src/App";
import { Sidebar } from "../src/components/Sidebar";
import { CanvasView } from "../src/components/views/canvas";
import { HomeView } from "../src/components/views/home";
import { ProjectView } from "../src/components/views/project";
import { StudioView } from "../src/components/views/studio";
import { LibraryView } from "../src/components/views/library";
import { CalendarView } from "../src/components/views/calendar";
import { NAV_BOTTOM } from "../src/nav";
// CV-48: the sidebar reads the workbench store, so direct <App/>/<Sidebar/>
// renders must sit inside the provider (AppWithAuth does this in production).
import { SampleWorkbenchProvider } from "./sample-fixture";
import { addDaysLocalIso, getLocalTodayParts } from "../src/bridge-contract.draft";
import { currentInvoke, setInvoke } from "../src/bridge";
import { resetEnginesCacheForTests } from "../src/lib/engines";

beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(2026, 11, 16, 10, 0, 0)); });
afterEach(() => { vi.useRealTimers();
  cleanup();
});

describe("m1 visual — canvas wires and inspector", () => {
  it("draws one bezier path per mock wire with arrow markers", () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><CanvasView /></SampleWorkbenchProvider>);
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
    const { getByTestId } = render(<SampleWorkbenchProvider><CanvasView /></SampleWorkbenchProvider>);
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
    const { getByTestId } = render(<SampleWorkbenchProvider><CanvasView /></SampleWorkbenchProvider>);
    expect(getByTestId("canvas-node-cn-write").className).toContain("selected");
    expect((getByTestId("canvas-inspector-title") as HTMLInputElement).value).toBe("35mm Morning Essay v1");
    expect(getByTestId("canvas-inspector-target").textContent).toBe("35mm Morning Essay v1");
    // Upstream context walks the wires: Memory → draft.
    expect(getByTestId("canvas-inspector").textContent).toContain("Maya Persona Bible");
    expect(getByTestId("canvas-inspector").textContent).toContain("2 wired node(s)");
  });

  it("moves the inspector to whichever node is clicked", async () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><CanvasView /></SampleWorkbenchProvider>);
    await click(getByTestId("canvas-node-cn-vid"));
    expect(getByTestId("canvas-node-cn-vid").className).toContain("selected");
    expect(getByTestId("canvas-node-cn-write").className).not.toContain("selected");
    expect((getByTestId("canvas-inspector-title") as HTMLInputElement).value).toBe("3-Shot Reel Storyboard");
    expect((getByTestId("canvas-inspector-body") as HTMLTextAreaElement).value).toContain("Ceramic pour");
    expect(document.querySelector(".node-attached-composer")?.textContent).toContain('Craft "3-Shot Reel Storyboard"');
  });

  it("keeps the canvas contract hooks and toggles the inspector", async () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><CanvasView /></SampleWorkbenchProvider>);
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
    const { getByTestId } = render(<SampleWorkbenchProvider><CanvasView /></SampleWorkbenchProvider>);
    const stage = getByTestId("canvas-stage") as HTMLElement;
    expect(stage.style.getPropertyValue("--cv-zoom")).toBe("0.9");
    expect(document.querySelector(".hud-zoom-badge")?.textContent).toBe("90%");
    await click(getByTestId("canvas-tool-rail").parentElement!.querySelector('[aria-label="Zoom in"]')!);
    // CV-51：HUD 步长照原型 :8413-8414 由 0.1 改为 0.15（0.9+0.15=1.05，不补偿 pan）。
    expect(stage.style.getPropertyValue("--cv-zoom")).toBe("1.05");
    expect(document.querySelector(".hud-zoom-badge")?.textContent).toBe("105%");
  });
});

describe("m1 visual — topbar and sidebar chrome", () => {
  it("renders the prototype topbar per page (title, sub, persona pill, + Studio)", () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><App /></SampleWorkbenchProvider>);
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
    const { getByTestId } = render(<SampleWorkbenchProvider><App /></SampleWorkbenchProvider>);
    await click(getByTestId("topbarQuickStudioBtn"));
    expect(getByTestId("page-studio")).toBeTruthy();
  });

  it("project and canvas carry the project badge in the topbar", () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><ProjectView /></SampleWorkbenchProvider>);
    expect(getByTestId("page-project").querySelector(".topbar-project-badge")?.textContent).toContain("Morning Pour & 35mm");
    cleanup();
    const canvas = render(<SampleWorkbenchProvider><CanvasView /></SampleWorkbenchProvider>);
    expect(canvas.getByTestId("page-canvas").querySelector(".view-wrap.canvas-mode")).toBeTruthy();
  });

  it("sidebar keeps every nav testid and the prototype structure", () => {
    const { getByTestId } = render(
      <SampleWorkbenchProvider><Sidebar active="home" onNavigate={() => {}} /></SampleWorkbenchProvider>,
    );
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
    // Filtered by active persona (per-maya owns prj-1 in ws-personal; per-noir owns prj-2).
    expect(document.querySelectorAll(".recent-item").length).toBe(1);
    expect(getByTestId("nav-projects").textContent).toBe(NAV_BOTTOM.projects);
    expect(getByTestId("nav-workspace").textContent).toBe(NAV_BOTTOM.workspace);
    expect(getByTestId("nav-settings").className).toBe("sr-only");
    expect(getByTestId("sidebarSpaceBtn").textContent).toContain("Maya Space");
    expect(getByTestId("sidebarInviteBtn")).toBeTruthy();
    expect(getByTestId("personalAccountBtn").querySelector(".user-avatar-badge")?.textContent).toBe("L");
    expect(getByTestId("notifyBtn").querySelector(".bell-dot")).toBeTruthy();
    expect(document.querySelectorAll('[data-testid^="nav-group-"]').length).toBe(3);
  });

  it("sidebar collapse toggles the prototype collapsed class", async () => {
    const { getByTestId } = render(
      <SampleWorkbenchProvider><Sidebar active="home" onNavigate={() => {}} /></SampleWorkbenchProvider>,
    );
    const btn = getByTestId("sidebar").querySelector(".sidebar-collapse-btn") as HTMLElement;
    await click(btn);
    expect(getByTestId("sidebar").className).toBe("sidebar sidebar-collapsed");
    await click(btn);
    expect(getByTestId("sidebar").className).toBe("sidebar");
  });

  it("marking a recent project as active follows the mock active project", () => {
    const { getByTestId } = render(
      <SampleWorkbenchProvider><Sidebar active="project" onNavigate={() => {}} /></SampleWorkbenchProvider>,
    );
    expect(getByTestId("nav-project").className).toContain("active");
    expect(getByTestId("nav-home").className).not.toContain("active");
  });
});

describe("m1 visual — home and project structure", () => {
  it("home renders the prototype path nodes, chat stream and composer", () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><HomeView /></SampleWorkbenchProvider>);
    for (const step of ["tools", "draft", "destinations", "finalise"]) {
      expect(getByTestId(`home-step-${step}`).className).toContain("home-path-node");
    }
    expect(document.querySelectorAll(".home-path-link").length).toBe(3);
    expect(getByTestId("home-hero").querySelector(".home-hero-title")?.textContent).toBe("Your Publishing Workbench");
    // CV-113 D1: project-linked threads are hidden from the Home thread bar.
    expect(document.querySelectorAll(".thread-chip").length).toBe(0);
    expect(getByTestId("homeNewThreadBtn")).toBeTruthy();
    expect(getByTestId("chat-stream").querySelectorAll(".chat-msg.ai").length).toBe(1);
    expect(getByTestId("composer-input")).toBeTruthy();
    expect(getByTestId("composer-card").querySelector(".seg-tab.active")?.textContent).toContain("Quick Post");
    expect(getByTestId("homePathWorkflowBtn").className).toContain("home-path-linkbtn");
  });

  it("home composer popovers open from their triggers", async () => {
    const prev = currentInvoke();
    resetEnginesCacheForTests();
    setInvoke(async (command) => {
      if (command === "bridge_engine_list") {
        return { ok: true, result: { engines: [{ kind: "cli", engine_id: "cli-crevv", name: "Crevv CLI", installed: true }] } };
      }
      return { ok: true, result: {} };
    });
    try {
      const { getByTestId } = render(<SampleWorkbenchProvider><HomeView /></SampleWorkbenchProvider>);
      await act(async () => { await new Promise<void>((r) => setTimeout(r, 0)); });
      const queryByTestId = (id: string) => document.querySelector(`[data-testid="${id}"]`);
      expect(queryByTestId("homePickLibraryBtn")).toBeNull();
      await click(getByTestId("homePlusMenuBtn"));
      expect(getByTestId("homePickLibraryBtn")).toBeTruthy();
      expect(document.querySelectorAll(".composer-popover").length).toBe(1);
      await click(getByTestId("homeEnginePickerBtn"));
      expect(document.querySelector(".composer-popover.align-right")?.textContent).toContain("Crevv CLI");
    } finally {
      setInvoke(prev);
      resetEnginesCacheForTests();
    }
  });

  it("project renders the head card, bundle grid and copilot", () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><ProjectView /></SampleWorkbenchProvider>);
    expect(getByTestId("project-space-grid").querySelector(".project-head-card")).toBeTruthy();
    expect(getByTestId("project-bundle-grid").querySelectorAll(".card").length).toBe(4);
    expect(getByTestId("project-copilot-panel").querySelector(".project-copilot-stream")?.textContent).toContain("Workbench ready");
    expect(document.querySelectorAll(".prj-milestone").length).toBe(6);
    expect(getByTestId("prjOpenCanvasBtn")).toBeTruthy();
    expect(getByTestId("prjPromoteWfBtn")).toBeTruthy();
    expect(getByTestId("prjQuickScheduleBtn")).toBeTruthy();
  });

  it("fix1 — home composer carries the linked-tool attachment row and the prototype placeholder", () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><HomeView /></SampleWorkbenchProvider>);
    const row = getByTestId("home-attach-row");
    expect(row.textContent).toContain("Crevv Local Workspace MCP");
    expect(row.querySelectorAll(".attach-chip.home-linked-tool").length).toBe(1);
    expect(row.querySelector('button[aria-label="Unlink tool"]')?.textContent).toBe("×");
    // The attachment row sits between the intent bar and the textarea, as in the prototype.
    const card = getByTestId("composer-card");
    const order = Array.from(card.children).map((el) => el.className.split(" ")[0]);
    expect(order.slice(0, 3)).toEqual(["home-intent-bar", "od-cluster", "composer-textarea"]);
    // CV-73 D-1（按选项 A 执行，待 Victoria 裁定）：placeholder 修全为原型完整串，
    // 原断言期望的截断串 `"Draft a quick post idea (e.g. "` 属旧缺陷，同步更新覆盖。
    expect((getByTestId("composer-input") as HTMLTextAreaElement).placeholder).toBe(
      'Draft a quick post idea (e.g. "Share 2 tips on shooting with one 35mm prime on X and RedNote")...',
    );
  });

  it("fix1 — home quick chips and destination footnote follow the prototype default state", () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><HomeView /></SampleWorkbenchProvider>);
    const chips = Array.from(document.querySelectorAll(".home-studio-quick .pill-btn")).map((b) => b.textContent?.trim());
    expect(chips).toEqual(["Draft", "Images", "Video", "Audio"]);
    expect(getByTestId("home-step-destinations").querySelectorAll(".home-path-chips .plat-mark").length).toBe(0);
    expect(getByTestId("home-step-destinations").textContent).toContain("0 chosen · 0 connected");
    expect(getByTestId("home-step-destinations").textContent).toContain("10 more coming soon");
    expect(getByTestId("home-step-finalise").textContent).toContain("2 workflows");
  });

  it("fix1 — project carousel button sits directly under the card title; readiness follows the mock", () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><ProjectView /></SampleWorkbenchProvider>);
    const carousel = Array.from(getByTestId("project-bundle-grid").querySelectorAll(".card")).find((c) => c.textContent?.includes("Image carousel"))!;
    const order = Array.from(carousel.children).map((el) => el.className.split(" ")[0]);
    expect(order).toEqual(["od-row", "pill-btn", "prj-carousel-img"]);
    expect(carousel.textContent).toContain("2 frame(s)");
    expect(document.querySelector(".project-head-card")?.textContent).toContain("5 Canvas nodes · 2 locked");
    expect(document.querySelector(".prj-readiness-label")?.textContent).toContain("3/6 milestones");
  });

  it("fix1 — canvas default state selects the draft node and opens its attached composer with removable lock tags", () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><CanvasView /></SampleWorkbenchProvider>);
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
    const { getByTestId } = render(<SampleWorkbenchProvider><App /></SampleWorkbenchProvider>);
    await click(getByTestId("nav-project"));
    expect(getByTestId("page-project")).toBeTruthy();
    await click(getByTestId("prjOpenCanvasBtn"));
    expect(getByTestId("page-canvas")).toBeTruthy();
  });
});

/// m1-ui-visual-b2 — studio / library / calendar 默认态移植断言。
/// 取值全部来自原型默认态（renderStudio / renderLibrary / renderCalendar），
/// 派生值（habit 条、分发摘要、排期徽章、KPI 计数）与 mock 对齐原型取值。
describe("m1-ui-visual b2 — studio / library / calendar 默认态移植", () => {
  it("studio default state: write pills, habit bar, article stage and distribute panel mirror the prototype", () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><StudioView /></SampleWorkbenchProvider>);
    // 顶部模式条：5 枚 pill、write 激活、picture 计数、层数摘要
    const pills = getByTestId("studio-mode-pills").querySelectorAll("button[data-testid^='studio-mode-']");
    expect(pills.length).toBe(5);
    expect(getByTestId("studio-mode-write").className).toContain("active");
    expect(getByTestId("studio-mode-picture").textContent).toContain("Image (2)");
    // habit 条：Text + photos 命中项目习惯
    const habit = getByTestId("studio-habit-bar").textContent ?? "";
    expect(habit).toContain("Text + photos");
    expect(habit).toContain("Matches this project's usual format.");
    // 左舞台：Article / Essay 激活、层数摘要、字数、生成按钮、Persona 行
    expect(getByTestId("studio-scenario-article").className).toContain("active");
    const page = document.documentElement.textContent ?? "";
    expect(page).toContain("2 layers · 3 ch");
    expect(page).toContain("40 words · 1 min");
    expect(page).toContain("Generate Article / Essay from Scratch");
    expect(page).toContain("Persona: Maya Creates");
    // 右卡：Distribute tab 激活、连接摘要、3 行 Preview only、Coming soon (29)
    const tabs = getByTestId("studio-seg-tabs");
    expect(tabs.querySelector(".seg-tab.active")?.textContent).toBe("Distribute");
    expect(page).toContain("0 connected · 10 coming soon");
    expect(page).not.toContain("Local note only · unverified");
    expect(page).not.toContain("ready to connect");
    expect(page).toContain("Coming soon (10)");
    expect(page).toContain("Manual approval");
  });

  it("library default state: mode counts, category tabs, schedule badges and card faces mirror the prototype", () => {
    render(<SampleWorkbenchProvider><LibraryView /></SampleWorkbenchProvider>);
    expect(document.querySelector('[data-testid="lib-mode-card"]')?.textContent).toContain("Assets (8)");
    expect(document.querySelector('[data-testid="lib-mode-card"]')?.textContent).toContain("Workflow & adapter setups (5)");
    const toolbar = document.querySelector('[data-testid="lib-toolbar"]')?.textContent ?? "";
    expect(toolbar).toContain("All (8)");
    expect(toolbar).toContain("Draft (1)");
    expect(toolbar).toContain("Image (4)");
    expect(toolbar).toContain("Video (1)");
    expect(toolbar).toContain("Audio (1)");
    expect(toolbar).toContain("Music (1)");
    // 8 张卡与排期徽章由日历事件推导
    const grid = document.querySelector('[data-testid="libCardsGrid"]');
    expect(grid?.querySelectorAll('[data-testid^="lib-card-"]').length).toBe(8);
    expect(document.querySelector('[data-testid="lib-card-0"]')?.textContent).toContain("Scheduled · Today, 09:30");
    const today = getLocalTodayParts().todayIso;
    const twoDaysAgo = addDaysLocalIso(today, -2);
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const twoDaysAgoLabel = `${months[Number(twoDaysAgo.slice(5, 7)) - 1]} ${Number(twoDaysAgo.slice(8, 10))}`;
    expect(document.querySelector('[data-testid="lib-card-4"]')?.textContent).toContain(`Published · ${twoDaysAgoLabel}`);
    expect(document.querySelector('[data-testid="lib-card-3"]')?.textContent).toContain("Not scheduled");
    // 卡面：视频时长徽章 / 写作字数 / 语音预设 / 乐谱 stem
    expect(document.querySelector('[data-testid="lib-card-2"]')?.textContent).toContain("0:28");
    expect(document.querySelector('[data-testid="lib-card-5"]')?.textContent).toContain("24w · 1m read");
    expect(document.querySelector('[data-testid="lib-card-6"]')?.textContent).toContain("Warm Studio Host");
    expect(document.querySelector('[data-testid="lib-card-6"]')?.textContent).toContain("0:45");
    expect(document.querySelector('[data-testid="lib-card-7"]')?.textContent).toContain("Score Stem");
    expect(document.querySelector('[data-testid="lib-card-7"]')?.textContent).toContain("1:18");
  });

  it("calendar default state: plan strip, KPI counts, December grid with today badge and event chips mirror the prototype", () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><CalendarView /></SampleWorkbenchProvider>);
    // 计划条：两条 campaign、slot 汇总与渠道确认
    const plans = document.querySelector('[data-testid="cal-plan-strip"]')?.textContent ?? "";
    expect(plans).toContain("Autumn 35mm Essay Run");
    const today = getLocalTodayParts().todayIso;
    const planStart = addDaysLocalIso(today, 1);
    const planEnd = addDaysLocalIso(planStart, 14);
    expect(plans).toContain(`90 items · ${planStart} → ${planEnd} · 0/3 channels`);
    expect(plans).toContain("no slots written");
    expect(plans).toContain("Harbor Noir Ch.5 Teaser Week");
    // KPI：2 scheduled / 1 published / 1 draft
    const kpiBtns = document.querySelectorAll('[data-testid="cal-kpi-strip"] .cal-kpi-btn');
    expect(kpiBtns.length).toBe(3);
    expect(kpiBtns[0].textContent).toContain("Scheduled Queue");
    expect(kpiBtns[0].textContent).toContain("Upcoming");
    expect(kpiBtns[1].textContent).toContain("Published Live");
    expect(kpiBtns[1].textContent).toContain("Analytics Synced");
    expect(kpiBtns[2].textContent).toContain("Draft Slots");
    // 月份头与网格：当前本地月份、前导 muted 格 + 当月天数
    const { year, month } = getLocalTodayParts();
    const monthNames = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    const firstDay = new Date(year, month, 1).getDay();
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    expect(document.querySelector('[data-testid="cal-month-label"]')?.textContent).toBe(`${monthNames[month]} ${year}`);
    const grid = document.querySelector('[data-testid="cal-month-grid"]');
    expect(grid?.querySelectorAll(".cal-cell").length).toBe(firstDay + daysInMonth);
    expect(grid?.querySelectorAll(".cal-cell.muted").length).toBe(firstDay);
    expect(grid?.querySelector(".cal-today-badge")?.textContent).toBe("Today");
    // 事件 chips：ev-1 排期态（时间 + 2 平台标 + Publish），ev-3 已发布显示 Live
    const ev1 = getByTestId("cal-event-1");
    expect(ev1.textContent).toContain("09:30");
    expect(ev1.querySelectorAll(".plat-mark").length).toBe(2);
    expect(getByTestId("cal-event-1-publish").textContent).toContain("Publish");
    expect(getByTestId("cal-event-3").textContent).toContain("Live");
  });

  it("fix1 (B2-F2) — failed library media falls back to the prototype img-missing / media-missing structure", async () => {
    render(<SampleWorkbenchProvider><LibraryView /></SampleWorkbenchProvider>);
    const img = document.querySelector('[data-testid="lib-card-0"] img');
    expect(img).toBeTruthy();
    expect(img!.className).not.toContain("img-missing");
    expect(img!.closest(".lib-media-box")?.className).not.toContain("media-missing");
    // 原型脚本行为：error → img.img-missing（display:none）+ 宿主 .media-missing
    await act(async () => {
      img!.dispatchEvent(new Event("error"));
    });
    expect(img!.className).toContain("img-missing");
    const host = img!.closest(".lib-media-box")?.className ?? "";
    expect(host).toContain("media-missing");
  });
});
