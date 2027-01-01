import { afterEach, describe, expect, it } from "vitest";
import { act } from "react";
import { setInvoke, type BridgeResult } from "../src/bridge";
import { cliKeyModeLabel, resetEnginesCacheForTests } from "../src/lib/engines";
import { createInitialWorkbenchData } from "../src/components/state/initial";
import { WorkbenchProvider } from "../src/components/state/WorkbenchProvider";
import { SettingsView } from "../src/components/views/settings";
import { cleanup, click, render } from "./render-utils";

const flush = (ms = 40) => act(async () => { await new Promise<void>((r) => setTimeout(r, ms)); });

function setInput(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

afterEach(() => {
  cleanup();
  resetEnginesCacheForTests();
  setInvoke(async () => { throw new Error("bridge not mocked"); });
});

// CV-129: three key modes in Settings → Local CLI, plus seeded random-click
// over the new key controls (Victoria random-click rule, every task).
describe("CV-129 per-CLI key settings", () => {
  it("labels the three modes plainly", () => {
    expect(cliKeyModeLabel({ key_configured: false })).toBe("Uses this CLI's own sign-in");
    expect(cliKeyModeLabel({
      key_configured: true, key_locked: true,
      cli_key_env: "ANTHROPIC_API_KEY", cli_key_mask: "••••wxyz",
    })).toContain("Unlock required");
    expect(cliKeyModeLabel({
      key_configured: true, key_locked: false,
      cli_key_env: "ANTHROPIC_API_KEY", cli_key_mask: "••••wxyz",
    })).toContain("Unlocked");
  });

  it("saves, unlocks, removes a per-CLI key and survives random clicks", async () => {
    const calls: Array<{ command: string; params?: Record<string, unknown> }> = [];
    let keyConfigured = true;
    setInvoke(async (command, args) => {
      const params = (args as { params?: Record<string, unknown> } | undefined)?.params;
      calls.push({ command, params });
      if (command === "bridge_engine_cli_scan") {
        return { ok: true, result: {
          scanned_at: "2027-01-01T00:00:00Z",
          clis: [{
            cli_id: "pi", name: "Pi", commands: ["pi"], group: "agent", org: "Pi",
            install_hint: "install pi", status: "installed", path: "/opt/bin/pi",
            source: "path", saved: true, engine_id: "cli-pi", reason: null,
            version: "1.0", supported: true, builtin_models: [], active: true,
            model: null, custom_args: [],
            key_configured: keyConfigured,
            cli_key_env: keyConfigured ? "CREVV_CLI_API_KEY" : null,
            cli_key_mask: keyConfigured ? "••••3456" : null,
            suggested_key_env: "CREVV_CLI_API_KEY",
          }],
        } } satisfies BridgeResult;
      }
      if (command === "bridge_engine_list") {
        return { ok: true, result: { engines: [{
          kind: "cli", engine_id: "cli-pi", cli_id: "pi", name: "Pi",
          installed: true, active: true, supported: true,
          key_configured: keyConfigured, key_locked: keyConfigured,
          cli_key_env: keyConfigured ? "CREVV_CLI_API_KEY" : undefined,
          cli_key_mask: keyConfigured ? "••••3456" : undefined,
          suggested_key_env: "CREVV_CLI_API_KEY",
        }] } } satisfies BridgeResult;
      }
      if (command === "bridge_engine_secret_delete") keyConfigured = false;
      if (command === "bridge_engine_secret_set") keyConfigured = true;
      return { ok: true, result: { stored: true, unlocked: true, deleted: true } } satisfies BridgeResult;
    });

    const data = createInitialWorkbenchData();
    data.settings.section = "models";
    data.settings.providerTab = "local-cli";
    const view = render(
      <WorkbenchProvider initialData={data}>
        <SettingsView />
      </WorkbenchProvider>,
    );
    await flush(80);

    expect(view.getByTestId("setLocalCliModeHint").textContent).toContain("never read Crevv API keys");
    const mode = view.getByTestId("setCliKeyMode-pi").textContent ?? "";
    expect(mode).toContain("Per-CLI key saved");
    expect(mode).toContain("Unlock required");
    expect(mode).not.toContain("cv129-canary");

    // Unlock with passphrase.
    await act(async () => setInput(view.getByTestId("setCliKeyPassphrase-pi") as HTMLInputElement, "local-pass"));
    await act(async () => { view.getByTestId("setCliKeyUnlock-pi").click(); });
    await flush();
    expect(calls.some((c) => c.command === "bridge_engine_secret_unlock"
      && c.params?.engine_id === "cli-pi")).toBe(true);

    // Replace key with explicit env name; input clears, canary never rendered.
    await act(async () => setInput(view.getByTestId("setCliKeyEnv-pi") as HTMLInputElement, "MY_PI_KEY"));
    await act(async () => setInput(view.getByTestId("setCliKeyInput-pi") as HTMLInputElement, "cv129-canary-123456"));
    await act(async () => setInput(view.getByTestId("setCliKeyPassphrase-pi") as HTMLInputElement, "local-pass"));
    await act(async () => { view.getByTestId("setCliKeySave-pi").click(); });
    await flush(80);
    const setCall = calls.find((c) => c.command === "bridge_engine_secret_set");
    expect(setCall?.params?.engine_id).toBe("cli-pi");
    expect(setCall?.params?.env_name).toBe("MY_PI_KEY");
    expect((view.getByTestId("setCliKeyInput-pi") as HTMLInputElement).value).toBe("");
    expect(document.body.textContent ?? "").not.toContain("cv129-canary-123456");

    // Remove returns to own sign-in.
    await act(async () => { view.getByTestId("setCliKeyRemove-pi").click(); });
    await flush(80);
    expect(calls.some((c) => c.command === "bridge_engine_secret_delete")).toBe(true);
    expect(view.getByTestId("setCliKeyMode-pi").textContent).toContain("own sign-in");

    // Seeded random-click / UX-order sweep over the touched surface.
    const targets = [
      "setCliRescan", "setCliKeySave-pi", "setCliAdvancedToggle-pi",
      "setAvailableClisToggle", "setProviderTabApi", "setProviderTabLocal",
      "setCliTest-pi",
    ];
    const clicked: Record<string, number> = {};
    let seed = 129;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let i = 0; i < 60; i++) {
      const id = targets[Math.floor(rand() * targets.length)];
      const el = document.querySelector(`[data-testid="${id}"]`);
      if (el) {
        clicked[id] = (clicked[id] ?? 0) + 1;
        await click(el as HTMLElement);
      }
      const text = document.body.textContent ?? "";
      expect(text).not.toContain("undefined");
      expect(text).not.toContain("cv129-canary-123456");
      expect(text.length).toBeGreaterThan(50);
    }
    // Evidence: the sweep really hit the new controls, not just no-ops.
    expect(Object.keys(clicked).length).toBeGreaterThanOrEqual(4);
    expect(clicked["setCliKeySave-pi"] ?? 0).toBeGreaterThan(0);
  });
});
