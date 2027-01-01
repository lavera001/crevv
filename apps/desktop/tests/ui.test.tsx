// Front-end unit tests (AC-DSK-3/4/5). Renders with react-dom/client into
// jsdom — no @testing-library dependency — and mocks the bridge invoke so
// nothing touches a real socket.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, click, flushEffects, render } from "./render-utils";
import { App } from "../src/App";
// CV-48: the sidebar reads the workbench store, so <App/>/<Sidebar/> renders need the provider.
import { SampleWorkbenchProvider } from "./sample-fixture";
import { HomePage } from "../src/components/pages";
import { Sidebar } from "../src/components/Sidebar";
import { Logo } from "../src/components/Logo";
import { NAV_BOTTOM, NAV_GROUPS, HOME_STEPS } from "../src/nav";
import { colors } from "../src/tokens";
import { setInvoke, type BridgeInvoke } from "../src/bridge";

function ok(result: unknown) {
  return { ok: true, result };
}

const idleBridge: BridgeInvoke = async (command) => {
  if (command === "bridge_ping") return ok({ ok: true });
  if (command === "bridge_adapter_status") return ok({ cli: { warm: false }, mcp: { warm: false } });
  return ok({});
};

beforeEach(() => {
  setInvoke(idleBridge);
});

afterEach(() => {
  cleanup();
});

describe("v4 sidebar navigation (AC-DSK-3)", () => {
  it("renders all three groups and their items", () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><App /></SampleWorkbenchProvider>);
    for (const group of NAV_GROUPS) {
      expect(getByTestId(`nav-group-${group.id}`), group.id).toBeTruthy();
      for (const item of group.items) {
        expect(getByTestId(`nav-${item.id}`), item.id).toBeTruthy();
      }
    }
  });

  it("renders the bottom block labels", () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><App /></SampleWorkbenchProvider>);
    expect(getByTestId("nav-projects").textContent).toBe(NAV_BOTTOM.projects);
    expect(getByTestId("nav-workspace").textContent).toBe(NAV_BOTTOM.workspace);
  });

  it("navigates on click to the ported canvas page", async () => {
    const { getByTestId } = render(<SampleWorkbenchProvider><App /></SampleWorkbenchProvider>);
    await click(getByTestId("nav-canvas"));
    expect(getByTestId("page-canvas")).toBeTruthy();
    // Canvas is ported in batch 2a: assert the real stage instead of the
    // T0 empty placeholder that used to occupy this route.
    expect(getByTestId("canvas-stage")).toBeTruthy();
    // Back home.
    await click(getByTestId("nav-home"));
    expect(getByTestId("page-home")).toBeTruthy();
  });
});

describe("Home four steps (AC-DSK-3)", () => {
  it("renders the four ordered steps", () => {
    const { getByTestId } = render(<HomePage />);
    HOME_STEPS.forEach((step, index) => {
      const node = getByTestId(`home-step-${step.id}`);
      expect(node, step.id).toBeTruthy();
      expect(node.textContent).toContain(step.label);
      expect(node.textContent).toContain(String(index + 1));
    });
  });

  it("shows core status from ping and adapter status", async () => {
    const { getByTestId } = render(<HomePage />);
    await flushEffects();
    expect(getByTestId("home-status").textContent).toContain("Local core connected");
  });

  it("warms MCP via ensure, then tools and list_changed (AC-DSK-5 F2)", async () => {
    const calls: string[] = [];
    setInvoke(async (command) => {
      calls.push(command);
      if (command === "bridge_adapter_status") return ok({ cli: { warm: true }, mcp: { warm: true } });
      if (command === "bridge_adapter_mcp_tools") return ok({ output: [{}, {}] });
      return ok({});
    });
    const { getByTestId } = render(<HomePage />);
    await flushEffects();
    expect(calls).toEqual([
      "bridge_ping",
      "bridge_adapter_mcp_ensure",
      "bridge_adapter_status",
      "bridge_adapter_mcp_tools",
      "bridge_adapter_mcp_list_changed",
    ]);
    expect(getByTestId("home-status").textContent).toContain("2 MCP tools");
  });

  it("retries ping while the core is unreachable, then warms MCP (F2 first launch)", async () => {
    const calls: string[] = [];
    let pingAttempts = 0;
    setInvoke(async (command) => {
      calls.push(command);
      if (command === "bridge_ping" && ++pingAttempts <= 2) {
        return { ok: false, code: -32004, message: "raw" };
      }
      if (command === "bridge_adapter_status") return ok({ cli: { warm: true }, mcp: { warm: true } });
      if (command === "bridge_adapter_mcp_tools") return ok({ output: [{}] });
      return ok({});
    });
    const { getByTestId } = render(<HomePage />);
    // Two retries at 500ms each while the spawned core comes up.
    await new Promise((resolve) => setTimeout(resolve, 1400));
    await flushEffects();
    expect(calls).toEqual([
      "bridge_ping",
      "bridge_ping",
      "bridge_ping",
      "bridge_adapter_mcp_ensure",
      "bridge_adapter_status",
      "bridge_adapter_mcp_tools",
      "bridge_adapter_mcp_list_changed",
    ]);
    expect(getByTestId("home-status").textContent).toContain("Local core connected");
  });

  it("maps a bridge failure to its readable Chinese hint", async () => {
    setInvoke(async () => ({ ok: false, code: -32002, message: "raw" }));
    const { getByTestId } = render(<HomePage />);
    await flushEffects();
    expect(getByTestId("home-status").textContent).toContain("MCP session is not ready");
  });
});

describe("v10 visual tokens (AC-DSK-4)", () => {
  it("uses #050505 background and the single #c3fe13 accent", () => {
    expect(colors.bg).toBe("#050505");
    expect(colors.accent).toBe("#c3fe13");
  });

  it("never contains the banned accent #e9fb51 in tokens or components", async () => {
    const files = import.meta.glob("../src/**/*.{ts,tsx}", {
      eager: true,
      query: "?raw",
      import: "default",
    }) as Record<string, string>;
    // Strip comments so the ban statement itself doesn't false-positive.
    for (const [name, source] of Object.entries(files)) {
      const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
      expect(code, name).not.toContain("#e9fb51");
    }
  });

  it("renders the logo canvas at 106px", () => {
    const { getByTestId } = render(<Logo />);
    const canvas = getByTestId("logo") as HTMLCanvasElement;
    expect(canvas.getAttribute("width")).toBe("106");
    expect(canvas.getAttribute("height")).toBe("106");
    expect(canvas.style.width).toBe("106px");
  });

  it("renders the mascot", () => {
    const { getByTestId } = render(<Logo />);
    // Logo exports only the logo; the mascot is rendered by the sidebar.
    const { getByTestId: sidebarIds } = render(<SampleWorkbenchProvider><Sidebar active="home" onNavigate={() => {}} /></SampleWorkbenchProvider>);
    expect(sidebarIds("mascot")).toBeTruthy();
    void getByTestId;
  });

  it("loads no external http(s) resources from src/**", async () => {
    const allowedConstants = new Set([
      "https://nodejs.org",
      "https://bsky.app/settings/app-passwords",
      "https://developer.x.com/en/portal/dashboard",
      "http://127.0.0.1:53682/callback",
      "https://substack.com/publish/post",
      "https://substack.com/notes",
      "https://podcasters.spotify.com/dash/submit",
      "https://creators.spotify.com/",
      "https://podcastsconnect.apple.com/",
    ]);
    const files = import.meta.glob("../src/**/*.{ts,tsx}", {
      eager: true,
      query: "?raw",
      import: "default",
    }) as Record<string, string>;
    const offenders = Object.entries(files).filter(([name, source]) => {
      const matches = source.match(/https?:\/\/[^\s"'`)>]+/g) ?? [];
      if (matches.length === 0) return false;
      if (name === "../src/bridge.ts") {
        return matches.some((url) => !allowedConstants.has(url));
      }
      return true;
    });
    expect(offenders.map(([name]) => name)).toEqual([]);
  });
});
