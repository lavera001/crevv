import { afterEach, describe, expect, it } from "vitest";
import { act } from "react";
import { setInvoke, type BridgeResult, type CliScanRow, type EngineListRow } from "../src/bridge";
import { resetCliTestStatesForTests, resetEnginesCacheForTests } from "../src/lib/engines";
import { createInitialWorkbenchData } from "../src/components/state/initial";
import { WorkbenchProvider } from "../src/components/state/WorkbenchProvider";
import { HomeView } from "../src/components/views/home";
import { SettingsView } from "../src/components/views/settings";
import { cleanup, render } from "./render-utils";

const CLI_ROWS: EngineListRow[] = [
  { kind: "cli", engine_id: "cli-pi", cli_id: "pi", name: "Pi", installed: true, active: true },
  { kind: "cli", engine_id: "cli-antigravity", cli_id: "antigravity", name: "Antigravity", installed: true, active: false },
  { kind: "cli", engine_id: "cli-opencode", cli_id: "opencode", name: "OpenCode", installed: true, active: false },
];

const API_ROWS: EngineListRow[] = [
  { kind: "api", engine_id: "byok-openai", name: "OpenAI", model: "gpt-4o", key_configured: true, active: false },
  { kind: "api", engine_id: "byok-anthropic", name: "Anthropic", model: "claude-sonnet-4", key_configured: false, active: false },
];

const flush = () => act(async () => { await new Promise<void>((r) => setTimeout(r, 20)); });

function cliOptionEls(view: ReturnType<typeof render>, ids: string[]) {
  return ids.map((id) => view.getByTestId(`homeEngineOption-${id}`));
}

afterEach(() => {
  cleanup();
  resetEnginesCacheForTests();
  resetCliTestStatesForTests();
  setInvoke(async () => { throw new Error("bridge not mocked"); });
});

describe("Home engine selector active highlight", () => {
  it("highlights only the single selected CLI row and never renders 'default' on CLI rows", async () => {
    let activeId = "cli-pi";
    setInvoke(async (command, args) => {
      if (command === "bridge_engine_list") {
        return {
          ok: true,
          result: {
            engines: CLI_ROWS.map((row) => ({ ...row, active: row.engine_id === activeId })),
          },
        } satisfies BridgeResult;
      }
      if (command === "bridge_engine_set_active") {
        const params = (args as { params?: { engine_id?: string } } | undefined)?.params;
        if (params?.engine_id) activeId = params.engine_id;
        return { ok: true, result: { active_engine_id: activeId } } satisfies BridgeResult;
      }
      return { ok: true, result: {} } satisfies BridgeResult;
    });

    const data = createInitialWorkbenchData();
    data.homeEngineId = "cli-pi";
    const view = render(
      <WorkbenchProvider initialData={data}>
        <HomeView />
      </WorkbenchProvider>,
    );
    await flush();

    await act(async () => {
      view.getByTestId("homeEnginePickerBtn").click();
    });

    const ids = CLI_ROWS.map((r) => r.engine_id);
    const rows = cliOptionEls(view, ids);

    const activeRows = rows.filter((el) => el.classList.contains("active"));
    expect(activeRows).toHaveLength(1);
    expect(activeRows[0]?.dataset.testid).toBe("homeEngineOption-cli-pi");

    for (const el of rows) {
      expect(el.textContent?.toLowerCase()).not.toContain("default");
    }

    const unselected = rows.filter((el) => el.dataset.testid !== "homeEngineOption-cli-pi");
    expect(unselected).toHaveLength(2);
    for (const el of unselected) {
      expect(el.querySelector(".badge-sky")).toBeNull();
      expect(el.querySelector(".badge-active")).toBeNull();
      expect(el.querySelector(".badge-neutral")).not.toBeNull();
    }

    const highlightedBadges = rows.flatMap((el) => Array.from(el.querySelectorAll(".badge-sky, .badge-active")));
    expect(highlightedBadges.length).toBeLessThanOrEqual(1);

    await act(async () => {
      view.getByTestId("homeEngineOption-cli-antigravity").click();
    });
    await flush();

    await act(async () => {
      view.getByTestId("homeEnginePickerBtn").click();
    });

    const rowsAfter = cliOptionEls(view, ids);
    const activeAfter = rowsAfter.filter((el) => el.classList.contains("active"));
    expect(activeAfter).toHaveLength(1);
    expect(activeAfter[0]?.dataset.testid).toBe("homeEngineOption-cli-antigravity");

    for (const el of rowsAfter.filter((r) => r.dataset.testid !== "homeEngineOption-cli-antigravity")) {
      expect(el.querySelector(".badge-sky")).toBeNull();
      expect(el.querySelector(".badge-active")).toBeNull();
    }
    expect(rowsAfter.flatMap((el) => Array.from(el.querySelectorAll(".badge-sky, .badge-active"))).length).toBeLessThanOrEqual(1);
    expect(rowsAfter.filter((el) => el.textContent?.toLowerCase().includes("default"))).toHaveLength(0);
  });

  it("applies the same single-active badge rule to API engine rows and preserves explicit CLI model names", async () => {
    const cliWithModel: EngineListRow[] = [
      { kind: "cli", engine_id: "cli-pi", cli_id: "pi", name: "Pi", model: "CLI default", installed: true, active: false },
      { kind: "cli", engine_id: "cli-antigravity", cli_id: "antigravity", name: "Antigravity", model: "gemini-2.5-pro", installed: true, active: false },
      { kind: "cli", engine_id: "cli-opencode", cli_id: "opencode", name: "OpenCode", model: "default", installed: true, active: false },
    ];
    setInvoke(async (command) => {
      if (command === "bridge_engine_list") {
        return {
          ok: true,
          result: { engines: [...cliWithModel, ...API_ROWS] },
        } satisfies BridgeResult;
      }
      return { ok: true, result: {} } satisfies BridgeResult;
    });

    const data = createInitialWorkbenchData();
    data.homeEngineId = "byok-openai";
    const view = render(
      <WorkbenchProvider initialData={data}>
        <HomeView />
      </WorkbenchProvider>,
    );
    await flush();

    await act(async () => {
      view.getByTestId("homeEnginePickerBtn").click();
    });

    const piEl = view.getByTestId("homeEngineOption-cli-pi");
    const agyEl = view.getByTestId("homeEngineOption-cli-antigravity");
    const openCodeEl = view.getByTestId("homeEngineOption-cli-opencode");
    expect(piEl.textContent?.toLowerCase()).not.toContain("default");
    expect(openCodeEl.textContent?.toLowerCase()).not.toContain("default");
    expect(agyEl.textContent).toContain("gemini-2.5-pro");
    expect(agyEl.querySelector(".badge-active")).toBeNull();
    expect(agyEl.querySelector(".badge-sky")).toBeNull();

    const openaiEl = view.getByTestId("homeEngineOption-byok-openai");
    const anthropicEl = view.getByTestId("homeEngineOption-byok-anthropic");
    expect(openaiEl.classList.contains("active")).toBe(true);
    expect(openaiEl.querySelector(".badge-active")).not.toBeNull();
    expect(anthropicEl.classList.contains("active")).toBe(false);
    expect(anthropicEl.querySelector(".badge-active")).toBeNull();
    expect(anthropicEl.querySelector(".badge-neutral")).not.toBeNull();
  });
});

describe("Settings Local CLI selector active highlight", () => {
  it("keeps unselected installed CLI summary rows neutral without 'default' or badge-active", async () => {
    const scanRows: CliScanRow[] = [
      {
        cli_id: "pi",
        name: "Pi",
        commands: ["pi"],
        group: "agent",
        org: "Inflection chat CLI",
        install_hint: "Install Pi",
        status: "installed",
        path: "/opt/local/bin/pi",
        source: "path",
        saved: true,
        engine_id: "cli-pi",
        reason: null,
        version: "1.1.0",
        supported: true,
        builtin_models: ["claude-sonnet-4-5"],
        active: false,
        model: null,
        custom_args: [],
      },
      {
        cli_id: "antigravity",
        name: "Antigravity",
        commands: ["antigravity", "agy"],
        group: "agent",
        org: "Google Antigravity",
        install_hint: "Install Antigravity",
        status: "installed",
        path: "/opt/local/bin/agy",
        source: "path",
        saved: true,
        engine_id: "cli-antigravity",
        reason: null,
        version: "1.6.5",
        supported: true,
        builtin_models: ["gemini-2.5-pro"],
        active: true,
        model: "gemini-2.5-pro",
        custom_args: [],
      },
      {
        cli_id: "opencode",
        name: "OpenCode",
        commands: ["opencode"],
        group: "agent",
        org: "Open-source agent CLI",
        install_hint: "Install OpenCode",
        status: "installed",
        path: "/opt/local/bin/opencode",
        source: "path",
        saved: true,
        engine_id: "cli-opencode",
        reason: null,
        version: "2.6.4",
        supported: true,
        builtin_models: ["openai/gpt-5"],
        active: false,
        model: "CLI default",
        custom_args: [],
      },
    ];

    setInvoke(async (command) => {
      if (command === "bridge_engine_cli_scan") {
        return {
          ok: true,
          result: { scanned_at: "2026-12-31T10:00:00Z", clis: scanRows },
        } satisfies BridgeResult;
      }
      if (command === "bridge_engine_list") {
        return { ok: true, result: { engines: [] } } satisfies BridgeResult;
      }
      if (command === "bridge_engine_cli_models") {
        return {
          ok: true,
          result: { cli_id: "antigravity", models: ["gemini-2.5-pro"], source: "cli" },
        } satisfies BridgeResult;
      }
      return { ok: true, result: {} } satisfies BridgeResult;
    });

    const data = createInitialWorkbenchData();
    const view = render(
      <WorkbenchProvider initialData={data}>
        <SettingsView />
      </WorkbenchProvider>,
    );
    await flush();

    // Only the active card carries the Active badge.
    const activeBadges = document.querySelectorAll('[data-testid^="setCliActiveBadge-"]');
    expect(activeBadges).toHaveLength(1);
    expect(activeBadges[0]?.getAttribute("data-testid")).toBe("setCliActiveBadge-antigravity");

    // Unselected summary rows have no "default" text and no .badge-active pill.
    for (const id of ["pi", "opencode"]) {
      const summary = view.getByTestId(`setCliSummary-${id}`);
      expect(summary.textContent?.toLowerCase()).not.toContain("default");
      expect(summary.querySelector(".badge-active")).toBeNull();
      const statusPill = view.getByTestId(`setCliStatus-${id}`);
      expect(statusPill.textContent).toBe("Installed");
      expect(statusPill.classList.contains("badge-neutral")).toBe(true);
    }
  });

  it("replaces legacy 'CLI default' on the active CLI card with honest auto label and saves empty model", async () => {
    const savedPayloads: Array<Record<string, unknown>> = [];
    const scanRows: CliScanRow[] = [
      {
        cli_id: "antigravity",
        name: "Antigravity",
        commands: ["antigravity", "agy"],
        group: "agent",
        org: "Google Antigravity",
        install_hint: "Install Antigravity",
        status: "installed",
        path: "/opt/local/bin/agy",
        source: "path",
        saved: true,
        engine_id: "cli-antigravity",
        reason: null,
        version: "1.6.5",
        supported: true,
        builtin_models: [],
        active: true,
        model: "CLI default",
        custom_args: [],
      },
    ];

    setInvoke(async (command, args) => {
      if (command === "bridge_engine_cli_scan") {
        return {
          ok: true,
          result: { scanned_at: "2027-01-02T10:00:00Z", clis: scanRows },
        } satisfies BridgeResult;
      }
      if (command === "bridge_engine_list") {
        return { ok: true, result: { engines: [] } } satisfies BridgeResult;
      }
      if (command === "bridge_engine_cli_models") {
        return {
          ok: true,
          result: { cli_id: "antigravity", models: [], source: "builtin" },
        } satisfies BridgeResult;
      }
      if (command === "bridge_engine_config_save") {
        savedPayloads.push((args as { params?: Record<string, unknown> } | undefined)?.params ?? {});
        return { ok: true, result: {} } satisfies BridgeResult;
      }
      return { ok: true, result: {} } satisfies BridgeResult;
    });

    const data = createInitialWorkbenchData();
    const view = render(
      <WorkbenchProvider initialData={data}>
        <SettingsView />
      </WorkbenchProvider>,
    );
    await flush();

    const card = view.getByTestId("setCliCard-antigravity");
    expect(card.textContent).not.toContain("CLI default");
    expect(card.textContent).toContain("MODEL · Auto");

    const select = view.getByTestId("setCliModel-antigravity") as HTMLSelectElement;
    expect(select.value).toBe("");
    expect(select.options).toHaveLength(1);
    expect(select.options[0]?.value).toBe("");
    expect(select.options[0]?.textContent).toBe("Auto · model not reported");

    await act(async () => {
      select.value = "";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    expect(savedPayloads.length).toBeGreaterThanOrEqual(1);
    expect(savedPayloads[savedPayloads.length - 1]?.model).toBe("");
  });
});
