import { afterEach, describe, expect, it } from "vitest";
import { act } from "react";
import { cleanup, render } from "./render-utils";
import { SampleWorkbenchProvider } from "./sample-fixture";
import { setInvoke, type CliScanRow } from "../src/bridge";
import {
  resetCliModelsCacheForTests,
  resetCliTestStatesForTests,
  resetEnginesCacheForTests,
} from "../src/lib/engines";
import { SettingsView } from "../src/components/views/settings";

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

function flush(ms = 0) {
  return act(async () => {
    await new Promise<void>((r) => setTimeout(r, ms));
  });
}

function row(patch: Partial<CliScanRow>): CliScanRow {
  return {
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
    builtin_models: ["gemini-helium-high"],
    active: true,
    model: null,
    custom_args: [],
    login_supported: true,
    login_command: "agy login",
    login_next_step: null,
    ...patch,
  };
}

describe("CV-131 in-app CLI sign-in", () => {
  it("runs sign-in in the embedded panel, streams output, sends input, probes and auto-retries Test", async () => {
    const captured: Array<{ command: string; args?: Record<string, unknown> }> = [];
    let pollCount = 0;
    let testCount = 0;
    setInvoke(async (command, args) => {
      captured.push({ command, args });
      if (command === "bridge_engine_cli_scan") {
        return { ok: true, result: { scanned_at: "2027-01-01T10:00:00Z", clis: [row({})] } };
      }
      if (command === "bridge_engine_list") return { ok: true, result: { engines: [] } };
      if (command === "bridge_engine_cli_models") {
        return { ok: true, result: { cli_id: "antigravity", models: ["gemini-helium-high"], source: "cli" } };
      }
      if (command === "bridge_engine_cli_login_start") {
        return {
          ok: true,
          result: {
            supported: true,
            cli_id: "antigravity",
            session_id: "login-1",
            command: "agy login",
            state: "running",
            next_step: null,
          },
        };
      }
      if (command === "bridge_engine_cli_login_poll") {
        pollCount += 1;
        if (pollCount < 3) {
          return {
            ok: true,
            result: {
              session_id: "login-1",
              cli_id: "antigravity",
              state: "running",
              output: pollCount === 1 ? "Open https://example.com/oauth to sign in\nPaste code: " : "",
              next_offset: 55,
              truncated: false,
              exit_code: null,
              probe: null,
            },
          };
        }
        return {
          ok: true,
          result: {
            session_id: "login-1",
            cli_id: "antigravity",
            state: "exited",
            output: "Signed in\n",
            next_offset: 65,
            truncated: false,
            exit_code: 0,
            probe: {
              cli_id: "antigravity",
              supported: true,
              state: "signed_in",
              detail: "Antigravity reports a signed-in account.",
              next_step: null,
            },
          },
        };
      }
      if (command === "bridge_engine_cli_login_input") {
        return { ok: true, result: { sent: true } };
      }
      if (command === "bridge_engine_test_cli") {
        testCount += 1;
        return {
          ok: true,
          result: { ok: true, latency_ms: 12, reply_preview: "ok", error: null, error_kind: null },
        };
      }
      return { ok: true, result: {} };
    });

    const view = render(
      <SampleWorkbenchProvider>
        <SettingsView />
      </SampleWorkbenchProvider>,
    );
    await flush();
    await flush();

    await act(async () => {
      view.getByTestId("setCliSignIn-antigravity").click();
    });
    await flush();
    expect(view.getByTestId("setCliLoginPanel-antigravity")).toBeTruthy();
    expect(view.getByTestId("setCliLoginPanel-antigravity").textContent).toContain("agy login");
    expect(view.getByTestId("setCliLoginPanel-antigravity").textContent).toContain(
      "Crevv does not store your password",
    );

    // Streamed output arrives via poll (400ms interval).
    await flush(500);
    expect(view.getByTestId("setCliLoginOutput-antigravity").textContent).toContain(
      "https://example.com/oauth",
    );

    const input = view.getByTestId("setCliLoginInput-antigravity") as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        "value",
      )?.set;
      setter?.call(input, "CODE42");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      view.getByTestId("setCliLoginSend-antigravity").click();
    });
    await flush();
    const sent = captured.find((c) => c.command === "bridge_engine_cli_login_input");
    expect(sent?.args).toEqual({
      params: { session_id: "login-1", text: "CODE42", submit: true },
    });

    // Exit + signed_in probe auto-retries the connection test.
    await flush(1000);
    await flush();
    expect(view.getByTestId("setCliLoginProbe-antigravity").textContent).toContain(
      "signed-in account",
    );
    expect(testCount).toBeGreaterThanOrEqual(1);
  });

  it("shows honest next step and no Sign in button for unsupported CLIs", async () => {
    setInvoke(async (command) => {
      if (command === "bridge_engine_cli_scan") {
        return {
          ok: true,
          result: {
            scanned_at: "2027-01-01T10:00:00Z",
            clis: [
              row({
                cli_id: "pi",
                name: "Pi",
                commands: ["pi"],
                engine_id: "cli-pi",
                login_supported: false,
                login_command: null,
                login_next_step:
                  "Pi has no standalone sign-in command Crevv can run. Open Pi, use /login there, then run Test here.",
              }),
            ],
          },
        };
      }
      if (command === "bridge_engine_list") return { ok: true, result: { engines: [] } };
      if (command === "bridge_engine_cli_models") {
        return { ok: true, result: { cli_id: "pi", models: [], source: "builtin" } };
      }
      if (command === "bridge_engine_test_cli") {
        return {
          ok: true,
          result: {
            ok: false,
            latency_ms: 1,
            reply_preview: null,
            error: "Pi is not signed in.",
            error_kind: "auth_required",
          },
        };
      }
      return { ok: true, result: {} };
    });
    const view = render(
      <SampleWorkbenchProvider>
        <SettingsView />
      </SampleWorkbenchProvider>,
    );
    await flush();
    await flush();
    expect(document.querySelector('[data-testid="setCliSignIn-pi"]')).toBeNull();
    await act(async () => {
      view.getByTestId("setCliTest-pi").click();
    });
    await flush();
    const banner = view.getByTestId("setCliAuthBanner-pi");
    expect(banner.textContent).toContain("/login");
    expect(banner.textContent).not.toContain("in your terminal");
    expect(document.querySelector('[data-testid="setCliAuthSignIn-pi"]')).toBeNull();
  });
});
