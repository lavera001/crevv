import { afterEach, describe, expect, it } from "vitest";
import { act } from "react";
import { cleanup, render } from "./render-utils";
import { SampleWorkbenchProvider } from "./sample-fixture";
import {
  setInvoke,
  type BridgeResult,
  type CliScanRow,
  type EngineListRow,
} from "../src/bridge";
import {
  engineDisplayName,
  engineStatusDotKind,
  resetCliModelsCacheForTests,
  resetCliTestStatesForTests,
  resetEnginesCacheForTests,
} from "../src/lib/engines";
import { createDraftSession } from "../src/lib/draftSession";
import { SettingsView } from "../src/components/views/settings";
import { HomeView } from "../src/components/views/home";
import { StudioView } from "../src/components/views/studio";
import { ProjectView } from "../src/components/views/project";
import { WorkflowsView } from "../src/components/views/workflows";
import { CampaignsView } from "../src/components/views/campaigns";
import { createSampleWorkbenchData } from "./sample-fixture";
import { WorkbenchProvider } from "../src/components/state/WorkbenchProvider";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  cleanup();
  resetEnginesCacheForTests();
  resetCliModelsCacheForTests();
  resetCliTestStatesForTests();
  setInvoke(async () => {
    throw new Error("bridge not configured");
  });
});

function flush() {
  return act(async () => {
    await new Promise<void>((r) => setTimeout(r, 0));
    await new Promise<void>((r) => setTimeout(r, 0));
  });
}

function makeCliScanRows(activeCliId: string): CliScanRow[] {
  return [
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
      builtin_models: ["claude-sonnet-4-5", "gpt-5"],
      active: activeCliId === "pi",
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
      builtin_models: ["gemini-helium-high", "gemini-4-hydrogen-low"],
      active: activeCliId === "antigravity",
      model: "gemini-helium-high",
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
      model: null,
      custom_args: [],
    },
  ];
}

describe("Local CLI UX", () => {
  it("keeps at most one active expanded CLI, collapses others, persists model, and runs real Test states", async () => {
    let activeCliId = "antigravity";
    const captured: Array<{ command: string; args?: Record<string, unknown> }> = [];
    let resolveTest: ((v: BridgeResult) => void) | null = null;

    setInvoke(async (command, args) => {
      captured.push({ command, args });
      if (command === "bridge_engine_cli_scan") {
        return {
          ok: true,
          result: { scanned_at: "2026-12-29T10:00:00Z", clis: makeCliScanRows(activeCliId) },
        };
      }
      if (command === "bridge_engine_list") {
        return { ok: true, result: { engines: [] } };
      }
      if (command === "bridge_engine_cli_models") {
        return {
          ok: true,
          result: { cli_id: "antigravity", models: ["gemini-helium-high", "gemini-helium-low"], source: "cli" },
        };
      }
      if (command === "bridge_engine_set_active") {
        const eid = (args?.params as { engine_id: string }).engine_id;
        activeCliId = eid.replace(/^cli-/, "");
        return { ok: true, result: { active_engine_id: eid } };
      }
      if (command === "bridge_engine_config_save") {
        return { ok: true, result: { saved: true } };
      }
      if (command === "bridge_engine_test_cli") {
        return new Promise<BridgeResult>((resolve) => {
          resolveTest = resolve;
        });
      }
      return { ok: true, result: {} };
    });

    const view = render(
      <SampleWorkbenchProvider>
        <SettingsView />
      </SampleWorkbenchProvider>,
    );
    await flush();

    // Only one Active badge and expanded card; other two are collapsed summaries.
    expect(document.querySelectorAll('[data-testid^="setCliCard-"]').length).toBe(1);
    expect(view.getByTestId("setCliCard-antigravity")).toBeTruthy();
    expect(view.getByTestId("setCliSummary-pi")).toBeTruthy();
    expect(view.getByTestId("setCliSummary-opencode")).toBeTruthy();
    expect(document.querySelector('[data-testid="setCliSummaryModel-pi"]')).toBeNull();
    expect(view.getByTestId("setCliSummary-pi").textContent?.toLowerCase()).not.toContain("default");

    // Path is hidden from the main card body until Advanced is expanded.
    expect(view.getByTestId("setCliCard-antigravity").textContent).not.toContain("/opt/local/bin/agy");
    await act(async () => {
      view.getByTestId("setCliAdvancedToggle-antigravity").click();
    });
    expect(view.getByTestId("setCliAdvancedPanel-antigravity")).toBeTruthy();

    // Test transitions: Testing connection... -> ok banner.
    await act(async () => {
      view.getByTestId("setCliTest-antigravity").click();
    });
    expect(view.getByTestId("setCliTestStatus-antigravity").textContent).toBe("Testing connection...");
    await act(async () => {
      resolveTest?.({
        ok: true,
        result: { ok: true, latency_ms: 420, reply_preview: "ok", error: null, error_kind: null },
      });
    });
    await flush();
    expect(view.getByTestId("setCliTestStatus-antigravity").textContent).toContain(
      "Antigravity replied in 420 ms",
    );

    // Changing MODEL calls engine.config.save with only kind, engine_id, cli_id, model.
    const modelSelect = view.getByTestId("setCliModel-antigravity") as HTMLSelectElement;
    await act(async () => {
      modelSelect.value = "gemini-helium-low";
      modelSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    const modelSave = captured.find((c) => c.command === "bridge_engine_config_save");
    expect(modelSave?.args).toEqual({
      params: {
        kind: "cli",
        engine_id: "cli-antigravity",
        cli_id: "antigravity",
        model: "gemini-helium-low",
      },
    });

    // Clicking a collapsed summary calls engine.set_active and switches expansion.
    await act(async () => {
      view.getByTestId("setCliSummary-pi").click();
    });
    await flush();
    expect(captured.some((c) => c.command === "bridge_engine_set_active")).toBe(true);
    expect(view.getByTestId("setCliCard-pi")).toBeTruthy();
    expect(view.getByTestId("setCliSummary-antigravity")).toBeTruthy();
  });

  it("never renders raw filesystem paths across views even for legacy engines.json entries", async () => {
    const legacyCli: EngineListRow = {
      kind: "cli",
      engine_id: "cli-pi",
      name: "/opt/custom/bin/pi",
      installed: true,
      path: "/opt/custom/bin/pi",
      active: true,
      supported: true,
      builtin_models: ["claude-sonnet-4-5"],
    };
    const apiEngine: EngineListRow = {
      kind: "api",
      engine_id: "byok-openai",
      name: "https://api.openai.com/v1",
      model: "gpt-4o",
      key_configured: true,
    };

    expect(engineDisplayName(legacyCli)).toBe("Pi");
    expect(engineDisplayName({ kind: "cli", engine_id: "custom", name: "/usr/local/bin/mycli" })).toBe("mycli");

    setInvoke(async (command) => {
      if (command === "bridge_engine_list") {
        return { ok: true, result: { engines: [legacyCli, apiEngine] } };
      }
      return { ok: true, result: {} };
    });

    const data = createSampleWorkbenchData();
    data.homeEngineId = "cli-pi";

    const view = render(
      <WorkbenchProvider initialData={data}>
        <HomeView />
        <StudioView />
        <ProjectView />
        <WorkflowsView />
        <CampaignsView />
      </WorkbenchProvider>,
    );
    await flush();

    const bodyText = document.body.textContent ?? "";
    expect(bodyText).not.toContain("/opt/custom/bin/pi");
    expect(bodyText).not.toContain("/local/bin");
    expect(view.getByTestId("homeEnginePickerBtn").textContent).toContain("Auto");
    expect(view.getByTestId("homeEnginePickerBtn").textContent?.toLowerCase()).not.toContain("default");
    expect(view.getByTestId("project-copilot-panel").textContent).toContain("Synced with Pi");

    // Project chat bubble author name must also show display name, never raw path.
    const authors = Array.from(document.querySelectorAll(".copilot-msg-author")).map((el) => el.textContent);
    expect(authors.every((a) => !a?.includes("/opt/custom"))).toBe(true);
    expect(authors).toContain("Pi");

    // Home capsule dropdown includes Default (CLI config), CLI models, API engines, and Open execution settings.
    await act(async () => {
      view.getByTestId("homeEnginePickerBtn").click();
    });
    const pop = view.getByTestId("homeEnginePopover").textContent ?? "";
    expect(pop).toContain("Default (CLI config)");
    expect(pop).toContain("claude-sonnet-4-5");
    expect(pop).toContain("API engines");
    expect(pop).toContain("Open execution settings");
  });

  it("keeps status dot states mutually exclusive", () => {
    const cli: EngineListRow = { kind: "cli", engine_id: "cli-pi", cli_id: "pi", name: "Pi", installed: true };
    expect(engineStatusDotKind(cli, {})).toBe("idle");
    expect(engineStatusDotKind(cli, { pi: { status: "ok", latencyMs: 100 } })).toBe("ok");
    expect(engineStatusDotKind(cli, { pi: { status: "failed", error: "timeout" } })).toBe("err");
    expect(engineStatusDotKind({ ...cli, installed: false }, { pi: { status: "ok" } })).toBe("err");
  });

  it("persists detailed CLI errors with =, quotes, and URLs stripped while redacting secrets", async () => {
    const longSafeError =
      "Pi exited with an error (code 1): flag=\"--model\" value=foo-bar. Please sign in at https://example.com/auth and retry. ".repeat(
        2,
      );
    let capturedError = "";
    const session = createDraftSession({
      engine: "cli",
      engineId: "cli-pi",
      oneLiner: "hello",
      pollIntervalMs: 5,
      transport: {
        generate: async () => ({ request_id: 1, draft_id: "d1", attempt_id: 1 }),
        progress: async () => ({ frames: [], terminal: "failed" }),
        status: async () => ({
          request_id: 1,
          attempt_id: 1,
          draft_id: "d1",
          status: "failed",
          text: "",
          kept_chars: 0,
          queued_frames: 0,
          done: true,
          error: longSafeError,
        }),
        cancel: async () => ({ cancelled: true, kept_chars: 0, status: "cancelled" }),
      },
      onTerminal: (snap) => {
        capturedError = snap.error ?? "";
      },
    });
    await session.start();
    await new Promise((r) => setTimeout(r, 30));
    expect(capturedError).toContain("value=foo-bar");
    expect(capturedError).not.toContain("https://example.com/auth");

    // Secrets are still folded to generic hint.
    let secretError = "";
    const secretSession = createDraftSession({
      engine: "cli",
      engineId: "cli-pi",
      oneLiner: "hello",
      pollIntervalMs: 5,
      transport: {
        generate: async () => ({ request_id: 2, draft_id: "d2", attempt_id: 1 }),
        progress: async () => ({ frames: [], terminal: "failed" }),
        status: async () => ({
          request_id: 2,
          attempt_id: 1,
          draft_id: "d2",
          status: "failed",
          text: "",
          kept_chars: 0,
          queued_frames: 0,
          done: true,
          error: "Invalid credential sk-1234567890abcdef",
        }),
        cancel: async () => ({ cancelled: true, kept_chars: 0, status: "cancelled" }),
      },
      onTerminal: (snap) => {
        secretError = snap.error ?? "";
      },
    });
    await secretSession.start();
    await new Promise((r) => setTimeout(r, 30));
    expect(secretError).not.toContain("sk-1234567890abcdef");
  });

  it("renders persisted per-message genError with Retry and Open execution settings", async () => {
    const data = createSampleWorkbenchData();
    const firstMsg = data.chatThreads[0].messages[0];
    data.chatThreads[0].messages[0] = {
      ...firstMsg,
      role: "user",
      genStatus: "failed",
      genError: "Pi could not answer within 120 seconds.",
    };
    const view = render(
      <WorkbenchProvider initialData={data}>
        <HomeView />
      </WorkbenchProvider>,
    );
    await flush();
    expect(view.getByTestId(`chat-msg-error-${firstMsg.id}`).textContent).toContain(
      "Pi could not answer within 120 seconds.",
    );
    expect(view.getByTestId(`chat-msg-retry-${firstMsg.id}`)).toBeTruthy();
    expect(view.getByTestId(`chat-msg-settings-${firstMsg.id}`)).toBeTruthy();
  });

  it("polls live OpenCode models, shows searchable filter in Settings and Home, and supports Refresh", async () => {
    const liveOpenCodeModels = Array.from({ length: 12 }, (_, i) => `opencode/model-${i + 1}`);
    liveOpenCodeModels[0] = "opencode/big-pickle";
    liveOpenCodeModels[1] = "ollama/qwen3:8b";
    let modelCalls = 0;
    const refreshFlags: boolean[] = [];

    setInvoke(async (command, args) => {
      if (command === "bridge_engine_cli_scan") {
        return {
          ok: true,
          result: { scanned_at: "2026-12-31T10:00:00Z", clis: makeCliScanRows("opencode") },
        };
      }
      if (command === "bridge_engine_list") {
        return {
          ok: true,
          result: {
            engines: [
              {
                kind: "cli",
                engine_id: "cli-opencode",
                cli_id: "opencode",
                name: "OpenCode",
                installed: true,
                active: true,
                supported: true,
                builtin_models: ["openai/gpt-5"],
              },
            ],
          },
        };
      }
      if (command === "bridge_engine_cli_models") {
        modelCalls += 1;
        refreshFlags.push(Boolean((args?.params as { refresh?: boolean } | undefined)?.refresh));
        if (modelCalls === 1) {
          return {
            ok: true,
            result: {
              cli_id: "opencode",
              models: ["openai/gpt-5"],
              source: "builtin",
              cached: false,
              refreshing: true,
            },
          };
        }
        return {
          ok: true,
          result: {
            cli_id: "opencode",
            models: liveOpenCodeModels,
            source: "cli",
            cached: true,
            refreshing: false,
          },
        };
      }
      return { ok: true, result: {} };
    });

    const settingsView = render(
      <SampleWorkbenchProvider>
        <SettingsView />
      </SampleWorkbenchProvider>,
    );
    await flush();
    // Wait for the single background poll (400ms interval).
    await act(async () => {
      await new Promise<void>((r) => setTimeout(r, 480));
    });
    await flush();

    expect(modelCalls).toBeGreaterThanOrEqual(2);
    expect(settingsView.getByTestId("setCliCard-opencode").textContent).toContain("MODEL · Live (12)");
    const select = settingsView.getByTestId("setCliModel-opencode") as HTMLSelectElement;
    expect(select.options.length).toBe(13); // auto + 12 live models
    expect(select.options[0]?.value).toBe("");
    expect(select.options[0]?.textContent).toBe("Auto · model not reported");
    expect(settingsView.getByTestId("setCliCard-opencode").textContent).not.toContain("CLI default");

    const search = settingsView.getByTestId("setCliModelSearch-opencode") as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(search, "pickle");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(Array.from(select.options).map((o) => o.value)).toEqual([
      "",
      "opencode/big-pickle",
    ]);

    await act(async () => {
      settingsView.getByTestId("setCliModelRefresh-opencode").click();
    });
    await flush();
    expect(refreshFlags).toContain(true);

    cleanup();
    const data = createSampleWorkbenchData();
    data.homeEngineId = "cli-opencode";
    const homeView = render(
      <WorkbenchProvider initialData={data}>
        <HomeView />
      </WorkbenchProvider>,
    );
    await flush();
    await act(async () => {
      homeView.getByTestId("homeEnginePickerBtn").click();
    });
    await flush();
    const homeSearch = homeView.getByTestId("homeModelSearch") as HTMLInputElement;
    expect(homeView.getByTestId("homeEnginePopover").textContent).toContain("OpenCode models (12)");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(homeSearch, "qwen3");
      homeSearch.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(homeView.getByTestId("homeEnginePopover").textContent).toContain("ollama/qwen3:8b");
    expect(homeView.getByTestId("homeEnginePopover").textContent).not.toContain("opencode/big-pickle");
  });
});
