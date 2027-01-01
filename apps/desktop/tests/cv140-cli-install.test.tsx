import { afterEach, describe, expect, it } from "vitest";
import { act } from "react";
import { cleanup, render } from "./render-utils";
import { SampleWorkbenchProvider } from "./sample-fixture";
import { setInvoke, type CliScanRow } from "../src/bridge";
import { SettingsView } from "../src/components/views/settings";
import { WorkbenchToast } from "../src/components/workbenchToast";
import { CliScanGuard, cliScanGuard } from "../src/lib/cliScan";
import { workbenchReducer } from "../src/components/state/reducer";
import {
  createInitialWorkbenchData,
  createInitialWorkbenchUi,
} from "../src/components/state/initial";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  cleanup();
  cliScanGuard.resetForTests();
  setInvoke(async () => {
    throw new Error("bridge not configured");
  });
});

function flush(ms = 0) {
  return act(async () => {
    await new Promise<void>((r) => setTimeout(r, ms));
    await new Promise<void>((r) => setTimeout(r, 0));
  });
}

function row(partial: Partial<CliScanRow> & { cli_id: string; name: string }): CliScanRow {
  return {
    commands: [partial.cli_id],
    group: "agent",
    org: "test org",
    install_hint: "hint",
    status: "not_found",
    path: null,
    source: null,
    saved: false,
    engine_id: null,
    reason: "Not found on PATH or standard install locations",
    version: null,
    supported: true,
    generation_supported: true,
    builtin_models: [],
    active: false,
    model: null,
    custom_args: [],
    install_capability: "manual_only",
    binary_name: partial.cli_id,
    source_url: "",
    install_prefix: "/Users/test/.local",
    ...partial,
  };
}

function scanRows(installedClaude = false): CliScanRow[] {
  return [
    row({
      cli_id: "claude",
      name: "Claude Code",
      install_capability: "auto_npm",
      npm_package: "@anthropic-ai/claude-code",
      binary_name: "claude",
      min_node: "18",
      source_url: "https://github.com/anthropics/claude-code",
      login_supported: true,
      login_command: "claude auth login",
      ...(installedClaude
        ? {
            status: "installed" as const,
            path: "/Users/test/.local/bin/claude",
            source: "standard" as const,
            version: "claude 9.9.9",
            reason: null,
          }
        : {}),
    }),
    row({
      cli_id: "copilot",
      name: "GitHub Copilot CLI",
      install_capability: "manual_only",
      binary_name: "copilot",
      source_url: "https://docs.github.com/en/copilot",
      manual_command: "npm install -g @github/copilot",
      install_hint: "npm install -g @github/copilot",
    }),
    row({
      cli_id: "devin",
      name: "Devin for Terminal",
      supported: false,
      generation_supported: false,
      install_hint: "Install Devin for Terminal from Cognition docs",
    }),
  ];
}

describe("CV-140 CLI click-to-install UX order", () => {
  it("scan -> Install -> confirm exact argv -> installing -> done -> Use/Sign-in prompt, no auto-activate", async () => {
    const captured: Array<{ command: string; args?: Record<string, unknown> }> = [];
    let pollCount = 0;
    let installed = false;
    setInvoke(async (command, args) => {
      captured.push({ command, args });
      if (command === "bridge_engine_cli_scan") {
        return {
          ok: true,
          result: {
            scanned_at: "2027-01-01T12:00:00Z",
            scan_id: installed ? 2 : 1,
            clis: scanRows(installed),
            node_version: "v22.0.0",
            npm_version: "10.9.9",
            install_platform_supported: true,
          },
        };
      }
      if (command === "bridge_engine_list") return { ok: true, result: { engines: [] } };
      if (command === "bridge_engine_cli_install_current") {
        return { ok: true, result: { install: null } };
      }
      if (command === "bridge_engine_cli_install_start") {
        return {
          ok: true,
          result: { ok: true, install_id: "install-1", cli_id: "claude", phase: "checking_prereq" },
        };
      }
      if (command === "bridge_engine_cli_install_poll") {
        pollCount += 1;
        if (pollCount === 1) {
          return {
            ok: true,
            result: {
              ok: true, install_id: "install-1", cli_id: "claude",
              phase: "installing", elapsed_ms: 1200,
              log_tail: "Running: npm install -g --prefix /Users/test/.local --no-audit --no-fund @anthropic-ai/claude-code",
            },
          };
        }
        installed = true;
        return {
          ok: true,
          result: {
            ok: true, install_id: "install-1", cli_id: "claude",
            phase: "done", elapsed_ms: 3400, log_tail: "added 1 package",
            version: "claude 9.9.9", path: "/Users/test/.local/bin/claude",
          },
        };
      }
      if (command === "bridge_engine_cli_login_start") {
        return {
          ok: true,
          result: {
            supported: true, cli_id: "claude", session_id: "login-1",
            command: "claude auth login", state: "running", next_step: null,
          },
        };
      }
      if (command === "bridge_engine_cli_login_poll") {
        return {
          ok: true,
          result: {
            session_id: "login-1", cli_id: "claude", state: "running",
            output: "", next_offset: 0, truncated: false, exit_code: null, probe: null,
          },
        };
      }
      if (command === "bridge_engine_config_save") return { ok: true, result: { saved: true } };
      if (command === "bridge_engine_set_active") return { ok: true, result: { active_engine_id: "cli-claude" } };
      return { ok: true, result: {} };
    });

    const view = render(
      <SampleWorkbenchProvider>
        <SettingsView />
      </SampleWorkbenchProvider>,
    );
    await flush();

    // Auto-scan on Settings open; unsupported labelled; manual labelled.
    expect(captured.some((c) => c.command === "bridge_engine_cli_scan")).toBe(true);
    expect(view.getByTestId("setCliUnsupported-devin").textContent).toContain(
      "generation not supported yet",
    );
    expect(view.getByTestId("setCliStatus-copilot").textContent).toContain("manual install");
    expect(view.getByTestId("setCliInstall-claude").textContent).toContain("Install");

    // Click Install: inline confirm first, nothing spawns yet.
    await act(async () => view.getByTestId("setCliInstall-claude").click());
    await flush();
    expect(captured.some((c) => c.command === "bridge_engine_cli_install_start")).toBe(false);
    const confirm = view.getByTestId("setCliInstallConfirm-claude");
    expect(view.getByTestId("setCliInstallArgv-claude").textContent).toBe(
      "npm install -g --prefix /Users/test/.local --no-audit --no-fund @anthropic-ai/claude-code",
    );
    expect(confirm.textContent).toContain("No sudo");
    expect(confirm.textContent).toContain("lifecycle scripts");
    expect(confirm.textContent).toContain("https://github.com/anthropics/claude-code");
    expect(view.getByTestId("setCliInstallPrereq-claude").textContent).toContain("v22.0.0");

    // Confirm: start sends only cli_id.
    await act(async () => view.getByTestId("setCliInstallConfirmBtn-claude").click());
    await flush();
    const start = captured.find((c) => c.command === "bridge_engine_cli_install_start");
    expect(start?.args).toEqual({ params: { cli_id: "claude" } });
    expect(view.getByTestId("setCliInstallStatus").textContent).toContain("Installing");
    expect(view.getByTestId("setCliInstallLog").textContent).toContain("@anthropic-ai/claude-code");
    // No auto-activate: no config save / set_active yet.
    expect(captured.some((c) => c.command === "bridge_engine_config_save")).toBe(false);
    expect(captured.some((c) => c.command === "bridge_engine_set_active")).toBe(false);

    // Poll to done (500ms loop), mandatory rescan, Use/Sign-in prompt.
    await flush(650);
    expect(view.getByTestId("setCliInstallDone").textContent).toContain("claude 9.9.9");
    expect(view.getByTestId("setCliInstallDone").textContent).toContain(
      "did not switch your engine automatically",
    );
    const signIn = view.getByTestId("setCliInstallSignIn") as HTMLButtonElement;
    expect(signIn.disabled).toBe(false);
    expect(document.body.textContent ?? "").toContain("Sign in here without leaving Crevv");
    expect(document.body.textContent ?? "").not.toContain("in your terminal");
    // CV-131 merged: post-install Sign in opens the embedded login panel.
    await act(async () => signIn.click());
    await flush();
    expect(
      captured.some((c) => c.command === "bridge_engine_cli_login_start"),
    ).toBe(true);

    await act(async () => view.getByTestId("setCliInstallUse").click());
    await flush();
    expect(
      captured.some(
        (c) =>
          c.command === "bridge_engine_config_save" ||
          c.command === "bridge_engine_set_active",
      ),
    ).toBe(true);
  });

  it("manual_only panel: honest label, copy toast D7, rescan", async () => {
    const copied: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async (t: string) => { copied.push(t); } },
      configurable: true,
    });
    setInvoke(async (command) => {
      if (command === "bridge_engine_cli_scan") {
        return {
          ok: true,
          result: {
            scanned_at: "2027-01-01T12:00:00Z", scan_id: 1,
            clis: scanRows(), node_version: "v22.0.0", npm_version: "10.0.0",
            install_platform_supported: true,
          },
        };
      }
      if (command === "bridge_engine_list") return { ok: true, result: { engines: [] } };
      if (command === "bridge_engine_cli_install_current") return { ok: true, result: { install: null } };
      return { ok: true, result: {} };
    });
    const view = render(
      <SampleWorkbenchProvider>
        <SettingsView />
        <WorkbenchToast />
      </SampleWorkbenchProvider>,
    );
    await flush();
    expect(view.getByTestId("setCliInstall-copilot").textContent).toContain("Install manually");
    await act(async () => view.getByTestId("setCliInstall-copilot").click());
    await flush();
    const panel = view.getByTestId("setCliManualPanel-copilot");
    expect(panel.textContent).toContain("Crevv can't auto-install this one yet");
    expect(view.getByTestId("setCliManualCommand-copilot").textContent).toBe(
      "npm install -g @github/copilot",
    );
    await act(async () => view.getByTestId("setCliManualCopy-copilot").click());
    await flush();
    expect(copied).toEqual(["npm install -g @github/copilot"]);
    expect(document.body.textContent ?? "").toContain(
      "Copied install command — Crevv did not install anything",
    );
  });

  it("prereq missing is shown in confirm before spawn", async () => {
    setInvoke(async (command) => {
      if (command === "bridge_engine_cli_scan") {
        return {
          ok: true,
          result: {
            scanned_at: "2027-01-01T12:00:00Z", scan_id: 1,
            clis: scanRows(), install_platform_supported: true,
          },
        };
      }
      if (command === "bridge_engine_list") return { ok: true, result: { engines: [] } };
      if (command === "bridge_engine_cli_install_current") return { ok: true, result: { install: null } };
      return { ok: true, result: {} };
    });
    const view = render(
      <SampleWorkbenchProvider>
        <SettingsView />
      </SampleWorkbenchProvider>,
    );
    await flush();
    await act(async () => view.getByTestId("setCliInstall-claude").click());
    await flush();
    const prereq = view.getByTestId("setCliInstallPrereq-claude");
    expect(prereq.textContent).toContain("not found");
    expect(prereq.textContent).toContain("nodejs.org");
    expect(prereq.textContent).toContain("Crevv does not install Node");
  });

  it("200 seeded random clicks: no crash, no fake Installed, no terminal instruction", async () => {
    let scanId = 0;
    setInvoke(async (command) => {
      if (command === "bridge_engine_cli_scan") {
        scanId += 1;
        return {
          ok: true,
          result: {
            scanned_at: "2027-01-01T12:00:00Z", scan_id: scanId,
            clis: scanRows(), node_version: "v22.0.0", npm_version: "10.0.0",
            install_platform_supported: true,
          },
        };
      }
      if (command === "bridge_engine_list") return { ok: true, result: { engines: [] } };
      if (command === "bridge_engine_cli_install_current") return { ok: true, result: { install: null } };
      if (command === "bridge_engine_cli_install_start") {
        return { ok: true, result: { ok: true, install_id: "install-1", cli_id: "claude", phase: "installing" } };
      }
      if (command === "bridge_engine_cli_install_poll") {
        return {
          ok: true,
          result: { ok: true, install_id: "install-1", cli_id: "claude", phase: "installing", elapsed_ms: 100, log_tail: "installing" },
        };
      }
      if (command === "bridge_engine_cli_install_cancel") {
        return {
          ok: true,
          result: { ok: true, install_id: "install-1", cli_id: "claude", phase: "cancelled", elapsed_ms: 200, log_tail: "", error_kind: "cancelled" },
        };
      }
      return { ok: true, result: {} };
    });
    render(
      <SampleWorkbenchProvider>
        <SettingsView />
      </SampleWorkbenchProvider>,
    );
    await flush();
    let seed = 140;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let i = 0; i < 200; i++) {
      const targets = Array.from(
        document.querySelectorAll<HTMLElement>(
          '[data-testid^="setCli"], [data-testid^="setAvailable"], [data-testid="setProviderTabApi"]',
        ),
      ).filter((el) => el.tagName === "BUTTON" && !(el as HTMLButtonElement).disabled);
      if (!targets.length) break;
      const el = targets[Math.floor(rand() * targets.length)];
      await act(async () => {
        el.click();
        await new Promise<void>((r) => setTimeout(r, 0));
      });
      const text = document.body.textContent ?? "";
      expect(text).not.toContain("undefined");
      expect(text).not.toContain("in your terminal");
      // Poll never reports done in this mock: no fake Installed claim.
      expect(text).not.toContain("Installed and verified");
    }
  });
});

describe("CV-140 scan guard + dead fake reducer", () => {
  it("single-flight join, stale scan_id dropped, focus throttle", async () => {
    const guard = new CliScanGuard();
    let calls = 0;
    const scan = async () => {
      calls += 1;
      await new Promise<void>((r) => setTimeout(r, 10));
      return { scanned_at: "t", scan_id: 5, clis: [] };
    };
    const [a, b] = await Promise.all([guard.run(scan), guard.run(scan)]);
    expect(calls).toBe(1);
    expect(a).toBe(b);
    expect(guard.accept({ scanned_at: "t", scan_id: 5, clis: [] })).toBe(true);
    expect(guard.accept({ scanned_at: "t", scan_id: 4, clis: [] })).toBe(false);
    expect(guard.accept({ scanned_at: "t", scan_id: 6, clis: [] })).toBe(true);
    expect(guard.shouldScanOnFocus(100_000)).toBe(true);
    expect(guard.shouldScanOnFocus(110_000)).toBe(false);
    expect(guard.shouldScanOnFocus(131_000)).toBe(true);
  }, 30_000);

  it("reducer has no fake install path", () => {
    const store = {
      data: createInitialWorkbenchData(),
      ui: createInitialWorkbenchUi(),
      past: [],
      future: [],
      dirty: false,
      hydrated: true,
    } as Parameters<typeof workbenchReducer>[0];
    const before = store.data.settings.installedClis;
    const next = workbenchReducer(store, {
      type: "settings/cliAction",
      cliId: "claude",
      // @ts-expect-error install action was removed in CV-140
      action: "install",
    });
    expect(next.data.settings.installedClis).toBe(before);
  });
});
