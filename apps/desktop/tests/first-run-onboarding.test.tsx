// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "./render-utils";
import { errorHint, setInvoke, type BridgeResult } from "../src/bridge";
import { AuthGate, STORAGE_KEY } from "../src/components/AuthGate";
import { AccountFlyout } from "../src/components/AccountFlyout";
import { AccountDialog } from "../src/components/dialogs/accountDialog";
import { AssetDialog } from "../src/components/dialogs/assetDialog";
import { CalendarDialog } from "../src/components/dialogs/calendarDialog";
import { DialogHost } from "../src/components/dialogs/DialogHost";
import { SocialAuthDialog } from "../src/components/dialogs/socialAuthDialog";
import { WorkspaceDialog } from "../src/components/dialogs/workspaceDialog";
import { Sidebar } from "../src/components/Sidebar";
import { WorkbenchProvider, useWorkbenchData, useWorkbenchDispatch, useWorkbenchStore } from "../src/components/state/WorkbenchProvider";
import { createInitialWorkbenchData } from "../src/components/state/initial";
import { SocialStatusProvider } from "../src/components/state/socialStatus";
import { PublishConfirmModal } from "../src/components/ui/PublishConfirmModal";
import { CampaignsView } from "../src/components/views/campaigns";
import { HomeView } from "../src/components/views/home";
import { LibraryView } from "../src/components/views/library";
import { PersonaView } from "../src/components/views/persona";
import { ProjectView } from "../src/components/views/project";
import { SettingsView, saveApiProvider } from "../src/components/views/settings";
import { StudioView } from "../src/components/views/studio";
import { WorkflowsView } from "../src/components/views/workflows";
import { resetEnginesCacheForTests } from "../src/lib/engines";
import { createSampleWorkbenchData } from "./sample-fixture";

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
}

async function click(el: Element) {
  await act(async () => {
    (el as HTMLElement).click();
  });
}

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

beforeEach(() => {
  localStorage.clear();
  resetEnginesCacheForTests();
  setInvoke(async (command) => {
    if (command === "bridge_engine_list") return { ok: true, result: { engines: [] } } satisfies BridgeResult;
    if (command === "bridge_social_status") {
      return {
        ok: true,
        result: {
          platforms: [{ platform: "bluesky", status: "disconnected", handle: null, did: null, checked_at: null }],
        },
      } satisfies BridgeResult;
    }
    if (command === "bridge_engine_cli_scan") {
      return { ok: true, result: { scanned_at: "2026-12-28T10:00:00Z", clis: [] } } satisfies BridgeResult;
    }
    if (command === "bridge_draft_list") {
      return { ok: true, result: { drafts: [] } } satisfies BridgeResult;
    }
    if (command === "bridge_publish_history") {
      return { ok: true, result: { records: [] } } satisfies BridgeResult;
    }
    return { ok: true, result: {} } satisfies BridgeResult;
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Empty workspace and project persistence", () => {
  it("opens WorkspaceDialog without crashing when there are no workspaces", async () => {
    const empty = createInitialWorkbenchData();
    const view = render(
      <WorkbenchProvider initialData={empty}>
        <DialogHost>
          <WorkspaceDialog onClose={() => {}} />
        </DialogHost>
      </WorkbenchProvider>,
    );
    await flush();
    expect(view.getByTestId("dialog-workspaceDialog")).toBeTruthy();
    expect(view.getByTestId("createWorkspaceBtn")).toBeTruthy();
    expect(view.getByTestId("createProjectBtn")).toBeTruthy();
  });

  it("keeps projects created before the first workspace visible after creating that workspace", async () => {
    const empty = createInitialWorkbenchData();
    let latestData = empty;
    function Probe() {
      latestData = useWorkbenchData();
      return null;
    }
    const view = render(
      <WorkbenchProvider initialData={empty}>
        <Probe />
        <Sidebar active="home" onNavigate={() => {}} />
        <DialogHost>
          <WorkspaceDialog onClose={() => {}} />
        </DialogHost>
      </WorkbenchProvider>,
    );
    await flush();

    // Create a project while there is still no workspace (workspaceId === "").
    await act(async () => {
      setInputValue(view.getByTestId("newProjectNameInput") as HTMLInputElement, "First Essay");
    });
    await click(view.getByTestId("createProjectBtn"));
    await flush();
    expect(latestData.projects).toHaveLength(1);
    expect(latestData.projects[0].workspaceId).toBe("");

    // Now create the first space — the earlier project must be adopted and stay visible.
    await act(async () => {
      setInputValue(view.getByTestId("newWsNameInput") as HTMLInputElement, "Main Space");
    });
    await click(view.getByTestId("createWorkspaceBtn"));
    await flush();

    expect(latestData.workspaces).toHaveLength(1);
    expect(latestData.projects[0].workspaceId).toBe(latestData.workspaces[0].id);
    expect(view.getByTestId("workspace-project-" + latestData.projects[0].id)).toBeTruthy();
    expect(view.getByTestId("nav-project").textContent).toContain("First Essay");
  });

  it("uses neutral empty-state copy when no persona exists", () => {
    const empty = createInitialWorkbenchData();
    const view = render(
      <WorkbenchProvider initialData={empty}>
        <Sidebar active="home" onNavigate={() => {}} />
        <ProjectView />
      </WorkbenchProvider>,
    );
    expect(view.getByTestId("sidebar-projects-empty").textContent).toBe("No projects yet.");
    expect(view.getByTestId("project-empty-state").textContent).toContain("No projects yet");
    expect(view.getByTestId("project-empty-state").textContent).not.toContain("this persona");
  });
});

describe("No sample identities in production UI", () => {
  it("shows empty inputs and no demo switcher in AuthGate, AccountFlyout, AccountDialog, or AssetDialog", async () => {
    const empty = createInitialWorkbenchData();
    let capturedAuthName = "";
    const gateView = render(
      <AuthGate
        onSignIn={(auth) => {
          capturedAuthName = auth.user.name;
        }}
      />,
    );
    expect((gateView.getByTestId("auth-name-input") as HTMLInputElement).value).toBe("");
    expect((gateView.getByTestId("auth-email-input") as HTMLInputElement).value).toBe("");
    expect(document.body.textContent).not.toContain("Maya Lin");
    expect(document.body.textContent).not.toContain("Alex Chen");
    cleanup();

    // Blank AccountDialog save falls back to neutral "Local user".
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ auth: { signedIn: true, user: { name: "Someone", email: "", plan: "Local workspace", initial: "S" } } }),
    );
    const accView = render(<AccountDialog onClose={() => {}} />);
    await act(async () => {
      setInputValue(accView.getByTestId("accNameInput") as HTMLInputElement, "   ");
    });
    await click(accView.getByTestId("accSaveBtn"));
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
    expect(saved.auth.user.name).toBe("Local user");
    cleanup();

    // AccountFlyout has no Demo user switcher.
    function OpenFlyout() {
      const dispatch = useWorkbenchDispatch();
      return (
        <>
          <button type="button" data-testid="open-flyout" onClick={() => dispatch({ type: "ui/setAccountFlyout", open: true })}>
            open
          </button>
          <AccountFlyout />
        </>
      );
    }
    const flyoutView = render(
      <WorkbenchProvider initialData={empty}>
        <OpenFlyout />
      </WorkbenchProvider>,
    );
    await click(flyoutView.getByTestId("open-flyout"));
    expect(document.querySelector('[data-testid="flyoutSwitchUserBtn"]')).toBeNull();
    expect(document.body.textContent).not.toContain("Maya Lin");
    expect(document.body.textContent).not.toContain("Alex Chen");
    cleanup();

    // AssetDialog creates assets with neutral author.
    let latestData = empty;
    function Probe() {
      latestData = useWorkbenchData();
      return null;
    }
    const assetView = render(
      <WorkbenchProvider initialData={empty}>
        <Probe />
        <AssetDialog onClose={() => {}} />
      </WorkbenchProvider>,
    );
    await act(async () => {
      setInputValue(assetView.getByTestId("asset-title-input") as HTMLInputElement, "My Asset");
    });
    await click(assetView.getByTestId("asset-create"));
    expect(latestData.library[0].author).toBe("Local user");
    void capturedAuthName;
  });
});

describe("First-run Bluesky connection without a persona", () => {
  it("allows connecting Bluesky from Persona empty state and keeps Studio/Home in sync", async () => {
    let bskyConnected = false;
    setInvoke(async (command) => {
      if (command === "bridge_engine_list") return { ok: true, result: { engines: [] } } satisfies BridgeResult;
      if (command === "bridge_social_status") {
        return {
          ok: true,
          result: {
            platforms: [
              {
                platform: "bluesky",
                status: bskyConnected ? "connected" : "disconnected",
                handle: bskyConnected ? "creator.bsky.social" : null,
                did: bskyConnected ? "did:plc:creator" : null,
                checked_at: "2026-12-28T10:00:00Z",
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
                handle: "creator.bsky.social",
                did: "did:plc:creator",
                checked_at: "2026-12-28T10:00:00Z",
              },
            ],
          },
        } satisfies BridgeResult;
      }
      if (command === "bridge_draft_list") return { ok: true, result: { drafts: [] } } satisfies BridgeResult;
      if (command === "bridge_publish_history") return { ok: true, result: { records: [] } } satisfies BridgeResult;
      return { ok: true, result: {} } satisfies BridgeResult;
    });

    const empty = createInitialWorkbenchData();
    let latestStore: ReturnType<typeof useWorkbenchStore> | null = null;
    function Probe() {
      latestStore = useWorkbenchStore();
      return null;
    }

    const view = render(
      <WorkbenchProvider initialData={empty}>
        <SocialStatusProvider>
          <DialogHost>
            <Probe />
            <PersonaView />
            <HomeView />
            <StudioView />
          </DialogHost>
        </SocialStatusProvider>
      </WorkbenchProvider>,
    );
    await flush();

    expect(view.getByTestId("personaEmptyConnectBlueskyBtn")).toBeTruthy();
    expect(view.getByTestId("homeStepConnectBlueskyBtn")).toBeTruthy();

    await click(view.getByTestId("personaEmptyConnectBlueskyBtn"));
    await flush();

    await act(async () => {
      setInputValue(document.querySelector("#social-handle") as HTMLInputElement, "creator.bsky.social");
      setInputValue(document.querySelector("#social-app-password") as HTMLInputElement, "abcd-efgh-ijkl-mnop");
    });
    await click(view.getByTestId("social-connect-bluesky"));
    await flush();

    expect(view.getByTestId("personaEmptyBlueskyStatus").textContent).toContain("Connected");
    expect(view.getByTestId("home-step-destinations").textContent).toContain("1 connected");
    expect(latestStore!.data.studio.selectedPlatforms).toContain("bluesky");
  });

  it("validates empty fields and distinguishes failure categories in Bluesky dialog", async () => {
    setInvoke(async (command) => {
      if (command === "bridge_social_connect") {
        return {
          ok: false,
          code: -32000,
          message: "Credential store unavailable. Please try again later",
        } satisfies BridgeResult;
      }
      return { ok: true, result: {} } satisfies BridgeResult;
    });

    const view = render(
      <WorkbenchProvider initialData={createInitialWorkbenchData()}>
        <SocialAuthDialog onClose={() => {}} payload={{ platformId: "bluesky", personaId: "" }} />
      </WorkbenchProvider>,
    );

    // Empty handle rejected before invoking bridge.
    await click(view.getByTestId("social-connect-bluesky"));
    expect(view.getByTestId("social-auth-error").textContent).toContain("Enter your Bluesky handle");

    // Empty app password rejected before invoking bridge.
    await act(async () => {
      setInputValue(document.querySelector("#social-handle") as HTMLInputElement, "creator.bsky.social");
    });
    await click(view.getByTestId("social-connect-bluesky"));
    expect(view.getByTestId("social-auth-error").textContent).toContain("Enter your Bluesky app password");

    // Keyring failure shows credential store message, never generic CLI text.
    await act(async () => {
      setInputValue(document.querySelector("#social-app-password") as HTMLInputElement, "secret-pass");
    });
    await click(view.getByTestId("social-connect-bluesky"));
    await flush();
    expect(view.getByTestId("social-auth-error").textContent).toContain("Credential store is unavailable");
    expect(view.getByTestId("social-auth-error").textContent).not.toContain("secret-pass");
    expect(view.getByTestId("social-auth-error").textContent).not.toContain("CLI is not ready");
  });

  it("points PublishConfirmModal connect button to Persona instead of Settings", async () => {
    setInvoke(async (command) => {
      if (command === "bridge_publish_preflight") {
        return {
          ok: true,
          result: {
            ok: false,
            platform: "bluesky",
            account: null,
            connection: "disconnected",
            checks: [
              {
                id: "connection",
                ok: false,
                level: "block",
                message: "Bluesky is not connected. Connect your account in Persona before publishing.",
                detail: "not_connected",
              },
            ],
            graphemes: 5,
            grapheme_limit: 300,
            bytes: 5,
            byte_limit: 3000,
            links: [],
            text_sha256: "abc",
            draft_updated_at: "2026-12-28T10:00:00Z",
          },
        } satisfies BridgeResult;
      }
      return { ok: true, result: { text: "hello", updated_at: "2026-12-28T10:00:00Z" } } satisfies BridgeResult;
    });

    const view = render(
      <WorkbenchProvider initialData={createInitialWorkbenchData()}>
        <PublishConfirmModal draftId="draft-1" platforms={["bluesky"]} previewText="hello" onClose={() => {}} />
      </WorkbenchProvider>,
    );
    await flush();
    expect(view.getByTestId("publish-connect-bluesky-btn").textContent).toBe("Connect Bluesky in Persona");
  });
});

describe("Engine status, Studio empty prompt, and bridge error hints", () => {
  it("shows real CLI and API engine counts in Home step 1", async () => {
    setInvoke(async (command) => {
      if (command === "bridge_engine_list") {
        return {
          ok: true,
          result: {
            engines: [
              { kind: "cli", engine_id: "cli-claude", name: "Claude Code", installed: true },
              { kind: "api", engine_id: "byok-openai", name: "OpenAI", key_configured: true },
            ],
          },
        } satisfies BridgeResult;
      }
      return { ok: true, result: {} } satisfies BridgeResult;
    });

    const view = render(
      <WorkbenchProvider initialData={createInitialWorkbenchData()}>
        <HomeView />
      </WorkbenchProvider>,
    );
    await flush();
    expect(view.getByTestId("home-step-tools").textContent).toContain("1 CLI · 1 API");
  });

  it("blocks empty Studio write prompt with 'Enter a topic first'", async () => {
    let generateCalls = 0;
    setInvoke(async (command) => {
      if (command === "bridge_engine_list") {
        return {
          ok: true,
          result: {
            engines: [{ kind: "api", engine_id: "byok-openai", name: "OpenAI", key_configured: true }],
          },
        } satisfies BridgeResult;
      }
      if (command === "bridge_draft_generate") {
        generateCalls += 1;
      }
      if (command === "bridge_draft_list") return { ok: true, result: { drafts: [] } } satisfies BridgeResult;
      if (command === "bridge_publish_history") return { ok: true, result: { records: [] } } satisfies BridgeResult;
      return { ok: true, result: {} } satisfies BridgeResult;
    });

    const view = render(
      <WorkbenchProvider initialData={createInitialWorkbenchData()}>
        <StudioView />
      </WorkbenchProvider>,
    );
    await flush();
    await click(view.getByTestId("studioGenerateDraftBtn"));
    await flush();
    expect(generateCalls).toBe(0);
    expect(view.getByTestId("studioDraftError").textContent).toBe("Enter a topic first");
  });

  it("refreshes engine list when config save succeeds but secret save fails", async () => {
    let listCalls = 0;
    const toasts: string[] = [];
    setInvoke(async (command) => {
      if (command === "bridge_engine_config_save") return { ok: true, result: { saved: true } } satisfies BridgeResult;
      if (command === "bridge_engine_secret_set") {
        return { ok: false, code: -32000, message: "Keyring locked" } satisfies BridgeResult;
      }
      if (command === "bridge_engine_list") {
        listCalls += 1;
        return { ok: true, result: { engines: [] } } satisfies BridgeResult;
      }
      return { ok: true, result: {} } satisfies BridgeResult;
    });

    await saveApiProvider(
      "openai",
      "OpenAI",
      { baseUrl: "https://api.openai.com/v1", model: "gpt-5.2", secret: "sk-test-secret" },
      "wrong-pass",
      () => {},
      (action) => {
        if (action.type === "ui/toast" && action.text) toasts.push(action.text);
      },
    );
    expect(listCalls).toBeGreaterThanOrEqual(1);
    const toastJoined = toasts.join(" ");
    expect(toastJoined).not.toContain("sk-test-secret");
    expect(toastJoined).toContain("saving the API key failed");
  });

  it("preserves safe method-specific hints in errorHint()", () => {
    expect(errorHint(-32001, "Invalid sign-in credentials", "social.connect")).toBe("Invalid sign-in credentials");
    expect(errorHint(-32000, "Credential store unavailable", "social.connect")).toBe("Credential store unavailable");
    expect(
      errorHint(-32000, "Incorrect local passphrase or corrupted key file. Please try again", "engine.secret.unlock"),
    ).toBe("Incorrect local passphrase or corrupted key file. Please try again");
    expect(errorHint(-32000, "CLI engine was not found on this machine.", "draft.generate")).toBe(
      "CLI engine was not found on this machine.",
    );
  });

  it("uses honest CLI button labels and BYOK status badges in Settings", async () => {
    setInvoke(async (command) => {
      if (command === "bridge_engine_list") return { ok: true, result: { engines: [] } } satisfies BridgeResult;
      if (command === "bridge_engine_cli_scan") {
        return {
          ok: true,
          result: {
            scanned_at: "2026-12-28T10:00:00Z",
            clis: [
              {
                cli_id: "claude",
                name: "Claude Code",
                commands: ["claude"],
                group: "agent",
                org: "Anthropic",
                install_hint: "npm i -g @anthropic-ai/claude-code",
                status: "not_found",
                path: null,
                source: null,
                saved: false,
                engine_id: null,
                reason: null,
                version: null,
              },
            ],
          },
        } satisfies BridgeResult;
      }
      return { ok: true, result: {} } satisfies BridgeResult;
    });

    const view = render(
      <WorkbenchProvider initialData={createInitialWorkbenchData()}>
        <SettingsView />
      </WorkbenchProvider>,
    );
    await flush();
    // CV-140: no auto-install capability in fixture -> honest manual panel entry.
    expect(view.getByTestId("setCliInstall-claude").textContent).toBe("Install manually");
    expect(view.getByTestId("setProviderTabLocal").textContent).toBe("Local CLI (0)");

    await click(view.getByTestId("setProviderTabApi"));
    await flush();
    expect(view.getByTestId("setProviderTest").textContent).toBe("No key saved");
    await click(view.getByTestId("setProviderGetKey"));
    expect(view.getByTestId("setProviderGetKeyInfo").textContent).toContain("account dashboard");
  });
});

describe("Platform status consistency: Coming soon vs live-connectable Bluesky", () => {
  it("renders non-Bluesky platforms as Coming soon everywhere while preserving stored local notes", async () => {
    const sample = createSampleWorkbenchData();
    const activePer = sample.personas.find((p) => p.id === sample.activePersonaId)!;
    activePer.accounts = {
      ...(activePer.accounts ?? {}),
      instagram: { connected: false, handle: "@kept_ig", followers: "", isDefault: false },
      douyin: { connected: false, handle: "@kept_dy", followers: "", isDefault: false },
    };
    sample.studio.selectedPlatforms = ["bluesky", "instagram"];
    sample.plans = [
      {
        ...sample.plans[0],
        platforms: ["bluesky", "douyin", "telegram", "instagram"],
      },
    ];
    sample.settings.platformClis = [
      {
        id: "pcli-douyin",
        name: "Douyin CLI",
        destination: "douyin",
        ver: "1.0.0",
        status: "Ready",
        note: "sample",
      },
    ];

    const view = render(
      <WorkbenchProvider initialData={sample}>
        <SocialStatusProvider>
          <PersonaView />
          <StudioView />
          <HomeView />
          <CampaignsView />
          <WorkflowsView />
          <LibraryView />
          <CalendarDialog onClose={() => {}} payload={{ editingId: sample.calendar.events[0]?.id }} />
          <SocialAuthDialog onClose={() => {}} payload={{ platformId: "instagram" }} />
        </SocialStatusProvider>
      </WorkbenchProvider>,
    );
    await flush();

    const text = document.body.textContent ?? "";
    expect(text).not.toContain("Local note only · unverified");
    expect(text).not.toContain("Local record only · unverified");
    expect(text).not.toContain("Not linked");
    expect(text).not.toContain("Add note");
    expect(text).not.toContain("Edit note");
    expect(text).not.toContain("Save local note");
    expect(text).not.toContain("Remove note");
    expect(text).not.toContain("ready to connect");

    // Bluesky keeps green Connect button on Persona with no mock badge.
    expect(view.getByTestId("personaConnect-bluesky").className).toContain("pill-dark");
    expect(view.getByTestId("personaConnect-bluesky").textContent).toBe("Connect");

    // Studio & Home coming soon counts exclude live-connectable platforms (12 remaining).
    expect(text).toContain("0 connected · 10 coming soon");
    expect(view.getByTestId("home-step-destinations").textContent).toContain("10 more coming soon");

    // Workflows target pill title/aria-label uses Coming soon for unsupported platforms.
    const wfNonLive = document.querySelector('[data-testid="wfTarget-instagram"]');
    if (wfNonLive) {
      expect(wfNonLive.getAttribute("title")).toContain("Coming soon");
      expect(wfNonLive.getAttribute("aria-label")).toContain("Coming soon");
    }

    // Stored local note data in persona.accounts is untouched.
    expect(activePer.accounts.instagram.handle).toBe("@kept_ig");
    expect(activePer.accounts.douyin.handle).toBe("@kept_dy");

    // Non-Bluesky SocialAuthDialog is read-only Coming soon.
    expect(view.getByTestId("social-coming-soon-badge").textContent).toBe("Coming soon");
    expect(document.querySelector("#social-handle")).toBeNull();
    expect(view.getByTestId("social-close-btn")).toBeTruthy();

    // Library Setups tab displays Coming soon instead of raw "Ready".
    const setupsTab = document.querySelector('[data-lib-tab="setups"]') as HTMLElement;
    expect(setupsTab).toBeTruthy();
    await click(setupsTab);
    await flush();
    expect(document.body.textContent).toContain("Adapter setup");
    expect(document.body.textContent).toContain("Douyin CLI");
    expect(document.body.textContent).not.toContain("pcli-douyin");
    const douyinCard = Array.from(document.querySelectorAll("article")).find((a) =>
      a.textContent?.includes("Douyin CLI"),
    );
    expect(douyinCard?.textContent).toContain("Coming soon");
    expect(douyinCard?.textContent).not.toContain("Ready");
  });
});
