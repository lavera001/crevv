import { afterEach, describe, expect, it } from "vitest";
import { act } from "react";
import { cleanup, render } from "./render-utils";
import { setInvoke, type BridgeResult, type CliScanRow } from "../src/bridge";
import {
  resetCliModelsCacheForTests,
  resetCliTestStatesForTests,
  resetEnginesCacheForTests,
} from "../src/lib/engines";
import { createInitialWorkbenchData } from "../src/components/state/initial";
import { WorkbenchProvider } from "../src/components/state/WorkbenchProvider";
import { SettingsView } from "../src/components/views/settings";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const flush = () =>
  act(async () => {
    await new Promise<void>((r) => setTimeout(r, 0));
  });

afterEach(() => {
  cleanup();
  resetEnginesCacheForTests();
  resetCliModelsCacheForTests();
  resetCliTestStatesForTests();
  setInvoke(async () => {
    throw new Error("bridge not mocked");
  });
});

describe("CV-148 Settings engine model dropdown random-click UX", () => {
  it("survives >=60 seeded random interactions across CLI rows and model dropdown without 'CLI default'", async () => {
    const cliModelsById: Record<string, string | null> = {
      antigravity: "CLI default",
      opencode: null,
      pi: "ollama/qwen3:8b",
    };
    let activeCliId = "antigravity";

    const buildRows = (): CliScanRow[] => [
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
        builtin_models: ["gemini-helium-high", "gemini-helium-medium"],
        active: activeCliId === "antigravity",
        model: cliModelsById.antigravity,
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
        active: activeCliId === "opencode",
        model: cliModelsById.opencode,
        custom_args: [],
      },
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
        builtin_models: ["ollama/qwen3:8b", "claude-sonnet-4-5"],
        active: activeCliId === "pi",
        model: cliModelsById.pi,
        custom_args: [],
      },
    ];

    setInvoke(async (command, args) => {
      if (command === "bridge_engine_cli_scan") {
        return {
          ok: true,
          result: { scanned_at: "2027-01-02T10:00:00Z", clis: buildRows() },
        } satisfies BridgeResult;
      }
      if (command === "bridge_engine_list") {
        return { ok: true, result: { engines: [] } } satisfies BridgeResult;
      }
      if (command === "bridge_engine_cli_models") {
        const params = (args as { params?: { cli_id?: string } } | undefined)?.params;
        const cid = params?.cli_id ?? activeCliId;
        return {
          ok: true,
          result: {
            cli_id: cid,
            models: cid === "pi" ? ["ollama/qwen3:8b"] : [],
            source: cid === "pi" ? "cli" : "builtin",
          },
        } satisfies BridgeResult;
      }
      if (command === "bridge_engine_config_save") {
        const params = (args as { params?: { cli_id?: string; model?: string; set_active?: boolean } } | undefined)?.params;
        if (params?.cli_id) {
          if (params.set_active) activeCliId = params.cli_id;
          if (typeof params.model === "string") {
            cliModelsById[params.cli_id] = params.model || null;
          }
        }
        return { ok: true, result: {} } satisfies BridgeResult;
      }
      if (command === "bridge_engine_set_active") {
        const params = (args as { params?: { engine_id?: string } } | undefined)?.params;
        if (params?.engine_id?.startsWith("cli-")) {
          activeCliId = params.engine_id.slice(4);
        }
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

    const rng = mulberry32(14820270102);
    const cliIds = ["antigravity", "opencode", "pi"];
    let interactions = 0;

    for (let i = 0; i < 65; i++) {
      const roll = rng();
      if (roll < 0.3) {
        const target = cliIds[Math.floor(rng() * cliIds.length)]!;
        const row = document.querySelector(`[data-testid="setCliSummary-${target}"]`) as HTMLButtonElement | null;
        if (row && !row.disabled) {
          await act(async () => {
            row.click();
          });
          await flush();
        }
      } else if (roll < 0.7) {
        const select = document.querySelector(`[data-testid="setCliModel-${activeCliId}"]`) as HTMLSelectElement | null;
        if (select && select.options.length > 0 && !select.disabled) {
          const opt = select.options[Math.floor(rng() * select.options.length)]!;
          await act(async () => {
            select.value = opt.value;
            select.dispatchEvent(new Event("change", { bubbles: true }));
          });
          await flush();
        }
      } else if (roll < 0.88) {
        const refresh = document.querySelector(`[data-testid="setCliModelRefresh-${activeCliId}"]`) as HTMLButtonElement | null;
        if (refresh && !refresh.disabled) {
          await act(async () => {
            refresh.click();
          });
          await flush();
        }
      } else {
        const rescan = document.querySelector('[data-testid="setCliRescan"]') as HTMLButtonElement | null;
        if (rescan && !rescan.disabled) {
          await act(async () => {
            rescan.click();
          });
          await flush();
        }
      }
      const list = view.getByTestId("setInstalledCliList");
      expect(list.textContent).not.toContain("CLI default");
      interactions += 1;
    }

    expect(interactions).toBe(65);
    expect(document.querySelectorAll('[data-testid^="setCliActiveBadge-"]')).toHaveLength(1);
  }, 15_000);
});
