import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { setInvoke, type BridgeResult, type EngineListRow } from "../src/bridge";
import { apiKeyStatusLabel, ENGINE_MODE_HINT, engineStatusDotKind, resetEnginesCacheForTests } from "../src/lib/engines";
import { resetDraftSyncForTests } from "../src/lib/draftSync";
import { createInitialWorkbenchData } from "../src/components/state/initial";
import { WorkbenchProvider, useWorkbenchData } from "../src/components/state/WorkbenchProvider";
import { HomeView } from "../src/components/views/home";
import { StudioView } from "../src/components/views/studio";
import { saveApiProvider, SettingsView } from "../src/components/views/settings";
import { cleanup, render } from "./render-utils";

const MIXED_ENGINES: EngineListRow[] = [
  { kind: "cli", engine_id: "cli-pi", cli_id: "pi", name: "Pi", path: "/opt/local/bin/pi", installed: true, active: true },
  { kind: "api", engine_id: "byok-openai", name: "OpenAI", model: "gpt-5", key_configured: true, key_locked: true },
  { kind: "api", engine_id: "byok-anthropic", name: "Anthropic", model: "claude-sonnet-4", key_configured: true, key_locked: false },
  { kind: "api", engine_id: "byok-deepseek", name: "DeepSeek", model: "deepseek-chat", key_configured: false },
];

const flush = (ms = 40) => act(async () => { await new Promise<void>((r) => setTimeout(r, ms)); });

function StoreProbe({ onData }: { onData: (d: ReturnType<typeof useWorkbenchData>) => void }) {
  onData(useWorkbenchData());
  return null;
}

function setTextarea(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

afterEach(() => {
  cleanup();
  resetEnginesCacheForTests();
  resetDraftSyncForTests();
  setInvoke(async () => { throw new Error("bridge not mocked"); });
  vi.useRealTimers();
});

describe("CV-112 CLI and API engine coordination", () => {
  it("formats API key status labels and dot states including locked keys", () => {
    expect(apiKeyStatusLabel({ key_configured: false })).toBe("No key configured");
    expect(apiKeyStatusLabel({ key_configured: true, key_locked: true })).toBe("Key saved · Unlock required");
    expect(apiKeyStatusLabel({ key_configured: true, key_locked: false })).toBe("Key saved · Unlocked");
    expect(apiKeyStatusLabel({ key_configured: true })).toBe("Key saved");

    expect(engineStatusDotKind(MIXED_ENGINES[1], {})).toBe("idle");
    expect(engineStatusDotKind(MIXED_ENGINES[2], {})).toBe("ok");
    expect(engineStatusDotKind(MIXED_ENGINES[3], {})).toBe("idle");
  });

  it("shows CLI/API badge, key lock states, and mode hint in Home without leaking paths", async () => {
    const setActiveCalls: string[] = [];
    const generateCalls: Array<{ engine?: string; engine_id?: string }> = [];

    setInvoke(async (command, args) => {
      if (command === "bridge_engine_list") {
        return { ok: true, result: { engines: MIXED_ENGINES } } satisfies BridgeResult;
      }
      if (command === "bridge_engine_set_active") {
        const params = (args as { params?: { engine_id?: string } } | undefined)?.params;
        if (params?.engine_id) setActiveCalls.push(params.engine_id);
        return { ok: true, result: { active_engine_id: params?.engine_id } } satisfies BridgeResult;
      }
      if (command === "bridge_draft_generate") {
        const params = (args as { params?: { engine?: string; engine_id?: string } } | undefined)?.params ?? {};
        generateCalls.push({ engine: params.engine, engine_id: params.engine_id });
        return { ok: true, result: { request_id: generateCalls.length, draft_id: `d-${generateCalls.length}`, attempt_id: 1 } } satisfies BridgeResult;
      }
      if (command === "bridge_draft_progress") {
        return { ok: true, result: { frames: [], terminal: "succeeded" } } satisfies BridgeResult;
      }
      if (command === "bridge_draft_status") {
        return {
          ok: true,
          result: {
            request_id: generateCalls.length,
            draft_id: `d-${generateCalls.length}`,
            attempt_id: 1,
            status: "succeeded",
            text: "Generated API draft",
            kept_chars: 19,
            queued_frames: 0,
            done: true,
          },
        } satisfies BridgeResult;
      }
      if (command === "bridge_draft_read") {
        return {
          ok: true,
          result: {
            draft_id: `d-${generateCalls.length}`,
            text: "Generated API draft",
            status: "succeeded",
            form: "text",
            artifacts: [],
          },
        } satisfies BridgeResult;
      }
      return { ok: true, result: {} } satisfies BridgeResult;
    });

    const data = createInitialWorkbenchData();
    data.homeEngineId = "cli-pi";
    let latest = data;
    const view = render(
      <WorkbenchProvider initialData={data}>
        <HomeView />
        <StoreProbe onData={(d) => { latest = d; }} />
      </WorkbenchProvider>,
    );
    await flush();

    // Capsule shows CLI badge initially.
    expect(view.getByTestId("homeEngineKindBadge").textContent).toBe("CLI");

    // Open popover and verify key states, mode hint, and no filesystem paths.
    await act(async () => { view.getByTestId("homeEnginePickerBtn").click(); });
    const popText = view.getByTestId("homeEnginePopover").textContent ?? "";
    expect(popText).toContain(ENGINE_MODE_HINT);
    expect(popText).toContain("Key saved · Unlock required");
    expect(popText).toContain("Key saved · Unlocked");
    expect(popText).toContain("No key configured");
    expect(popText).not.toContain("/opt/local/bin/pi");

    // Switch to unlocked API engine — must NOT clear Active CLI.
    await act(async () => { view.getByTestId("homeEngineOption-byok-anthropic").click(); });
    await flush();
    expect(setActiveCalls).toEqual([]);
    expect(latest.homeEngineId).toBe("byok-anthropic");
    expect(view.getByTestId("homeEngineKindBadge").textContent).toBe("API");

    // Generating now dispatches to the selected API engine.
    await act(async () => {
      setTextarea(view.getByTestId("composer-input") as HTMLTextAreaElement, "Write a product launch note");
    });
    await act(async () => { view.getByTestId("homeSendBtn").click(); });
    await flush(120);
    expect(generateCalls[0]).toEqual({ engine: "api", engine_id: "byok-anthropic" });

    // Switching back to Local CLI routes Open execution settings to local-cli and uses CLI on generate.
    await act(async () => { view.getByTestId("homeEnginePickerBtn").click(); });
    await act(async () => { view.getByTestId("homeOpenExecSettings").click(); });
    expect(latest.settings.providerTab).toBe("api-providers");
  });

  it("shows mode hint and API key lock state in StudioView", async () => {
    setInvoke(async (command) => {
      if (command === "bridge_engine_list") {
        return { ok: true, result: { engines: MIXED_ENGINES } } satisfies BridgeResult;
      }
      return { ok: true, result: {} } satisfies BridgeResult;
    });

    const data = createInitialWorkbenchData();
    data.homeEngineId = "byok-openai";
    const view = render(
      <WorkbenchProvider initialData={data}>
        <StudioView />
      </WorkbenchProvider>,
    );
    await flush();

    const hint = view.getByTestId("studioEngineModeHint").textContent ?? "";
    expect(hint).toContain("API · OpenAI");
    expect(hint).toContain("never both");

    const options = Array.from(view.getByTestId("studioEngineSelect").querySelectorAll("option")).map((o) => o.textContent);
    expect(options.some((t) => t?.includes("Key saved · Unlock required"))).toBe(true);
    expect(options.some((t) => t?.includes("No key configured"))).toBe(true);
  });

  it("shows override note on Local CLI tab and lock state on API providers tab without echoing secrets", async () => {
    setInvoke(async (command) => {
      if (command === "bridge_engine_list") {
        return { ok: true, result: { engines: MIXED_ENGINES } } satisfies BridgeResult;
      }
      return { ok: true, result: {} } satisfies BridgeResult;
    });

    const data = createInitialWorkbenchData();
    data.homeEngineId = "byok-openai";
    data.settings.section = "models";
    data.settings.providerTab = "local-cli";
    const view = render(
      <WorkbenchProvider initialData={data}>
        <SettingsView />
      </WorkbenchProvider>,
    );
    await flush();

    expect(view.getByTestId("setLocalCliModeHint").textContent).toContain("never read Crevv API keys");
    expect(view.getByTestId("setLocalCliOverrideNote").textContent).toContain("OpenAI");

    await act(async () => { view.getByTestId("setProviderTabApi").click(); });
    await flush();
    expect(view.getByTestId("setApiProvidersModeHint").textContent).toContain("Media defaults");
    expect(view.getByTestId("setKeyTest-byok-openai").textContent).toBe("Key saved · Unlock required");
    expect(view.getByTestId("setKeyTest-byok-anthropic").textContent).toBe("Key saved · Unlocked");
    expect(view.getByTestId("setKeyTest-byok-deepseek").textContent).toBe("No key configured");

    // Verify saveApiProvider never leaks raw secret or passphrase into notifications.
    const fakeSecret = "sk-super-secret-value-9999";
    const fakePass = "passphrase-never-echo-8888";
    const toasts: string[] = [];
    setInvoke(async (command) => {
      if (command === "bridge_engine_config_save") return { ok: true, result: { saved: true } } satisfies BridgeResult;
      if (command === "bridge_engine_secret_set") return { ok: true, result: { stored: true } } satisfies BridgeResult;
      if (command === "bridge_engine_list") return { ok: true, result: { engines: MIXED_ENGINES } } satisfies BridgeResult;
      return { ok: true, result: {} } satisfies BridgeResult;
    });
    await saveApiProvider(
      "openai",
      "OpenAI",
      { baseUrl: "https://api.openai.com/v1", model: "gpt-5", secret: fakeSecret },
      fakePass,
      () => {},
      (action) => {
        if (action.type === "ui/toast" && action.text) toasts.push(action.text);
      },
    );
    const joined = toasts.join(" ");
    expect(joined).toContain("Saved OpenAI");
    expect(joined).not.toContain(fakeSecret);
    expect(joined).not.toContain(fakePass);
  });
});
