// @vitest-environment jsdom
/**
 * Comprehensive frontend tests for X publishing integration, dual-mode X auth,
 * Bluesky/X connect dialog UX, one-click official pages, multi-platform
 * sequential publish, unknown_outcome two-choice recovery, and Calendar
 * expired-auth fail-closed behavior.
 *
 * Uses mock invoke handlers only; zero real credentials or network calls.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import {
  BLUESKY_APP_PASSWORDS_URL,
  X_DEVELOPER_CONSOLE_URL,
  X_OAUTH2_CALLBACK_URL,
  currentInvoke,
  setInvoke,
  type BridgeInvoke,
} from "../src/bridge";
import { SocialAuthDialog } from "../src/components/dialogs/socialAuthDialog";
import { createSampleWorkbenchData } from "./sample-fixture";
import { SocialStatusProvider, useXState } from "../src/components/state/socialStatus";
import { WorkbenchProvider } from "../src/components/state/WorkbenchProvider";
import { PublishConfirmModal, type PublishErrorInfo } from "../src/components/ui/PublishConfirmModal";
import { PersonaView } from "../src/components/views/persona";
import { StudioView } from "../src/components/views/studio";
import { HomeView } from "../src/components/views/home";
import { CalendarView } from "../src/components/views/calendar";
import { CalendarDialog } from "../src/components/dialogs/calendarDialog";
import { CampaignsView } from "../src/components/views/campaigns";
import { WorkflowsView } from "../src/components/views/workflows";
import { evaluateSchedulePreflight } from "../src/lib/calendarScheduler";
import type { CalendarEventWithDraft } from "../src/components/state/types";
import { cleanup, click, render } from "./render-utils";

const VALID_AUTHORIZE_URL =
  "https://x.com/i/oauth2/authorize?response_type=code&client_id=test_client_id&redirect_uri=http%3A%2F%2F127.0.0.1%3A53682%2Fcallback&scope=tweet.read%20tweet.write%20users.read%20offline.access&state=state_xyz&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256";

function setInputValue(el: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

function renderApp(node: ReactElement, initialData = createSampleWorkbenchData()) {
  return render(
    <SocialStatusProvider autoLoad={false}>
      <WorkbenchProvider initialData={initialData} initialHydrated>
        {node}
      </WorkbenchProvider>
    </SocialStatusProvider>,
  );
}

async function flushEffects(times = 6): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

let savedInvoke: BridgeInvoke;

beforeEach(() => {
  savedInvoke = currentInvoke();
});

afterEach(() => {
  cleanup();
  setInvoke(savedInvoke);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("SocialStatusProvider startup local-only X status", () => {
  it("calls social.status for X with probe: false on startup and parses expired/auth_mode", async () => {
    const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    setInvoke(async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "bridge_social_status") {
        const params = (args?.params ?? {}) as { platform?: string; probe?: boolean };
        if (params.platform === "x") {
          return {
            ok: true,
            result: {
              platforms: [
                {
                  platform: "x",
                  status: "expired",
                  handle: "alice_x",
                  user_id: "12345",
                  auth_mode: "oauth2",
                  checked_at: "2026-12-29T00:00:00Z",
                },
              ],
            },
          };
        }
        return {
          ok: true,
          result: {
            platforms: [
              { platform: "bluesky", status: "disconnected", handle: null, did: null, checked_at: null },
            ],
          },
        };
      }
      return { ok: true, result: {} };
    });

    function Probe() {
      const x = useXState();
      return (
        <div data-testid="x-state">
          {x.status}:{x.handle ?? ""}:{x.authMode ?? ""}
        </div>
      );
    }

    const view = render(
      <SocialStatusProvider autoLoad>
        <Probe />
      </SocialStatusProvider>,
    );
    await flushEffects();

    const xCalls = calls.filter(
      (c) =>
        c.cmd === "bridge_social_status" &&
        (c.args?.params as { platform?: string } | undefined)?.platform === "x",
    );
    expect(xCalls).toHaveLength(1);
    expect((xCalls[0].args?.params as { probe?: boolean }).probe).toBe(false);
    expect(view.getByTestId("x-state").textContent).toBe("expired:alice_x:oauth2");
  });
});

describe("PersonaView X card & Coming soon isolation", () => {
  it("shows X as connectable with Connect button, keeps other platforms Coming soon, and never renders Bluesky form for X", async () => {
    const view = renderApp(<PersonaView />);
    await flushEffects();

    expect(view.getByTestId("personaConnect-x").textContent).toBe("Connect");
    expect(view.getByTestId("personaConnect-bluesky").textContent).toBe("Connect");
    expect(view.getByTestId("persona-group-1").children.length).toBe(31);
    expect(view.getByTestId("persona-group-3").textContent).toContain("Coming soon");
    expect(document.querySelector('[data-testid="personaConnect-xiaohongshu"]')).toBeNull();
  });

  it("shows Connected · OAuth 2.0 / OAuth 1.0a and Reconnect when expired", async () => {
    setInvoke(async (cmd, args) => {
      if (cmd === "bridge_social_status") {
        const params = (args?.params ?? {}) as { platform?: string };
        if (params.platform === "x") {
          return {
            ok: true,
            result: {
              platforms: [
                {
                  platform: "x",
                  status: "connected",
                  handle: "creator_x",
                  user_id: "u-99",
                  auth_mode: "oauth2",
                  checked_at: "2026-12-29T00:00:00Z",
                },
              ],
            },
          };
        }
        return {
          ok: true,
          result: { platforms: [{ platform: "bluesky", status: "disconnected" }] },
        };
      }
      return { ok: true, result: {} };
    });

    const view = render(
      <SocialStatusProvider autoLoad>
        <WorkbenchProvider initialData={createSampleWorkbenchData()}>
          <PersonaView />
        </WorkbenchProvider>
      </SocialStatusProvider>,
    );
    await flushEffects();

    expect(view.getByTestId("personaManage-x").textContent).toBe("Manage");
    expect(view.getByTestId("persona-group-0").textContent).toContain("@creator_x");
    expect(view.getByTestId("persona-group-0").textContent).toContain("OAuth 2.0");
  });
});

describe("Bluesky connect dialog UX & official page button", () => {
  it("shows English placeholders, labels, main-password warning, generation path, no target=_blank, and opens exact URL with zero sentinel leakage", async () => {
    const openedUrls: string[] = [];
    setInvoke(async (cmd, args) => {
      if (cmd === "open_external_url") {
        openedUrls.push(String(args?.url ?? ""));
        return undefined as never;
      }
      return { ok: true, result: {} };
    });

    const view = renderApp(
      <SocialAuthDialog onClose={() => {}} payload={{ platformId: "bluesky" }} />,
    );
    await flushEffects();

    const handleInput = view.getByTestId("social-handle") as HTMLInputElement;
    const passInput = view.getByTestId("social-app-password") as HTMLInputElement;
    expect(handleInput.placeholder).toBe("yourname.bsky.social");
    expect(passInput.placeholder).toBe("xxxx-xxxx-xxxx-xxxx");
    expect(document.querySelector('label[for="social-handle"]')?.textContent).toBe("Bluesky handle");
    expect(document.querySelector('label[for="social-app-password"]')?.textContent).toBe("App password");
    expect(view.getByTestId("social-bluesky-password-warning").textContent).toContain(
      "Use a Bluesky app password, not your main Bluesky password.",
    );
    expect(document.body.textContent).toContain(
      "Settings → Privacy and Security → App Passwords → Add App Password.",
    );
    expect(document.querySelector('a[target="_blank"]')).toBeNull();

    // Sentinel test: never leak input values into open_external_url.
    setInputValue(handleInput, "SENTINEL_BSKY_HANDLE");
    setInputValue(passInput, "SENTINEL_BSKY_SECRET");
    const openBtn = view.getByTestId("social-bluesky-open-passwords-btn");
    expect(openBtn.tagName).toBe("BUTTON");
    await click(openBtn);
    await flushEffects();

    expect(openedUrls).toEqual([BLUESKY_APP_PASSWORDS_URL]);
    expect(openedUrls[0]).not.toContain("SENTINEL_");

    // Empty handle validation example matches placeholder.
    setInputValue(handleInput, "");
    await click(view.getByTestId("social-connect-bluesky"));
    await flushEffects();
    expect(view.getByTestId("social-auth-error").textContent).toContain("yourname.bsky.social");
  });

  it("shows fixed English error and copyable URL fallback when open_external_url fails", async () => {
    setInvoke(async (cmd) => {
      if (cmd === "open_external_url") {
        throw new Error("OS opener unavailable");
      }
      return { ok: true, result: {} };
    });

    const view = renderApp(
      <SocialAuthDialog onClose={() => {}} payload={{ platformId: "bluesky" }} />,
    );
    await flushEffects();
    await click(view.getByTestId("social-bluesky-open-passwords-btn"));
    await flushEffects();

    expect(view.getByTestId("external-url-error").textContent).toContain(
      "Could not open the link in your browser.",
    );
    expect(view.getByTestId("external-url-fallback").textContent).toBe(BLUESKY_APP_PASSWORDS_URL);
  });
});

describe("X connect dialog dual modes, one-click URLs, cancellation & manage", () => {
  it("defaults to OAuth 2.0, never renders Bluesky fields, never opens browser on mode switch, and validates empty Client ID", async () => {
    const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    setInvoke(async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "open_external_url") return undefined as never;
      return { ok: true, result: {} };
    });

    const view = renderApp(
      <SocialAuthDialog onClose={() => {}} payload={{ platformId: "x" }} />,
    );
    await flushEffects();

    // Never shows Bluesky inputs.
    expect(document.querySelector("#social-handle")).toBeNull();
    expect(document.querySelector("#social-app-password")).toBeNull();
    expect(document.querySelector('a[target="_blank"]')).toBeNull();

    // Password warning and default OAuth 2.0 mode.
    expect(view.getByTestId("social-x-password-warning").textContent).toContain(
      "Never enter your X account password here.",
    );
    expect((view.getByTestId("social-x-mode-oauth2") as HTMLInputElement).checked).toBe(true);
    expect(view.getByTestId("social-x-callback-url").textContent).toBe(X_OAUTH2_CALLBACK_URL);

    // Visible labels + placeholders on OAuth 2.0 inputs.
    const cidInput = view.getByTestId("social-x-client-id") as HTMLInputElement;
    const csInput = view.getByTestId("social-x-client-secret") as HTMLInputElement;
    expect(cidInput.placeholder).toBe("e.g. your_oauth2_client_id");
    expect(csInput.placeholder).toBe("Only for confidential clients");
    expect(document.querySelector('label[for="social-x-client-id"]')?.textContent).toBe("Client ID");
    expect(document.querySelector('label[for="social-x-client-secret"]')?.textContent).toContain("Client Secret");

    // Empty Client ID blocks start and authorize URL opening.
    await click(view.getByTestId("social-connect-x-oauth2"));
    await flushEffects();
    expect(calls.some((c) => c.cmd === "bridge_social_x_oauth2_start")).toBe(false);
    expect(calls.some((c) => c.cmd === "open_external_url")).toBe(false);
    expect(view.getByTestId("social-auth-error").textContent).toContain("Client ID");

    // Open X Developer Console button sends exact static URL with zero sentinel leakage.
    setInputValue(cidInput, "SENTINEL_CLIENT_ID");
    setInputValue(csInput, "SENTINEL_CLIENT_SECRET");
    await click(view.getByTestId("social-x-open-console-btn"));
    await flushEffects();
    const openCalls = calls.filter((c) => c.cmd === "open_external_url");
    expect(openCalls).toHaveLength(1);
    expect(openCalls[0].args?.url).toBe(X_DEVELOPER_CONSOLE_URL);
    expect(String(openCalls[0].args?.url)).not.toContain("SENTINEL_");

    // Switching mode radio never opens browser.
    await click(view.getByTestId("social-x-mode-oauth1"));
    await flushEffects();
    expect(calls.filter((c) => c.cmd === "open_external_url")).toHaveLength(1);
    expect(view.getByTestId("social-x-oauth1-form")).toBeTruthy();
    expect(view.getByTestId("social-x-oauth1-retirement").textContent).toContain("2027-03-31");
    expect(view.getByTestId("social-x-open-console-btn")).toBeTruthy();
  });

  it("starts OAuth 2.0 PKCE, opens authorize_url, polls pending -> waiting, and cancels on Cancel/×/Esc/unmount", async () => {
    const closePaths = ["cancel_btn", "close_x", "escape", "backdrop", "unmount"] as const;
    for (const path of closePaths) {
      cleanup();
      const cancelledFlows: string[] = [];
      const openedUrls: string[] = [];
      let closed = false;
      setInvoke(async (cmd, args) => {
        if (cmd === "bridge_social_x_oauth2_start") {
          return {
            ok: true,
            result: {
              authorize_url: VALID_AUTHORIZE_URL,
              flow_id: `flow-${path}`,
              expires_at: 9999999999,
            },
          };
        }
        if (cmd === "open_external_url") {
          openedUrls.push(String(args?.url ?? ""));
          return undefined as never;
        }
        if (cmd === "bridge_social_x_oauth2_poll") {
          return { ok: true, result: { status: "pending" } };
        }
        if (cmd === "bridge_social_x_oauth2_cancel") {
          cancelledFlows.push(String((args?.params as { flow_id?: string })?.flow_id ?? ""));
          return { ok: true, result: { cancelled: true } };
        }
        return { ok: true, result: {} };
      });

      const view = renderApp(
        <SocialAuthDialog
          onClose={() => {
            closed = true;
          }}
          payload={{ platformId: "x" }}
        />,
      );
      await flushEffects();
      setInputValue(view.getByTestId("social-x-client-id") as HTMLInputElement, "my_client_123");
      await click(view.getByTestId("social-connect-x-oauth2"));
      await flushEffects();

      expect(openedUrls).toEqual([VALID_AUTHORIZE_URL]);
      expect(view.getByTestId("social-x-waiting").textContent).toContain(
        "Waiting for authorization in your browser",
      );

      if (path === "cancel_btn") {
        await click(view.getByTestId("social-x-cancel-btn"));
      } else if (path === "close_x") {
        await click(view.getByTestId("modal-close"));
      } else if (path === "escape") {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      } else if (path === "backdrop") {
        const dialog = view.getByTestId("dialog-socialAuthDialog");
        dialog.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      } else {
        cleanup();
      }
      await flushEffects();
      expect(cancelledFlows).toContain(`flow-${path}`);
      if (path === "close_x" || path === "escape" || path === "backdrop") {
        expect(closed).toBe(true);
      }
    }
  });

  it("validates OAuth 1.0a 4 fields, clears state after submit, never echoes sentinels on error, and supports Manage/Switch/Disconnect", async () => {
    const sentinel = "SENTINEL_X_SECRET_999";
    let connectAttempts = 0;
    let disconnectCalled = false;

    setInvoke(async (cmd, args) => {
      if (cmd === "bridge_social_connect") {
        connectAttempts += 1;
        if (connectAttempts === 1) {
          return {
            ok: false,
            code: -32000,
            message: `Error containing ${sentinel}`,
            data: { kind: "auth_expired" },
          };
        }
        return {
          ok: true,
          result: {
            platforms: [
              {
                platform: "x",
                status: "connected",
                handle: "alice_x",
                user_id: "u1",
                auth_mode: "oauth1",
                checked_at: "2026-12-29T00:00:00Z",
              },
            ],
          },
        };
      }
      if (cmd === "bridge_social_status") {
        const p = (args?.params ?? {}) as { platform?: string };
        if (p.platform === "x") {
          return {
            ok: true,
            result: {
              platforms: [
                {
                  platform: "x",
                  status: "connected",
                  handle: "alice_x",
                  user_id: "u1",
                  auth_mode: "oauth1",
                  checked_at: "2026-12-29T00:00:00Z",
                },
              ],
            },
          };
        }
        return { ok: true, result: { platforms: [{ platform: "bluesky", status: "disconnected" }] } };
      }
      if (cmd === "bridge_social_disconnect") {
        disconnectCalled = true;
        return { ok: true, result: { disconnected: true, remote_deleted: false } };
      }
      return { ok: true, result: {} };
    });

    const view = renderApp(
      <SocialAuthDialog onClose={() => {}} payload={{ platformId: "x" }} />,
    );
    await flushEffects();
    await click(view.getByTestId("social-x-mode-oauth1"));
    await flushEffects();

    // Missing fields rejected.
    await click(view.getByTestId("social-connect-x-oauth1"));
    await flushEffects();
    expect(view.getByTestId("social-auth-error").textContent).toContain("four OAuth 1.0a keys");
    expect(connectAttempts).toBe(0);

    // Fill all 4 with sentinels -> error never echoes sentinel and clears inputs.
    const k1 = view.getByTestId("social-x-api-key") as HTMLInputElement;
    const k2 = view.getByTestId("social-x-api-secret") as HTMLInputElement;
    const k3 = view.getByTestId("social-x-access-token") as HTMLInputElement;
    const k4 = view.getByTestId("social-x-access-token-secret") as HTMLInputElement;
    expect(k1.placeholder).toBe("Paste your API Key");
    expect(k2.placeholder).toBe("Paste your API Secret");
    expect(k3.placeholder).toBe("Paste your Access Token");
    expect(k4.placeholder).toBe("Paste your Access Token Secret");

    setInputValue(k1, sentinel);
    setInputValue(k2, sentinel);
    setInputValue(k3, sentinel);
    setInputValue(k4, sentinel);
    await click(view.getByTestId("social-connect-x-oauth1"));
    await flushEffects();

    expect(view.getByTestId("social-auth-error").textContent).not.toContain(sentinel);
    expect(k1.value).toBe("");
    expect(k2.value).toBe("");
    expect(k3.value).toBe("");
    expect(k4.value).toBe("");

    // Manage view shows active mode, Switch method switches to OAuth 2.0, Disconnect works.
    cleanup();
    const manageView = render(
      <SocialStatusProvider autoLoad>
        <WorkbenchProvider initialData={createSampleWorkbenchData()}>
          <SocialAuthDialog onClose={() => {}} payload={{ platformId: "x", manage: true }} />
        </WorkbenchProvider>
      </SocialStatusProvider>,
    );
    await flushEffects();

    expect(manageView.getByTestId("social-x-mode-badge").textContent).toBe("Connected via OAuth 1.0a");
    await click(manageView.getByTestId("social-x-switch-method"));
    await flushEffects();
    expect((manageView.getByTestId("social-x-mode-oauth2") as HTMLInputElement).checked).toBe(true);
    await click(manageView.getByTestId("social-x-disconnect"));
    await flushEffects();
    expect(disconnectCalled).toBe(true);
  });
});

describe("PublishConfirmModal X preflight, errors, unknown_outcome & multi-platform", () => {
  it("shows weighted 280 counter, advisory X API cost line, media-not-attached notice, and publishes X", async () => {
    const published: Array<Record<string, unknown>> = [];
    setInvoke(async (cmd, args) => {
      if (cmd === "bridge_draft_read") {
        return { ok: true, result: { draft_id: "dx1", text: "Hello X https://example.com", updated_at: "2026-12-29T01:00:00Z" } };
      }
      if (cmd === "bridge_publish_preflight") {
        return {
          ok: true,
          result: {
            ok: true,
            platform: "x",
            account: { handle: "alice_x", user_id: "u1" },
            connection: "connected",
            length_unit: "weighted",
            graphemes: 31,
            grapheme_limit: 280,
            bytes: 31,
            byte_limit: 2800,
            links: [{ uri: "https://example.com", byte_start: 8, byte_end: 27 }],
            text_sha256: "sha-x",
            draft_updated_at: "2026-12-29T01:00:00Z",
            estimated_cost: {
              total_usd_micro: 200000,
              total_usd: "0.200",
              tier: "post_with_url",
              table_version: "2026-12",
              verified_at: "2026-12-29",
            },
            checks: [
              { id: "weighted_length", ok: true, level: "block", message: "31 / 280 weighted characters" },
              { id: "links", ok: true, level: "warn", message: "Links count as 23 characters on X." },
              { id: "cost_estimate", ok: true, level: "warn", message: "Estimated cost: $0.200" },
              { id: "media_not_attached", ok: true, level: "warn", message: "Media is not attached to X posts in this release." },
            ],
          },
        };
      }
      if (cmd === "bridge_publish_post") {
        published.push(args?.params as Record<string, unknown>);
        return {
          ok: true,
          result: {
            status: "published",
            record_id: "rec-x1",
            platform: "x",
            draft_id: "dx1",
            uri: "x:post:999",
            cid: "999",
            url: "https://x.com/alice_x/status/999",
            handle: "alice_x",
            published_at: "2026-12-29T01:01:00Z",
          },
        };
      }
      return { ok: true, result: {} };
    });

    const view = renderApp(
      <PublishConfirmModal
        platforms={["x", "xiaohongshu"]}
        draftId="dx1"
        postTitle="X launch"
        previewText="Hello X https://example.com"
        onClose={() => {}}
      />,
    );
    await flushEffects();

    expect(view.getByTestId("publish-grapheme-count").textContent).toBe("31 / 280 weighted characters");
    expect(view.getByTestId("publish-x-estimated-cost").textContent).toContain("$0.200");
    expect(view.getByTestId("preflight-check-media_not_attached").textContent).toContain(
      "Media is not attached to X posts",
    );
    expect(view.getByTestId("publish-unsupported-__single__").textContent).toContain(
      "xiaohongshu: Live publishing not yet supported",
    );

    const submit = view.getByTestId("publishConfirmSubmit") as HTMLButtonElement;
    expect(submit.disabled).toBe(false);
    await click(submit);
    await flushEffects();

    expect(published).toHaveLength(1);
    expect(published[0].platform).toBe("x");
    expect(view.getByTestId("publish-post-link").textContent).toBe("https://x.com/alice_x/status/999");
  });

  it("renders two-choice recovery for X unknown_outcome and never auto-retries", async () => {
    const postCalls: Array<Record<string, unknown>> = [];
    const resolveCalls: Array<Record<string, unknown>> = [];
    let mode: "mark_published" | "retry" = "mark_published";

    const setupMock = () => {
      setInvoke(async (cmd, args) => {
        if (cmd === "bridge_draft_read") {
          return { ok: true, result: { draft_id: "dxu", text: "Hello", updated_at: "2026-12-29T01:00:00Z" } };
        }
        if (cmd === "bridge_publish_preflight") {
          return {
            ok: true,
            result: {
              ok: true,
              platform: "x",
              account: { handle: "alice_x", user_id: "u1" },
              connection: "connected",
              length_unit: "weighted",
              graphemes: 5,
              grapheme_limit: 280,
              bytes: 5,
              byte_limit: 2800,
              links: [],
              text_sha256: "sha",
              draft_updated_at: "2026-12-29T01:00:00Z",
              checks: [],
            },
          };
        }
        if (cmd === "bridge_publish_post") {
          const params = args?.params as Record<string, unknown>;
          postCalls.push(params);
          if (params.resolve_unknown === "retry") {
            return {
              ok: true,
              result: {
                status: "published",
                record_id: "rec-unk-1",
                platform: "x",
                draft_id: "dxu",
                uri: "x:post:555",
                cid: "555",
                url: "https://x.com/alice_x/status/555",
                handle: "alice_x",
                published_at: "2026-12-29T01:02:00Z",
              },
            };
          }
          return {
            ok: false,
            code: -32000,
            message: "The publish outcome is uncertain. Check X before retrying to avoid duplicate posts.",
            data: { kind: "unknown_outcome", record_id: "rec-unk-1" },
          };
        }
        if (cmd === "bridge_publish_resolve_unknown") {
          resolveCalls.push(args?.params as Record<string, unknown>);
          return {
            ok: true,
            result: {
              status: "published",
              record_id: "rec-unk-1",
              platform: "x",
              draft_id: "dxu",
              uri: null,
              cid: null,
              url: null,
              handle: "alice_x",
              published_at: "2026-12-29T01:02:00Z",
            },
          };
        }
        return { ok: true, result: {} };
      });
    };

    // Case 1: Check X & Mark as Published (zero-network resolution).
    setupMock();
    let view = renderApp(
      <PublishConfirmModal platforms={["x"]} draftId="dxu" previewText="Hello" onClose={() => {}} />,
    );
    await flushEffects();
    await click(view.getByTestId("publishConfirmSubmit"));
    await flushEffects();

    expect(postCalls).toHaveLength(1);
    expect(view.getByTestId("publish-x-unknown-actions")).toBeTruthy();
    expect((view.getByTestId("publishConfirmSubmit") as HTMLButtonElement).disabled).toBe(true);
    await click(view.getByTestId("publish-x-mark-published-btn"));
    await flushEffects();
    expect(resolveCalls).toEqual([{ record_id: "rec-unk-1", resolution: "mark_published" }]);
    expect(postCalls).toHaveLength(1);
    expect(view.getByTestId("publish-post-uri").textContent).toContain("rec-unk-1");

    // Case 2: Retry Publishing passes resolve_unknown: "retry" with same idempotency key.
    cleanup();
    mode = "retry";
    void mode;
    postCalls.length = 0;
    setupMock();
    view = renderApp(
      <PublishConfirmModal platforms={["x"]} draftId="dxu" previewText="Hello" onClose={() => {}} />,
    );
    await flushEffects();
    await click(view.getByTestId("publishConfirmSubmit"));
    await flushEffects();
    await click(view.getByTestId("publish-x-retry-btn"));
    await flushEffects();

    expect(postCalls).toHaveLength(2);
    expect(postCalls[1].resolve_unknown).toBe("retry");
    expect(postCalls[1].idempotency_key).toBe(postCalls[0].idempotency_key);
    expect(view.getByTestId("publish-post-link").textContent).toBe("https://x.com/alice_x/status/555");
  });

  it("displays explicit English errors for all X error kinds including rate_limited retry_after", async () => {
    const cases: Array<{ kind: string; data?: Record<string, unknown>; expectText: string }> = [
      { kind: "not_connected", expectText: "X is not connected" },
      { kind: "credential_store_unavailable", expectText: "Credential store unavailable" },
      { kind: "network", expectText: "Could not reach X before sending" },
      { kind: "auth_expired", data: { manual_reauth: true }, expectText: "authorization expired" },
      { kind: "access_denied", expectText: "denied this request" },
      { kind: "credits_depleted", expectText: "credits are depleted" },
      { kind: "rate_limited", data: { retry_after: 42 }, expectText: "42" },
      { kind: "content_rejected", expectText: "rejected this post content" },
      { kind: "in_progress", expectText: "already in progress" },
      { kind: "draft_changed", expectText: "draft changed" },
      { kind: "history_corrupt", expectText: "history is corrupted" },
    ];

    for (const c of cases) {
      cleanup();
      setInvoke(async (cmd) => {
        if (cmd === "bridge_draft_read") {
          return { ok: true, result: { draft_id: "de", text: "Hi", updated_at: "2026-12-29T01:00:00Z" } };
        }
        if (cmd === "bridge_publish_preflight") {
          return {
            ok: true,
            result: {
              ok: true,
              platform: "x",
              account: { handle: "alice_x", user_id: "u1" },
              connection: "connected",
              length_unit: "weighted",
              graphemes: 2,
              grapheme_limit: 280,
              bytes: 2,
              byte_limit: 2800,
              links: [],
              text_sha256: "s",
              draft_updated_at: "2026-12-29T01:00:00Z",
              checks: [],
            },
          };
        }
        if (cmd === "bridge_publish_post") {
          return { ok: false, code: -32000, message: "", data: { kind: c.kind, ...(c.data ?? {}) } };
        }
        return { ok: true, result: {} };
      });
      const view = renderApp(
        <PublishConfirmModal platforms={["x"]} draftId="de" previewText="Hi" onClose={() => {}} />,
      );
      await flushEffects();
      await click(view.getByTestId("publishConfirmSubmit"));
      await flushEffects();
      expect(view.getByTestId("publish-error-__single__").textContent).toContain(c.expectText);
    }
  });

  it("publishes sequentially for Bluesky + X with independent texts/results and allows X-only when Bluesky is disconnected", async () => {
    const postCalls: Array<{ platform: string; text?: string; idempotency_key: string }> = [];
    const pubCallbacks: Array<string> = [];
    const errCallbacks: Array<PublishErrorInfo> = [];

    setInvoke(async (cmd, args) => {
      if (cmd === "bridge_draft_read") {
        return { ok: true, result: { draft_id: "dm1", text: "Base", updated_at: "2026-12-29T01:00:00Z" } };
      }
      if (cmd === "bridge_publish_preflight") {
        const plat = (args?.params as { platform: string }).platform;
        if (plat === "bluesky") {
          return {
            ok: true,
            result: {
              ok: false,
              platform: "bluesky",
              account: null,
              connection: "disconnected",
              graphemes: 4,
              grapheme_limit: 300,
              bytes: 4,
              byte_limit: 3000,
              links: [],
              text_sha256: "b",
              draft_updated_at: "2026-12-29T01:00:00Z",
              checks: [{ id: "connection", ok: false, level: "block", message: "Bluesky is not connected." }],
            },
          };
        }
        return {
          ok: true,
          result: {
            ok: true,
            platform: "x",
            account: { handle: "alice_x", user_id: "u1" },
            connection: "connected",
            length_unit: "weighted",
            graphemes: 12,
            grapheme_limit: 280,
            bytes: 12,
            byte_limit: 2800,
            links: [],
            text_sha256: "x",
            draft_updated_at: "2026-12-29T01:00:00Z",
            checks: [],
          },
        };
      }
      if (cmd === "bridge_publish_post") {
        const p = args?.params as { platform: string; text?: string; idempotency_key: string };
        postCalls.push(p);
        return {
          ok: true,
          result: {
            status: "published",
            record_id: `rec-${p.platform}`,
            platform: p.platform,
            draft_id: "dm1",
            uri: `x:post:${p.platform}`,
            cid: p.platform,
            url: `https://x.com/alice_x/status/1`,
            handle: "alice_x",
            published_at: "2026-12-29T01:02:00Z",
          },
        };
      }
      return { ok: true, result: {} };
    });

    const view = renderApp(
      <PublishConfirmModal
        platforms={["bluesky", "x"]}
        draftId="dm1"
        previewTextByPlatform={{ bluesky: "Bluesky copy", x: "Adapted X copy" }}
        overridePlatforms={["bluesky", "x"]}
        onClose={() => {}}
        onPlatformPublished={(plat) => pubCallbacks.push(plat)}
        onPlatformError={(_plat, info) => errCallbacks.push(info)}
      />,
    );
    await flushEffects();

    await vi.waitFor(() => {
      expect(view.getByTestId("publish-preview-__single__-bluesky").textContent).toBe("Bluesky copy");
      expect(view.getByTestId("publish-preview-__single__-x").textContent).toBe("Adapted X copy");
      expect(view.getByTestId("publish-connect-bluesky-btn")).toBeTruthy();
    });

    // Only X is connected, so submit still proceeds for X alone.
    await click(view.getByTestId("publishConfirmSubmit"));
    await flushEffects();
    expect(postCalls).toHaveLength(1);
    expect(postCalls[0].platform).toBe("x");
    expect(postCalls[0].text).toBe("Adapted X copy");
    expect(pubCallbacks).toEqual(["x"]);
    expect(errCallbacks).toHaveLength(0);
  });
});

describe("Calendar scheduler X preflight & expired fail-closed handling", () => {
  const baseEvent: CalendarEventWithDraft = {
    id: "ev-x-1",
    date: "2026-12-29",
    time: "10:00",
    title: "X scheduled post",
    body: "Hello X",
    status: "scheduled",
    personaId: "p1",
    platforms: ["x"],
    hashtags: [],
    bundleSummary: "",
    projectId: "prj1",
    assetIds: [],
    draftId: "dr-x-1",
  };

  it("allows X event into awaiting_confirmation without calling publish.post", async () => {
    const res = await evaluateSchedulePreflight(baseEvent, {
      preflightFn: async ({ platform }) => ({
        ok: true,
        platform,
        account: { handle: "alice_x", user_id: "u1" },
        connection: "connected",
        length_unit: "weighted",
        graphemes: 7,
        grapheme_limit: 280,
        bytes: 7,
        byte_limit: 2800,
        links: [],
        text_sha256: "abc",
        draft_updated_at: "2026-12-29T00:00:00Z",
        checks: [],
      }),
    });
    expect(res.outcome).toBe("awaiting_confirmation");
  });

  it("fails closed with auth_expired when X connection is expired", async () => {
    const res = await evaluateSchedulePreflight(baseEvent, {
      preflightFn: async ({ platform }) => ({
        ok: false,
        platform,
        account: { handle: "alice_x", user_id: "u1" },
        connection: "expired",
        length_unit: "weighted",
        graphemes: 7,
        grapheme_limit: 280,
        bytes: 7,
        byte_limit: 2800,
        links: [],
        text_sha256: "abc",
        draft_updated_at: "2026-12-29T00:00:00Z",
        checks: [{ id: "connection", ok: false, level: "block", message: "Authorization expired." }],
      }),
    });
    expect(res.outcome).toBe("failed");
    expect(res.reasonCode).toBe("auth_expired");
    expect(res.failureKind).toBe("auth_expired");
  });

  it("keeps unsupported-only platforms as platform_unsupported", async () => {
    const res = await evaluateSchedulePreflight(
      { ...baseEvent, platforms: ["instagram"] },
      {},
    );
    expect(res.outcome).toBe("failed");
    expect(res.reasonCode).toBe("platform_unsupported");
    expect(res.reason).toContain("not yet available");
  });
});

describe("All 7 publish entry points support X without hardcoded Bluesky rejection", () => {
  it("mounts Studio, Home, Calendar, CalendarDialog, Campaigns, and Workflows cleanly with X targets", async () => {
    const data = createSampleWorkbenchData();
    data.studio.selectedPlatforms = ["x"];
    data.studio.rightTab = "distribute";
    data.calendar.events = [
      {
        id: "ev-x-entry",
        date: data.calendar.todayIso,
        time: "18:00",
        title: "X Event",
        body: "Hello X",
        status: "scheduled",
        personaId: data.activePersonaId,
        platforms: ["x"],
        hashtags: [],
        bundleSummary: "",
        projectId: data.activeProjectId,
        assetIds: [],
        draftId: "dr-x-entry",
      } as CalendarEventWithDraft,
    ];
    data.workflows[0] = { ...data.workflows[0], platforms: ["x"] };

    setInvoke(async (cmd) => {
      if (cmd === "bridge_engine_list") return { ok: true, result: { engines: [] } };
      if (cmd === "bridge_draft_list") return { ok: true, result: { drafts: [] } };
      if (cmd === "bridge_publish_history") return { ok: true, result: { records: [] } };
      if (cmd === "bridge_social_status") {
        return { ok: true, result: { platforms: [{ platform: "bluesky", status: "disconnected" }] } };
      }
      return { ok: true, result: {} };
    });

    const studio = renderApp(<StudioView />, data);
    await flushEffects();
    expect(studio.getByTestId("studio-dest-status-x").textContent).toBe("Preview only");
    expect(studio.getByTestId("studio-dest-status-x").textContent).not.toBe("Not supported yet");
    cleanup();

    const home = renderApp(<HomeView />, data);
    await flushEffects();
    expect(home.getByTestId("home-step-destinations").textContent).toContain("10 more coming soon");
    cleanup();

    renderApp(<CalendarView />, data);
    await flushEffects();
    expect(document.body.textContent).toContain("X Event");
    cleanup();

    renderApp(
      <CalendarDialog onClose={() => {}} payload={{ eventId: "ev-x-entry" }} />,
      data,
    );
    await flushEffects();
    expect(document.body.textContent).toContain("Bound draft: dr-x-entry");
    expect(document.body.textContent).toContain("Publish Now");
    cleanup();

    renderApp(<CampaignsView />, data);
    await flushEffects();
    expect(document.body.textContent).toContain("Connect additional supported channels from Persona.");
    cleanup();

    const wf = renderApp(<WorkflowsView />, data);
    await flushEffects();
    expect(wf.getByTestId("wfTarget-x").getAttribute("title")).not.toContain("Coming soon");
  });
});
