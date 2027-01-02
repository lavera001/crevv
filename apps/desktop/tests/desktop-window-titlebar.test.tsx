import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import tauriConfig from "../src-tauri/host/tauri.conf.json";
import capabilitiesConfig from "../src-tauri/host/capabilities/default.json";
import { AppWithAuth } from "../src/components/AppWithAuth";
import { persistAuth } from "../src/components/AuthGate";
import { Sidebar } from "../src/components/Sidebar";
import { DialogHost } from "../src/components/dialogs/DialogHost";
import {
  MACOS_TAURI_CLASS,
  MACOS_TITLEBAR_SAFE_HEIGHT,
  desktopDragRegion,
  installDesktopTitlebar,
  isMacOsPlatform,
  isMacTauriDesktop,
  isTauriDesktop,
} from "../src/components/desktopTitlebar";
import { shellCss } from "../src/components/shell.css";
import { PageFrame } from "../src/components/views/shared";
import { SampleWorkbenchProvider } from "./sample-fixture";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
const containers: HTMLElement[] = [];

function mount(node: React.ReactNode): HTMLElement {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  containers.push(container);
  act(() => {
    root.render(node);
  });
  return container;
}

function setPlatform(platform: string, userAgent: string) {
  Object.defineProperty(window.navigator, "platform", {
    configurable: true,
    value: platform,
  });
  Object.defineProperty(window.navigator, "userAgent", {
    configurable: true,
    value: userAgent,
  });
}

function setTauriDesktop(enabled: boolean) {
  if (enabled) {
    window.__TAURI_INTERNALS__ = { invoke: vi.fn().mockResolvedValue({ ok: true }) };
  } else {
    delete window.__TAURI_INTERNALS__;
  }
}

const origPlatformDescriptor = Object.getOwnPropertyDescriptor(Navigator.prototype, "platform");
const origUserAgentDescriptor = Object.getOwnPropertyDescriptor(Navigator.prototype, "userAgent");

beforeEach(() => {
  localStorage.clear();
  document.documentElement.classList.remove(MACOS_TAURI_CLASS);
  setTauriDesktop(false);
  setPlatform("MacIntel", "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)");
});

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop()!;
    act(() => {
      root.unmount();
    });
  }
  while (containers.length > 0) {
    containers.pop()!.remove();
  }
  setTauriDesktop(false);
  document.documentElement.classList.remove(MACOS_TAURI_CLASS);
  if (origPlatformDescriptor) {
    Object.defineProperty(window.navigator, "platform", origPlatformDescriptor);
  }
  if (origUserAgentDescriptor) {
    Object.defineProperty(window.navigator, "userAgent", origUserAgentDescriptor);
  }
  localStorage.clear();
});

describe("desktop window configuration and capabilities", () => {
  it("configures a centered 1440x920 dark overlay window without white background flash", () => {
    const mainWindow = tauriConfig.app.windows[0] as Record<string, unknown>;
    expect(mainWindow.width).toBe(1440);
    expect(mainWindow.height).toBe(920);
    expect(mainWindow.minWidth).toBe(960);
    expect(mainWindow.minHeight).toBe(640);
    expect(mainWindow.center).toBe(true);
    expect(mainWindow.dragDropEnabled).toBe(false);
    expect(mainWindow.titleBarStyle).toBe("Overlay");
    expect(mainWindow.hiddenTitle).toBe(true);
    expect(mainWindow.theme).toBe("Dark");
    expect(mainWindow.backgroundColor).toBe("#050505");
  });

  it("grants only the minimal drag and double-click maximize permissions on the main window", () => {
    expect(capabilitiesConfig.windows).toEqual(["main"]);
    expect([...capabilitiesConfig.permissions].sort()).toEqual([
      "core:event:allow-listen",
      "core:event:allow-unlisten",
      "core:window:allow-internal-toggle-maximize",
      "core:window:allow-minimize",
      "core:window:allow-start-dragging",
    ]);
  });
});

describe("desktop platform detection and root class scoping", () => {
  it("enables macOS overlay titlebar mode only inside a macOS Tauri desktop webview", () => {
    const fakeTauri = { __TAURI_INTERNALS__: { invoke: () => Promise.resolve() } };
    const macNav = { platform: "MacIntel", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0)" };
    const winNav = { platform: "Win32", userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" };
    const linuxNav = { platform: "Linux x86_64", userAgent: "Mozilla/5.0 (X11; Linux x86_64)" };

    expect(isTauriDesktop(null)).toBe(false);
    expect(isTauriDesktop({})).toBe(false);
    expect(isTauriDesktop(fakeTauri)).toBe(true);

    expect(isMacOsPlatform(macNav)).toBe(true);
    expect(isMacOsPlatform(winNav)).toBe(false);
    expect(isMacOsPlatform(linuxNav)).toBe(false);

    expect(isMacTauriDesktop({}, macNav)).toBe(false);
    expect(desktopDragRegion({}, macNav)).toBeUndefined();

    expect(isMacTauriDesktop(fakeTauri, winNav)).toBe(false);
    expect(isMacTauriDesktop(fakeTauri, linuxNav)).toBe(false);
    expect(desktopDragRegion(fakeTauri, winNav)).toBeUndefined();

    expect(isMacTauriDesktop(fakeTauri, macNav)).toBe(true);
    expect(desktopDragRegion(fakeTauri, macNav)).toBe("deep");

    expect(installDesktopTitlebar(document, {}, macNav)).toBe(false);
    expect(document.documentElement.classList.contains(MACOS_TAURI_CLASS)).toBe(false);

    expect(installDesktopTitlebar(document, fakeTauri, macNav)).toBe(true);
    expect(document.documentElement.classList.contains(MACOS_TAURI_CLASS)).toBe(true);

    expect(installDesktopTitlebar(document, fakeTauri, winNav)).toBe(false);
    expect(document.documentElement.classList.contains(MACOS_TAURI_CLASS)).toBe(false);
  });

  it("scopes macOS safe-area CSS strictly under html.is-macos-tauri without changing default layout", () => {
    expect(MACOS_TITLEBAR_SAFE_HEIGHT).toBe(36);
    expect(shellCss).toMatch(/\.sidebar-titlebar-drag,\s*\.desktop-titlebar-drag-overlay\s*\{\s*display:\s*none;/);
    expect(shellCss).toMatch(/html\.is-macos-tauri\s*\{\s*--macos-titlebar-h:\s*36px;/);
    expect(shellCss).toContain("html.is-macos-tauri .sidebar");
    expect(shellCss).toContain("html.is-macos-tauri .sidebar.sidebar-collapsed");
    expect(shellCss).toMatch(/html\.is-macos-tauri\s+\.sidebar-top\s*>\s*\*\s*\{\s*flex-shrink:\s*0;\s*\}/);
    expect(shellCss).toContain("html.is-macos-tauri .auth-gate");
    expect(shellCss).toContain('html.is-macos-tauri [data-testid="app"] > main > :not(.main-area)');
    expect(shellCss).toContain("html.is-macos-tauri .mobile-bar");
  });
});

describe("titlebar safe areas and drag regions in rendered shell", () => {
  it("leaves plain browser signed-out and signed-in shells free of macOS drag strips", () => {
    setTauriDesktop(false);

    const signedOut = mount(<AppWithAuth />);
    expect(document.documentElement.classList.contains(MACOS_TAURI_CLASS)).toBe(false);
    expect(signedOut.querySelector('[data-testid="auth-titlebar-drag"]')).toBeNull();

    const shell = mount(
      <SampleWorkbenchProvider>
        <DialogHost>
          <Sidebar active="home" onNavigate={() => {}} />
          <PageFrame id="home" title="Home" subtitle="Workspace">
            <div>Content</div>
          </PageFrame>
        </DialogHost>
      </SampleWorkbenchProvider>,
    );
    expect(shell.querySelector('[data-testid="sidebar-titlebar-drag"]')).toBeNull();
    expect(shell.querySelector(".brand-bar")?.getAttribute("data-tauri-drag-region")).toBeNull();
    expect(shell.querySelector("header.topbar")?.getAttribute("data-tauri-drag-region")).toBeNull();
    expect(shell.querySelector(".mobile-bar")?.getAttribute("data-tauri-drag-region")).toBeNull();
  });

  it("leaves Windows Tauri desktop shells free of macOS safe-area drag strips", () => {
    setTauriDesktop(true);
    setPlatform("Win32", "Mozilla/5.0 (Windows NT 10.0; Win64; x64)");

    const signedOut = mount(<AppWithAuth />);
    expect(document.documentElement.classList.contains(MACOS_TAURI_CLASS)).toBe(false);
    expect(signedOut.querySelector('[data-testid="auth-titlebar-drag"]')).toBeNull();

    const shell = mount(
      <SampleWorkbenchProvider>
        <DialogHost>
          <Sidebar active="home" onNavigate={() => {}} />
          <PageFrame id="home" title="Home" subtitle="Workspace">
            <div>Content</div>
          </PageFrame>
        </DialogHost>
      </SampleWorkbenchProvider>,
    );
    expect(shell.querySelector('[data-testid="sidebar-titlebar-drag"]')).toBeNull();
    expect(shell.querySelector("header.topbar")?.getAttribute("data-tauri-drag-region")).toBeNull();
  });

  it("renders a deep overlay drag strip and root class on the signed-out gate on macOS Tauri", () => {
    setTauriDesktop(true);
    setPlatform("MacIntel", "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)");

    const view = mount(<AppWithAuth />);
    expect(document.documentElement.classList.contains(MACOS_TAURI_CLASS)).toBe(true);

    const dragStrip = view.querySelector('[data-testid="auth-titlebar-drag"]');
    expect(dragStrip).not.toBeNull();
    expect(dragStrip?.getAttribute("data-tauri-drag-region")).toBe("deep");
    expect(dragStrip?.getAttribute("aria-hidden")).toBe("true");
    expect(view.querySelector('[data-testid="auth-sign-in"]')?.getAttribute("data-tauri-drag-region")).toBeNull();
    expect(view.querySelector('[data-testid="auth-email-input"]')?.getAttribute("data-tauri-drag-region")).toBeNull();
  });

  it("keeps sidebar safe area above the scroll container in both expanded and collapsed states", () => {
    setTauriDesktop(true);
    setPlatform("MacIntel", "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)");

    const view = mount(
      <SampleWorkbenchProvider>
        <DialogHost>
          <Sidebar active="home" onNavigate={() => {}} />
          <PageFrame id="home" title="Home" subtitle="Workspace">
            <div>Content</div>
          </PageFrame>
        </DialogHost>
      </SampleWorkbenchProvider>,
    );

    const sidebar = view.querySelector('[data-testid="sidebar"]')!;
    const sidebarTop = sidebar.querySelector(".sidebar-top")!;
    const dragStrip = sidebar.querySelector('[data-testid="sidebar-titlebar-drag"]')!;
    expect(dragStrip.parentElement).toBe(sidebar);
    expect(sidebar.firstElementChild).toBe(dragStrip);
    expect(sidebarTop.contains(dragStrip)).toBe(false);
    expect(dragStrip.getAttribute("data-tauri-drag-region")).toBe("deep");

    const brandBar = sidebar.querySelector(".brand-bar")!;
    expect(brandBar.getAttribute("data-tauri-drag-region")).toBe("deep");
    expect(sidebar.querySelector(".brand-lockup-btn")?.getAttribute("data-tauri-drag-region")).toBeNull();
    const collapseBtn = view.querySelector('[data-testid="sidebarCollapseBtn"]') as HTMLButtonElement;
    expect(collapseBtn.getAttribute("data-tauri-drag-region")).toBeNull();

    const topbar = view.querySelector("header.topbar")!;
    expect(topbar.getAttribute("data-tauri-drag-region")).toBe("deep");
    expect(view.querySelector('[data-testid="topbarPersonaBtn"]')?.getAttribute("data-tauri-drag-region")).toBeNull();
    expect(view.querySelector('[data-testid="topbarQuickStudioBtn"]')?.getAttribute("data-tauri-drag-region")).toBeNull();
    expect(view.querySelector(".mobile-bar")?.getAttribute("data-tauri-drag-region")).toBe("deep");
    expect(view.querySelector('[data-testid="mobileMenuBtn"]')?.getAttribute("data-tauri-drag-region")).toBeNull();

    act(() => {
      collapseBtn.click();
    });
    expect(sidebar.className).toBe("sidebar sidebar-collapsed");
    expect(sidebar.firstElementChild).toBe(dragStrip);
    expect(sidebarTop.contains(dragStrip)).toBe(false);
  });

  it("syncs macOS titlebar class when signed in through AppWithAuth", () => {
    setTauriDesktop(true);
    setPlatform("MacIntel", "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)");
    persistAuth({
      signedIn: true,
      user: {
        name: "Test Creator",
        email: "",
        plan: "Local workspace",
        initial: "T",
        quotaUsed: 0,
        quotaLimit: 0,
      },
    });

    const view = mount(<AppWithAuth />);
    expect(document.documentElement.classList.contains(MACOS_TAURI_CLASS)).toBe(true);
    expect(view.querySelector('[data-testid="sidebar-titlebar-drag"]')).not.toBeNull();
    expect(view.querySelector("header.topbar")?.getAttribute("data-tauri-drag-region")).toBe("deep");
    expect(view.querySelector('[data-testid="auth-titlebar-drag"]')).toBeNull();
  });
});
