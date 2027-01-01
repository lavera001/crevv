import { afterEach, describe, expect, it, vi } from "vitest";
import { SampleWorkbenchProvider } from "./sample-fixture";
import { act, useEffect, useState } from "react";
import { cleanup, render } from "./render-utils";
import { setInvoke, type BridgeResult, type CliScanRow } from "../src/bridge";
import { SettingsView } from "../src/components/views/settings";
import { PersonaView } from "../src/components/views/persona";
import { CampaignsView } from "../src/components/views/campaigns";
import { StudioView } from "../src/components/views/studio";
import { HomeView } from "../src/components/views/home";
import { SocialAuthDialog } from "../src/components/dialogs/socialAuthDialog";
import {
  useWorkbenchDispatch,
  useWorkbenchStore,
} from "../src/components/state/WorkbenchProvider";
import {
  LOCAL_NOTE_BADGE,
  SocialStatusProvider,
} from "../src/components/state/socialStatus";
import { createSampleWorkbenchData as createInitialWorkbenchData } from "./sample-fixture";
import { buildEnvelope, stringifyEnvelope } from "../src/components/state/localSave";
import { workbenchReducer } from "../src/components/state/reducer";
import type { WorkbenchStore } from "../src/components/state/types";

const SENTINEL_SECRET = "sk-sentinel-must-never-leak-9876543210";
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  cleanup();
  setInvoke(async () => {
    throw new Error("bridge 未接入");
  });
});

function flush() {
  return act(async () => {
    await new Promise<void>((r) => setTimeout(r, 0));
    await new Promise<void>((r) => setTimeout(r, 0));
  });
}

function setInputValue(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

function makeCliRows(): CliScanRow[] {
  return [
    {
      cli_id: "antigravity",
      name: "Antigravity",
      commands: ["antigravity", "agy"],
      group: "agent",
      org: "Google Antigravity",
      install_hint: "Install Antigravity",
      status: "installed",
      path: "/Users/test/.local/bin/agy",
      source: "standard",
      saved: false,
      engine_id: null,
      reason: null,
      version: "1.9.0",
    },
    {
      cli_id: "claude",
      name: "Claude Code",
      commands: ["claude"],
      group: "agent",
      org: "Anthropic",
      install_hint: "npm install -g @anthropic-ai/claude-code",
      status: "not_found",
      path: null,
      source: null,
      saved: false,
      engine_id: null,
      reason: "Not found on PATH or standard install locations",
      version: null,
    },
    {
      cli_id: "pi",
      name: "Pi",
      commands: ["pi"],
      group: "agent",
      org: "Inflection",
      install_hint: "Install Pi",
      status: "found_not_launchable",
      path: "/usr/local/bin/pi",
      source: "standard",
      saved: false,
      engine_id: null,
      reason: "Broken symlink target",
      version: null,
    },
    {
      cli_id: "codex",
      name: "Codex CLI",
      commands: ["codex"],
      group: "agent",
      org: "OpenAI",
      install_hint: "npm install -g @openai/codex",
      status: "error",
      path: "/locked/dir",
      source: "path",
      saved: true,
      engine_id: "cli-codex",
      reason: "Directory unreadable",
      version: null,
    },
    {
      cli_id: "douyin-open-cli",
      name: "douyin-open-cli",
      commands: ["douyin-open-cli"],
      group: "platform",
      org: "Douyin",
      install_hint: "Install douyin-open-cli",
      destination: "douyin",
      status: "not_found",
      path: null,
      source: null,
      saved: false,
      engine_id: null,
      reason: "Not found on PATH",
      version: null,
    },
  ];
}

function StoreSpy({ onStore }: { onStore: (s: WorkbenchStore) => void }) {
  const store = useWorkbenchStore();
  useEffect(() => {
    onStore(store);
  }, [store, onStore]);
  return null;
}

describe("Core wiring: Settings Local CLI", () => {
  it("auto-scans, places Scan machine before Install, renders statuses, supports Use / Remove / Install copy", async () => {
    const captured: Array<{ command: string; args?: Record<string, unknown> }> = [];
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    setInvoke(async (command, args) => {
      captured.push({ command, args });
      if (command === "bridge_engine_cli_scan") {
        return {
          ok: true,
          result: { scanned_at: "2026-12-26T12:00:00Z", clis: makeCliRows() },
        } satisfies BridgeResult;
      }
      if (command === "bridge_engine_list") {
        return { ok: true, result: { engines: [] } } satisfies BridgeResult;
      }
      if (command === "bridge_engine_config_save") {
        return { ok: true, result: { saved: true } } satisfies BridgeResult;
      }
      if (command === "bridge_engine_config_delete") {
        return { ok: true, result: { deleted: true, secret_deleted: false } } satisfies BridgeResult;
      }
      return { ok: true, result: {} } satisfies BridgeResult;
    });

    const view = render(
      <SampleWorkbenchProvider>
        <SettingsView />
      </SampleWorkbenchProvider>,
    );
    await flush();

    // Scan machine button exists and appears BEFORE Install button in DOM order.
    const scanBtn = view.getByTestId("setCliScanMachine");
    const installBtn = view.getByTestId("setCliInstall-claude");
    expect(
      Boolean(scanBtn.compareDocumentPosition(installBtn) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);

    // Statuses & probed version rendered.
    expect(view.getByTestId("setCliVer-antigravity").textContent).toBe("1.9.0");
    expect(view.getByTestId("setCliStatus-antigravity").textContent).toBe("Installed");
    // CV-140: not_found rows read Not installed (install affordance beside it).
    expect(view.getByTestId("setCliStatus-claude").textContent).toBe("Not installed");
    expect(view.getByTestId("setCliStatus-pi").textContent).toBe("Broken") // CV-140 spec word for found_not_launchable;
    expect(view.getByTestId("setCliStatus-codex").textContent).toBe("Scan error");

    // Platform CLI row labels non-Bluesky entries as Coming soon with no mock local note badge.
    expect(document.body.textContent).toContain("Coming soon");
    expect(document.body.textContent).not.toContain(LOCAL_NOTE_BADGE);

    // Clicking a collapsed installed CLI row activates & saves it with set_active.
    await act(async () => {
      view.getByTestId("setCliSummary-antigravity").click();
    });
    await flush();
    const saveCall = captured.find((c) => c.command === "bridge_engine_config_save");
    expect(saveCall?.args).toEqual({
      params: {
        kind: "cli",
        engine_id: "cli-antigravity",
        cli_id: "antigravity",
        command: "/Users/test/.local/bin/agy",
        set_active: true,
      },
    });

    // Remove from Crevv lives under Advanced on the active card.
    await act(async () => {
      view.getByTestId("setCliAdvancedToggle-codex").click();
    });
    await flush();
    const removeBtn = view.getByTestId("setCliRemove-codex");
    expect(removeBtn.textContent).toContain("Remove from Crevv");
    await act(async () => {
      removeBtn.click();
    });
    await flush();
    const delCall = captured.find((c) => c.command === "bridge_engine_config_delete");
    expect(delCall?.args).toEqual({ params: { engine_id: "cli-codex" } });

    // CV-140: Install on a manual_only not_found row opens the honest
    // manual panel; Copy command copies the hint without saving/installing.
    const saveCountBefore = captured.filter((c) => c.command === "bridge_engine_config_save").length;
    await act(async () => {
      view.getByTestId("setCliInstall-claude").click();
    });
    await flush();
    expect(view.getByTestId("setCliManualPanel-claude")).toBeTruthy();
    await act(async () => {
      view.getByTestId("setCliManualCopy-claude").click();
    });
    await flush();
    expect(writeText).toHaveBeenCalledWith("npm install -g @anthropic-ai/claude-code");
    expect(captured.filter((c) => c.command === "bridge_engine_config_save").length).toBe(saveCountBefore);

    // Custom path is forwarded to engine.cli.scan.
    const customInput = view.getByTestId("setCliCustomPath-claude") as HTMLInputElement;
    await act(async () => {
      setInputValue(customInput, "/custom/bin/claude");
    });
    await act(async () => {
      view.getByTestId("setCliRescan").click();
    });
    await flush();
    const scanWithCustom = [...captured]
      .reverse()
      .find((c) => c.command === "bridge_engine_cli_scan");
    expect(scanWithCustom?.args).toEqual({
      params: { custom_paths: { claude: "/custom/bin/claude" }, force: true }, // CV-140 manual Rescan forces fresh scan
    });
  });
});

describe("Core wiring: BYOK secret leak protection & engine.list", () => {
  it("drives list & green dots from engine.list, removes via engine.config.delete, has no Reveal, and never leaks secret to store or localSave", async () => {
    let latestStore: WorkbenchStore | null = null;
    const captured: Array<{ command: string; args?: Record<string, unknown> }> = [];
    let engines = [
      {
        kind: "api",
        engine_id: "byok-openai",
        name: "https://api.openai.com/v1",
        model: "gpt-4o",
        key_configured: true,
      },
    ];

    setInvoke(async (command, args) => {
      captured.push({ command, args });
      if (command === "bridge_engine_list") {
        return { ok: true, result: { engines } } satisfies BridgeResult;
      }
      if (command === "bridge_engine_cli_scan") {
        return { ok: true, result: { scanned_at: "2026-12-26T12:00:00Z", clis: [] } } satisfies BridgeResult;
      }
      if (command === "bridge_engine_config_delete") {
        engines = [];
        return { ok: true, result: { deleted: true, secret_deleted: true } } satisfies BridgeResult;
      }
      return { ok: true, result: {} } satisfies BridgeResult;
    });

    const view = render(
      <SampleWorkbenchProvider>
        <StoreSpy onStore={(s) => { latestStore = s; }} />
        <SettingsView />
      </SampleWorkbenchProvider>,
    );
    await flush();

    await act(async () => {
      view.getByTestId("setProviderTabApi").click();
    });
    await flush();

    // Dot comes from engine.list key_configured, no Reveal button exists.
    expect(view.getByTestId("setProviderDot-openai")).toBeTruthy();
    expect(view.getByTestId("setSavedApiRow-byok-openai")).toBeTruthy();
    expect(document.querySelector('[data-testid="setProviderKeyShow"]')).toBeNull();
    expect(document.querySelector('[data-testid^="setKeyReveal-"]')).toBeNull();

    // Type sentinel secret into API key input.
    const keyInput = view.getByTestId("setProviderApiKey") as HTMLInputElement;
    expect(keyInput.type).toBe("password");
    await act(async () => {
      setInputValue(keyInput, SENTINEL_SECRET);
    });
    await flush();

    // Assert sentinel NEVER entered store state or localSave envelope.
    expect(latestStore).not.toBeNull();
    expect(JSON.stringify(latestStore)).not.toContain(SENTINEL_SECRET);
    const envelopeJson = stringifyEnvelope(buildEnvelope(latestStore!));
    expect(envelopeJson).not.toContain(SENTINEL_SECRET);

    // Even if someone dispatches updateProviderDraft with a secret directly, reducer strips it.
    const poisoned = workbenchReducer(latestStore!, {
      type: "settings/updateProviderDraft",
      providerId: "openai",
      patch: { secret: SENTINEL_SECRET, model: "gpt-4o-mini" },
    });
    expect(JSON.stringify(poisoned)).not.toContain(SENTINEL_SECRET);

    // And localSave strips any accidental secret inside providerDrafts.
    const manualStore: WorkbenchStore = {
      ...latestStore!,
      data: {
        ...latestStore!.data,
        settings: {
          ...latestStore!.data.settings,
          providerDrafts: { openai: { baseUrl: "https://api.openai.com/v1", secret: SENTINEL_SECRET } },
        } as WorkbenchStore["data"]["settings"],
      },
    };
    expect(stringifyEnvelope(buildEnvelope(manualStore))).not.toContain(SENTINEL_SECRET);

    // Remove calls engine.config.delete and refreshes engine.list.
    await act(async () => {
      view.getByTestId("setKeyRemove-byok-openai").click();
    });
    await flush();
    expect(captured.find((c) => c.command === "bridge_engine_config_delete")?.args).toEqual({
      params: { engine_id: "byok-openai" },
    });
    expect(document.querySelector('[data-testid="setSavedApiRow-byok-openai"]')).toBeNull();
  });
});

describe("Core wiring: site-wide social connection state", () => {
  it("boots with zero mock Connected platforms across initial data", () => {
    const initial = createInitialWorkbenchData();
    for (const persona of initial.personas) {
      const connectedCount = Object.values(persona.accounts ?? {}).filter((a) => a.connected).length;
      expect(connectedCount).toBe(0);
    }
    expect(initial.settings.installedClis).toEqual([]);
    expect(initial.settings.apiKeys).toEqual([]);
  });

  it("syncs Bluesky connect/disconnect across views and labels non-Bluesky local notes as neutral unverified", async () => {
    let bskyConnected = false;
    setInvoke(async (command) => {
      if (command === "bridge_social_status") {
        return {
          ok: true,
          result: {
            platforms: [
              {
                platform: "bluesky",
                status: bskyConnected ? "connected" : "disconnected",
                handle: bskyConnected ? "alice.bsky.social" : null,
                did: bskyConnected ? "did:plc:alice" : null,
                checked_at: "2026-12-26T12:00:00Z",
              },
            ],
          },
        } satisfies BridgeResult;
      }
      if (command === "bridge_social_connect") {
        bskyConnected = true;
        return {
          ok: true,
          result: {
            platforms: [
              {
                platform: "bluesky",
                status: "connected",
                handle: "alice.bsky.social",
                did: "did:plc:alice",
                checked_at: "2026-12-26T12:00:00Z",
              },
            ],
          },
        } satisfies BridgeResult;
      }
      if (command === "bridge_social_disconnect") {
        bskyConnected = false;
        return { ok: true, result: { disconnected: true, remote_deleted: true } } satisfies BridgeResult;
      }
      return { ok: true, result: {} } satisfies BridgeResult;
    });

    function SeedLocalNote({ children }: { children: React.ReactNode }) {
      const dispatch = useWorkbenchDispatch();
      const [ready, setReady] = useState(false);
      useEffect(() => {
        if (ready) return;
        dispatch({
          type: "social/setAccount",
          personaId: "per-maya",
          platformId: "instagram",
          account: { connected: false, handle: "@maya_local", followers: "", isDefault: false },
          syncStudio: false,
        });
        setReady(true);
      }, [dispatch, ready]);
      return ready ? <>{children}</> : null;
    }

    const view = render(
      <SampleWorkbenchProvider>
        <SocialStatusProvider>
          <SeedLocalNote>
            <PersonaView />
            <CampaignsView />
            <StudioView />
            <HomeView />
            <SocialAuthDialog onClose={() => {}} payload={{ platformId: "bluesky", personaId: "per-maya" }} />
          </SeedLocalNote>
        </SocialStatusProvider>
      </SampleWorkbenchProvider>,
    );
    await flush();

    // Zero connected before Bluesky connects, even though Instagram has a stored local note.
    // Stored local note is preserved in state, never rendered as a status badge.
    expect(view.getByTestId("persona-profile").textContent).toContain("0 connected channels");
    expect(document.body.textContent).not.toContain(LOCAL_NOTE_BADGE);
    expect(document.querySelector('[data-testid="home-local-notes"]')).toBeNull();
    expect(document.querySelector('[data-testid="studio-local-notes"]')).toBeNull();

    // Connect Bluesky via dialog -> updates Persona & connected count immediately.
    const handleInput = document.querySelector("#social-handle") as HTMLInputElement;
    const pwInput = document.querySelector("#social-app-password") as HTMLInputElement;
    await act(async () => {
      setInputValue(handleInput, "alice.bsky.social");
      setInputValue(pwInput, "app-pw-test");
    });
    await act(async () => {
      view.getByTestId("social-connect-bluesky").click();
    });
    await flush();

    expect(view.getByTestId("persona-profile").textContent).toContain("1 connected channels");
    expect(view.getByTestId("persona-group-0").textContent).toContain("alice.bsky.social");
  });
});
