import { afterEach, describe, expect, it } from "vitest";
import { act } from "react";
import { setInvoke, type BridgeResult } from "../src/bridge";
import { BYOK_PROVIDERS } from "../src/bridge-contract.draft";
import {
  apiKeyStatusLabel,
  engineDisplayName,
  engineModelLabel,
  resetEnginesCacheForTests,
} from "../src/lib/engines";
import { isEngineRunnable } from "../src/lib/workflowRunner";
import { createInitialWorkbenchData } from "../src/components/state/initial";
import { WorkbenchProvider } from "../src/components/state/WorkbenchProvider";
import { SettingsView } from "../src/components/views/settings";
import { cleanup, click, render } from "./render-utils";

const flush = (ms = 40) => act(async () => { await new Promise<void>((r) => setTimeout(r, ms)); });

afterEach(() => {
  cleanup();
  resetEnginesCacheForTests();
  setInvoke(async () => { throw new Error("bridge not mocked"); });
});

// CV-141: local Ollama keyless engine in Settings → API providers, plus
// seeded random-click over the touched surface (Victoria random-click rule).
describe("CV-141 local Ollama engine", () => {
  it("preset is keyless with no fake models and labels are honest", () => {
    const preset = BYOK_PROVIDERS.find((p) => p.id === "ollama-local");
    expect(preset?.label).toBe("Ollama (Local)");
    expect(preset?.keyless).toBe(true);
    expect(preset?.models).toEqual([]);
    expect(preset?.baseUrl).toContain("127.0.0.1:11434/v1");
    const cloud = BYOK_PROVIDERS.find((p) => p.id === "ollama-cloud");
    expect(cloud?.keyless).toBeFalsy();

    const row = {
      kind: "api" as const, engine_id: "ollama-local", name: "Ollama (Local)",
      keyless: true, key_configured: false, model: "qwen3:8b",
      base_url: "http://127.0.0.1:11434/v1",
    };
    expect(engineDisplayName(row)).toBe("Ollama (Local)");
    expect(engineModelLabel(row)).toBe("qwen3:8b");
    expect(apiKeyStatusLabel(row)).toBe("No key needed · Local");
    expect(isEngineRunnable(row)).toBe(true);
    expect(isEngineRunnable({ ...row, keyless: false })).toBe(false);
  });

  it("probes real models, saves without a key, survives random clicks", async () => {
    const calls: Array<{ command: string; params?: Record<string, unknown> }> = [];
    let saved = false;
    setInvoke(async (command, args) => {
      const params = (args as { params?: Record<string, unknown> } | undefined)?.params;
      calls.push({ command, params });
      if (command === "bridge_engine_ollama_local_probe") {
        return { ok: true, result: {
          status: "running",
          base_url: "http://127.0.0.1:11434/v1",
          models: ["llama3.1:8b", "qwen3:8b"],
          embedding_only_count: 1,
          guidance: "Ollama is running on this device. Pick a model and save — no API key needed.",
        } } satisfies BridgeResult;
      }
      if (command === "bridge_engine_list") {
        return { ok: true, result: { engines: saved ? [{
          kind: "api", engine_id: "ollama-local", name: "Ollama (Local)",
          keyless: true, key_configured: false, auth_mode: "local_keyless",
          base_url: "http://127.0.0.1:11434/v1", model: "llama3.1:8b",
        }] : [] } } satisfies BridgeResult;
      }
      if (command === "bridge_engine_config_save") saved = true;
      return { ok: true, result: { saved: true, stored: true } } satisfies BridgeResult;
    });

    const data = createInitialWorkbenchData();
    data.settings.section = "models";
    data.settings.providerTab = "api-providers";
    data.settings.selectedProviderId = "ollama-local";
    const view = render(
      <WorkbenchProvider initialData={data}>
        <SettingsView />
      </WorkbenchProvider>,
    );
    await flush(100);

    // UX order: chip selected -> probe -> real models -> no key fields.
    expect(view.getByTestId("setProviderChip-ollama-local")).toBeTruthy();
    const status = view.getByTestId("setOllamaLocalStatus").textContent ?? "";
    expect(status).toContain("Ollama is running");
    expect(status).toContain("2 models installed");
    expect(status).toContain("embedding-only");
    expect(document.querySelector('[data-testid="setProviderApiKey"]')).toBeNull();
    expect(document.querySelector('[data-testid="setProviderPassphrase"]')).toBeNull();
    expect(view.getByTestId("setProviderKeyBadge").textContent).toContain("No key needed");
    const modelSelect = view.getByTestId("setProviderModel") as HTMLSelectElement;
    const options = Array.from(modelSelect.querySelectorAll("option")).map((o) => o.value);
    expect(options).toEqual(["llama3.1:8b", "qwen3:8b"]);

    // Save: config only, never the secret store.
    await act(async () => { view.getByTestId("setProviderSave").click(); });
    await flush(100);
    const saveCall = calls.find((c) => c.command === "bridge_engine_config_save");
    expect(saveCall?.params?.engine_id).toBe("ollama-local");
    expect(saveCall?.params?.kind).toBe("api");
    expect(String(saveCall?.params?.base_url)).toContain("127.0.0.1:11434/v1");
    expect(saveCall?.params?.model).toBe("llama3.1:8b");
    expect(calls.some((c) => c.command === "bridge_engine_secret_set")).toBe(false);
    const savedRow = view.getByTestId("setSavedApiRow-ollama-local").textContent ?? "";
    expect(savedRow).toContain("Ollama (Local)");
    expect(savedRow).toContain("llama3.1:8b");
    expect(savedRow).toContain("No key needed");
    expect(savedRow).not.toContain("default");

    // Seeded random-click sweep across provider chips and pane controls.
    const targets = [
      "setProviderChip-ollama-local", "setProviderChip-ollama-cloud",
      "setProviderChip-openai", "setProviderChip-anthropic",
      "setOllamaLocalRefresh", "setProviderSave", "setProviderBaseUrlUnlock",
      "setProviderTabLocal", "setProviderTabApi",
    ];
    const clicked: Record<string, number> = {};
    let seed = 141;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let i = 0; i < 120; i++) {
      const id = targets[Math.floor(rand() * targets.length)];
      const el = document.querySelector(`[data-testid="${id}"]`);
      if (el) {
        clicked[id] = (clicked[id] ?? 0) + 1;
        await click(el as HTMLElement);
        await flush(5);
      }
      const text = document.body.textContent ?? "";
      expect(text).not.toContain("undefined");
      expect(text.length).toBeGreaterThan(50);
      // Invariant: the keyless pane never shows key fields, and saving
      // Ollama (Local) never writes a secret.
      if (document.querySelector('[data-testid="setOllamaLocalStatus"]')) {
        expect(document.querySelector('[data-testid="setProviderApiKey"]')).toBeNull();
        expect(document.querySelector('[data-testid="setProviderPassphrase"]')).toBeNull();
      }
      expect(
        calls.some(
          (c) => c.command === "bridge_engine_secret_set" && c.params?.engine_id === "ollama-local",
        ),
      ).toBe(false);
    }
    expect(Object.keys(clicked).length).toBeGreaterThanOrEqual(5);
    expect(clicked["setProviderChip-ollama-local"] ?? 0).toBeGreaterThan(0);
  });

  it("not-running Ollama shows honest guidance and blocks save", async () => {
    setInvoke(async (command) => {
      if (command === "bridge_engine_ollama_local_probe") {
        return { ok: true, result: {
          status: "not_running",
          base_url: "http://127.0.0.1:11434/v1",
          models: [],
          embedding_only_count: 0,
          guidance: "Ollama is not running on this device. Install Ollama from ollama.com, start it, pull a model (for example: ollama pull qwen3:8b), then Refresh. No API key is needed.",
        } } satisfies BridgeResult;
      }
      if (command === "bridge_engine_list") {
        return { ok: true, result: { engines: [] } } satisfies BridgeResult;
      }
      return { ok: true, result: {} } satisfies BridgeResult;
    });
    const data = createInitialWorkbenchData();
    data.settings.section = "models";
    data.settings.providerTab = "api-providers";
    data.settings.selectedProviderId = "ollama-local";
    const view = render(
      <WorkbenchProvider initialData={data}>
        <SettingsView />
      </WorkbenchProvider>,
    );
    await flush(100);
    const status = view.getByTestId("setOllamaLocalStatus").textContent ?? "";
    expect(status).toContain("not running");
    expect(status).toContain("ollama pull");
    const save = view.getByTestId("setProviderSave") as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    const modelSelect = view.getByTestId("setProviderModel") as HTMLSelectElement;
    expect(modelSelect.textContent).toContain("No local models found");
    expect(document.body.textContent ?? "").not.toContain("qwen3-coder");
  });
});
