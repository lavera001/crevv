import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, click, render } from "./render-utils";
import { App } from "../src/App";
import { shellCss } from "../src/components/shell.css";
import { canvasCss } from "../src/components/views/canvas.css";
import { projectCss } from "../src/components/views/project.css";
import { homeCss } from "../src/components/views/home.css";
import { campaignsCss } from "../src/components/views/campaigns.css";
import { SampleWorkbenchProvider } from "./sample-fixture";
import { DialogHost } from "../src/components/dialogs/DialogHost";
import { resetLocalSaveForTests } from "../src/components/state/localSave";
import { PluginConfigDialog } from "../src/components/dialogs/pluginConfigDialog";
import { CommunityDialog } from "../src/components/dialogs/communityDialog";
import { AssetDialog } from "../src/components/dialogs/assetDialog";
import { PromoteWorkflowDialog } from "../src/components/dialogs/promoteWorkflowDialog";
import { WorkflowDialog } from "../src/components/dialogs/workflowDialog";
import { CmdkDialog } from "../src/components/dialogs/cmdkDialog";
import { PickerDialog } from "../src/components/dialogs/pickerDialog";
import { CalendarDialog } from "../src/components/dialogs/calendarDialog";
import { WorkspaceDialog } from "../src/components/dialogs/workspaceDialog";
import { NotifyDialog } from "../src/components/dialogs/notifyDialog";
import { AssetDetailDialog } from "../src/components/dialogs/assetDetailDialog";
import { StudioView } from "../src/components/views/studio";
import { ProjectView } from "../src/components/views/project";
import { HomeView } from "../src/components/views/home";
import { setInvoke } from "../src/bridge";

beforeEach(() => {
  localStorage.clear();
  resetLocalSaveForTests();
  setInvoke(async () => ({ ok: true, result: { main: null, backup: null } }));
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe("CV-84 1. Sidebar full-height pinning and seamless surface", () => {
  it("App constrains shell to 100vh with overflow hidden and scrolls only main", () => {
    const view = render(
      <SampleWorkbenchProvider>
        <DialogHost>
          <App />
        </DialogHost>
      </SampleWorkbenchProvider>,
    );
    const app = view.getByTestId("app") as HTMLElement;
    const main = app.querySelector("main") as HTMLElement;
    expect(app.style.height).toBe("100vh");
    expect(app.style.overflow).toBe("hidden");
    expect(main.style.overflowY).toBe("auto");
    expect(main.style.minHeight).toBe("0px");
    expect(main.style.height).toBe("100%");
    expect(main.style.display).toBe("block");
  });

  it("shellCss pins sidebar to 100vh with opaque dark surface token", () => {
    expect(shellCss).toMatch(/--surface-sidebar:\s*#101012;/);
    expect(shellCss).toMatch(/\.sidebar\s*\{[^}]*height:\s*100vh;/);
    expect(shellCss).toMatch(/\.sidebar\s*\{[^}]*background:\s*var\(--surface-sidebar\);/);
  });
});

describe("CV-84 2. Opaque floating panels and popovers", () => {
  it("uses opaque --surface-modal / dark surfaces for AccountFlyout, toasts, and Home popovers", () => {
    expect(shellCss).toMatch(/--surface-modal:\s*#1a1a1c;/);
    expect(shellCss).toMatch(/\.account-flyout\s*\{[^}]*background:\s*var\(--surface-modal\);/);
    expect(shellCss).toMatch(/\.toast\s*\{[^}]*background:\s*var\(--surface-modal\);/);
    expect(homeCss).toMatch(/\.composer-popover\s*\{[^}]*background:\s*var\(--surface-modal\);/);
    expect(homeCss).toMatch(/\.composer-card\s*\{[^}]*background:\s*var\(--surface-modal\);/);
  });

  it("uses opaque surfaces for Canvas Craft panel, skill popover, float toolbar, empty card, HUD pills, rail, and minimap", () => {
    expect(canvasCss).toMatch(/\.node-attached-composer\s*\{[^}]*background:\s*var\(--surface-modal\);/);
    expect(canvasCss).toMatch(/\.canvas-skill-popover\s*\{[^}]*background:\s*var\(--surface-modal\);/);
    expect(canvasCss).toMatch(/\.node-float-toolbar\s*\{[^}]*background:\s*var\(--surface-modal\);/);
    expect(canvasCss).toMatch(/\.canvas-empty-card\s*\{\s*background:\s*var\(--surface-modal\);/);
    expect(canvasCss).toMatch(/\.canvas-hud-pill,\s*\.canvas-minimap\s*\{[^}]*background:\s*#18181a;/);
    expect(canvasCss).toMatch(/\.canvas-tool-rail\s*\{[^}]*background:\s*#18181a;/);
  });
});

describe("CV-84 3. Sticky chat panels and composers", () => {
  it("keeps Project Copilot Chat sticky with internal scrolling and fixed header/input row", () => {
    expect(projectCss).toMatch(/\.project-copilot-panel\s*\{[^}]*position:\s*sticky;/);
    expect(projectCss).toMatch(/\.project-copilot-panel\s*\{[^}]*height:\s*calc\(100vh - 108px\);/);
    expect(projectCss).toMatch(/\.project-copilot-panel\s*\{[^}]*display:\s*flex;\s*flex-direction:\s*column;/);
    expect(projectCss).toMatch(/\.project-copilot-panel > :not\(\.project-copilot-stream\)\s*\{\s*flex-shrink:\s*0;\s*\}/);
    expect(projectCss).toMatch(/\.project-copilot-stream\s*\{[^}]*flex:\s*1 1 auto;\s*min-height:\s*0;\s*overflow-y:\s*auto;/);
    expect(projectCss).toMatch(/\.copilot-input-row\s*\{[^}]*flex-shrink:\s*0;/);

    const view = render(
      <SampleWorkbenchProvider>
        <DialogHost>
          <ProjectView />
        </DialogHost>
      </SampleWorkbenchProvider>,
    );
    const panel = view.getByTestId("project-copilot-panel");
    expect(panel.querySelector(".project-copilot-stream")).toBeTruthy();
    expect(panel.querySelector(".copilot-input-row")?.contains(view.getByTestId("prjCopilotInput"))).toBe(true);
    expect(panel.querySelector(".copilot-input-row")?.contains(view.getByTestId("prjCopilotSendBtn"))).toBe(true);
  });

  it("keeps Home composer sticky at bottom and Campaign list below sticky topbar", () => {
    expect(homeCss).toMatch(/\.composer-card\s*\{[^}]*position:\s*sticky;\s*bottom:\s*16px;/);
    expect(campaignsCss).toMatch(/\.campaign-list\s*\{\s*position:\s*sticky;\s*top:\s*84px;\s*\}/);

    const view = render(
      <SampleWorkbenchProvider>
        <DialogHost>
          <HomeView />
        </DialogHost>
      </SampleWorkbenchProvider>,
    );
    expect(view.getByTestId("composer-card").className).toContain("composer-card");
  });
});

describe("CV-84 4. High-contrast platform icons on lime selected pills", () => {
  it("forces dark ink (#0a0a0a) on .plat-mark and fallback inside lime selected buttons", () => {
    expect(shellCss).toMatch(/\.pill-dark \.plat-mark[^{]*\{[^}]*color:\s*#0a0a0a;/);
    expect(shellCss).toMatch(/\.pill-dark \.plat-mark-fallback[^{]*\{[^}]*color:\s*#0a0a0a;/);
    expect(shellCss).toMatch(/\.mode-pill\.active \.plat-mark[^{]*\{[^}]*color:\s*#0a0a0a;/);
  });

  it("renders SVG platform marks with fill=currentColor inside Studio and Calendar Dialog pills", async () => {
    const studio = render(
      <SampleWorkbenchProvider>
        <DialogHost>
          <StudioView />
        </DialogHost>
      </SampleWorkbenchProvider>,
    );
    await click(studio.getByTestId("studioTab-checks"));
    expect(studio.getByTestId("studioComplianceProfile").className).toContain("select");
    await click(studio.getByTestId("studioTab-distribute"));
    const studioSelected = document.querySelectorAll<HTMLButtonElement>('[data-testid^="studioPlatform-"].pill-dark');
    // User-selected destinations stay visible so Confirm & Publish can open preflight and explain any block.
    expect(studioSelected.length).toBeGreaterThan(0);
    for (const pill of studioSelected) {
      expect(pill.querySelector("svg")).not.toBeNull();
    }
    cleanup();

    const cal = render(
      <SampleWorkbenchProvider>
        <CalendarDialog onClose={() => {}} />
      </SampleWorkbenchProvider>,
    );
    const calSelected = cal.getByTestId("calendar-channels").querySelectorAll<HTMLButtonElement>("button.pill-dark");
    expect(calSelected.length).toBe(0);
  });
});

describe("CV-84 5. Custom dark selects and normalized dialog buttons", () => {
  it("styles select.select with appearance: none, single custom chevron, and soft focus state", () => {
    expect(shellCss).toMatch(/select\.select\s*\{[^}]*appearance:\s*none;/);
    expect(shellCss).toMatch(/select\.select\s*\{[^}]*-webkit-appearance:\s*none;/);
    expect(shellCss).toMatch(/select\.select\s*\{[^}]*background-image:\s*url\("data:image\/svg\+xml,/);
    expect(shellCss).toMatch(/select\.select\s*\{[^}]*padding-right:\s*28px !important;/);
    expect(shellCss).toMatch(/select\.select option\s*\{\s*background:\s*(var\(--surface-modal\)|#1a1a1c);/);
  });

  it("normalizes Configure Plugin selects and footer buttons", () => {
    const view = render(
      <SampleWorkbenchProvider>
        <PluginConfigDialog onClose={() => {}} />
      </SampleWorkbenchProvider>,
    );
    expect(view.getByTestId("plugin-config-key").className).toContain("select");
    expect(view.getByTestId("plugin-config-mode").className).toContain("select");
    expect(view.getByTestId("plugin-ping").className).toBe("pill-btn pill-light pill-sm");
    expect(view.getByTestId("plugin-ping").closest("dialog.modal")).toBeTruthy();
    expect(view.getByTestId("plugin-save").className).toBe("pill-btn pill-dark pill-sm");
    expect(view.getByTestId("plugin-uninstall").className).toBe("pill-btn pill-danger pill-sm");
    expect((view.getByTestId("plugin-save") as HTMLButtonElement).style.background).toBe("");
    const gotoKeys = document.querySelector('[data-testid="plugin-config-goto-keys"]');
    if (gotoKeys) expect(gotoKeys.className).toBe("pill-btn pill-outline pill-sm");
  });

  it("styles .pill-light buttons inside dialogs and dark overlays with visible border, contrasting fill, and hover state", () => {
    expect(shellCss).toMatch(/^\.pill-light \{ background: var\(--btn-light\); color: var\(--ink-strong\); \}/m);
    const scopedRule = shellCss.match(
      /dialog\.modal \.pill-light,\s*\.account-flyout \.pill-light,\s*\.canvas-skill-popover \.pill-light,\s*\.node-float-toolbar \.pill-light,\s*\.node-attached-composer \.pill-light\s*\{([^}]*)\}/,
    );
    expect(scopedRule).toBeTruthy();
    const body = scopedRule![1];
    expect(body).toMatch(/background:\s*#26262a;/);
    expect(body).not.toMatch(/background:\s*#1a1a1c;/i);
    expect(body).toMatch(/border:\s*1px solid rgba\(255,\s*255,\s*255,\s*0\.16\);/);

    const hoverRule = shellCss.match(
      /dialog\.modal \.pill-light:hover,\s*\.account-flyout \.pill-light:hover,\s*\.canvas-skill-popover \.pill-light:hover,\s*\.node-float-toolbar \.pill-light:hover,\s*\.node-attached-composer \.pill-light:hover\s*\{([^}]*)\}/,
    );
    expect(hoverRule).toBeTruthy();
    const hoverBody = hoverRule![1];
    expect(hoverBody).toMatch(/background:\s*#323238;/);
    expect(hoverBody).toMatch(/border-color:\s*rgba\(255,\s*255,\s*255,\s*0\.28\);/);

    const ws = render(
      <SampleWorkbenchProvider>
        <WorkspaceDialog onClose={() => {}} />
      </SampleWorkbenchProvider>,
    );
    expect(ws.getByTestId("createWorkspaceBtn").closest("dialog.modal")).toBeTruthy();
    expect(ws.getByTestId("createWorkspaceBtn").className).toContain("pill-light");
    cleanup();

    const notify = render(
      <SampleWorkbenchProvider>
        <NotifyDialog onClose={() => {}} />
      </SampleWorkbenchProvider>,
    );
    expect(notify.getByTestId("markAllNotifyReadBtn").closest("dialog.modal")).toBeTruthy();
    expect(notify.getByTestId("markAllNotifyReadBtn").className).toContain("pill-light");
    cleanup();

    const cal = render(
      <SampleWorkbenchProvider>
        <CalendarDialog onClose={() => {}} />
      </SampleWorkbenchProvider>,
    );
    expect(cal.getByTestId("calendar-import-studio").closest("dialog.modal")).toBeTruthy();
    expect(cal.getByTestId("calendar-import-studio").className).toContain("pill-light");
    cleanup();

    const detail = render(
      <SampleWorkbenchProvider>
        <AssetDetailDialog onClose={() => {}} />
      </SampleWorkbenchProvider>,
    );
    expect(detail.getByTestId("asset-detail-duplicate").closest("dialog.modal")).toBeTruthy();
    expect(detail.getByTestId("asset-detail-duplicate").className).toContain("pill-light");
    expect(detail.getByTestId("asset-detail-schedule").closest("dialog.modal")).toBeTruthy();
    expect(detail.getByTestId("asset-detail-schedule").className).toContain("pill-light");
  });

  it("normalizes Workflow details, Asset, Promote, Workflow, Cmdk, and Picker dialogs", () => {
    const community = render(
      <SampleWorkbenchProvider>
        <CommunityDialog onClose={() => {}} />
      </SampleWorkbenchProvider>,
    );
    expect(community.getByTestId("community-remix").className).toBe("pill-btn pill-dark pill-sm");
    expect(community.getByTestId("community-fork").className).toBe("pill-btn pill-outline pill-sm");
    expect((community.getByTestId("community-remix") as HTMLButtonElement).style.background).toBe("");
    cleanup();

    const asset = render(
      <SampleWorkbenchProvider>
        <AssetDialog onClose={() => {}} />
      </SampleWorkbenchProvider>,
    );
    expect(asset.getByTestId("asset-type-select").className).toContain("select");
    expect(asset.getByTestId("asset-project").className).toContain("select");
    expect(asset.getByTestId("asset-title-input").className).toBe("input");
    expect(asset.getByTestId("asset-body").className).toBe("textarea");
    expect(asset.getByTestId("asset-create").className).toBe("pill-btn pill-dark pill-sm");
    cleanup();

    const promote = render(
      <SampleWorkbenchProvider>
        <PromoteWorkflowDialog onClose={() => {}} />
      </SampleWorkbenchProvider>,
    );
    expect(promote.getByTestId("promote-submit").className).toBe("pill-btn pill-dark pill-sm");
    expect(promote.getByTestId("promote-cancel").className).toBe("pill-btn pill-outline pill-sm");
    cleanup();

    const wf = render(
      <SampleWorkbenchProvider>
        <WorkflowDialog onClose={() => {}} />
      </SampleWorkbenchProvider>,
    );
    expect(wf.getByTestId("workflow-create").className).toBe("pill-btn pill-dark pill-sm");
    cleanup();

    const cmdk = render(
      <SampleWorkbenchProvider>
        <CmdkDialog onClose={() => {}} />
      </SampleWorkbenchProvider>,
    );
    expect(cmdk.getByTestId("cmdk-query").className).toBe("input");
    expect(document.querySelector('[data-testid^="cmdk-action-"]')?.className).toBe("cmdk-result-btn");
    cleanup();

    render(
      <SampleWorkbenchProvider>
        <PickerDialog onClose={() => {}} />
      </SampleWorkbenchProvider>,
    );
    const firstAsset = document.querySelector('[data-testid="picker-asset-0"]');
    if (firstAsset) expect(firstAsset.className).toBe("picker-asset-btn");
  });

  it("removes all undefined var(--accent) / var(--danger) references from dialogs", () => {
    const files = import.meta.glob("../src/components/dialogs/*.tsx", {
      eager: true,
      query: "?raw",
      import: "default",
    }) as Record<string, string>;
    for (const [name, source] of Object.entries(files)) {
      expect(source, name).not.toContain("var(--accent)");
      expect(source, name).not.toContain("var(--danger)");
    }
  });
});
