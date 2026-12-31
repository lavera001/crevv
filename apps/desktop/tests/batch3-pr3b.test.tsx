// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { Batch1ConnectSection } from "../src/components/dialogs/Batch1ConnectSection";
import { defaultPlatformState } from "../src/components/state/socialStatus";
import * as bridge from "../src/bridge";
import { cleanup, click, render } from "./render-utils";

afterEach(() => {
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  cleanup();
  vi.restoreAllMocks();
});

async function flush() {
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

function makeDescriptor(
  id: "bilibili" | "douyin" | "toutiao",
  displayName: string,
  creatorUrl: string,
  withOAuth: boolean,
): bridge.PlatformDescriptorWire {
  const auth_modes: bridge.PlatformDescriptorWire["auth_modes"] = [
    {
      id: "import_only",
      label: "Creator Studio Export",
      recommended: true,
      url_kind: "static",
      official_url: creatorUrl,
      requires_instance_host: false,
      fields: [],
    },
  ];
  if (withOAuth) {
    auth_modes.push({
      id: "oauth2",
      label: id === "bilibili" ? "OAuth 2.0 API (Enterprise arcopen)" : "OAuth 2.0 API (Institutional Only)",
      recommended: false,
      url_kind: "oauth2_dynamic",
      official_url: id === "bilibili" ? "https://open.bilibili.com/" : "https://developer.open-douyin.com/",
      requires_instance_host: false,
      warning: id === "bilibili"
        ? "Enterprise developer verification required."
        : "Restricted solely to government and public-institution web apps.",
      fields: [
        {
          key: id === "douyin" ? "client_key" : "client_id",
          label: id === "douyin" ? "Client Key" : "Client ID",
          secret: false,
          required: true,
          placeholder: "id",
          advanced: false,
        },
        {
          key: "client_secret",
          label: "Client Secret",
          secret: true,
          required: true,
          placeholder: "secret",
          advanced: false,
        },
        {
          key: "redirect_uri",
          label: "HTTPS Redirect URI",
          secret: false,
          required: true,
          placeholder: "https://example.com/cb",
          advanced: false,
        },
      ],
    });
  }
  return {
    id,
    display_name: displayName,
    category: id === "toutiao" ? "blog" : "video",
    batch: 3,
    auth_modes,
    capabilities: {
      max_length: id === "toutiao" ? 30000 : id === "bilibili" ? 2000 : 1000,
      length_unit: "chars",
      max_tags: id === "bilibili" ? 10 : 5,
      supports_title: true,
      requires_title: id === "bilibili",
      supports_tags: true,
      supports_target_selector: false,
      supports_draft_mode: false,
      default_publish_mode: "publish",
      content_format: id === "toutiao" ? "markdown" : "plain",
      supports_manual_import: true,
      manual_import_url: creatorUrl,
      requires_https_redirect: withOAuth,
    },
    ai_disclosure: {
      requires_label_or_throttles: true,
      has_api_label_field: false,
    },
    strategy: {
      rewrite_guide: `${displayName} guide`,
      hook_guide: `${displayName} hook`,
      link_and_compliance_guide: `${displayName} compliance`,
      preflight_summary: `${displayName} summary`,
      recommended_formats: [],
      auto_adapt_prompt_hint: `${displayName} hint`,
      preflight_rules: [`${id}_rule`],
    },
    metrics_capability: {
      mode: "none",
      summary: "No metrics fetched automatically.",
      fields: [],
      honest_note: `Track in ${displayName} Creator Studio.`,
    },
  };
}

describe("Batch-3 PR-3b & Optional Isolated Web Login", () => {
  it("preserves user choice across Studio Export, optional isolated web login, and optional OAuth2", async () => {
    vi.spyOn(bridge, "openExternalUrl").mockResolvedValue(undefined);
    const isolatedSpy = vi.spyOn(bridge, "openIsolatedWebLogin").mockResolvedValue({
      ok: true,
      label: "social-login-bilibili-default",
      url: "https://member.bilibili.com/platform/upload/video/frame",
      mode: "tauri_isolated",
    });

    const onToast = vi.fn();
    render(
      <Batch1ConnectSection
        descriptor={makeDescriptor(
          "bilibili",
          "Bilibili",
          "https://member.bilibili.com/platform/upload/video/frame",
          true,
        )}
        connection={defaultPlatformState("bilibili")}
        onConnectionChange={vi.fn()}
        onToast={onToast}
        onClose={vi.fn()}
      />,
    );
    await flush();

    expect(document.querySelector('[data-testid="social-enable-export-bilibili"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="social-open-studio-bilibili"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="social-authmode-oauth2"]')).not.toBeNull();

    const isolatedBtn = document.querySelector('[data-testid="social-isolated-login-bilibili"]');
    expect(isolatedBtn).not.toBeNull();
    expect(document.querySelector('[data-testid="social-isolated-note-bilibili"]')?.textContent).toContain(
      "never reads system browser cookies",
    );

    click(isolatedBtn as HTMLElement);
    await flush();
    expect(isolatedSpy).toHaveBeenCalledWith(
      "bilibili",
      undefined,
      "https://member.bilibili.com/platform/upload/video/frame",
    );
    expect(onToast).toHaveBeenCalledWith("Opened isolated web login for Bilibili");
  });

  it("shows Studio Export without OAuth2 mode for Toutiao", async () => {
    vi.spyOn(bridge, "openExternalUrl").mockResolvedValue(undefined);
    render(
      <Batch1ConnectSection
        descriptor={makeDescriptor(
          "toutiao",
          "Toutiao",
          "https://mp.toutiao.com/profile_v4/graphic/publish",
          false,
        )}
        connection={defaultPlatformState("toutiao")}
        onConnectionChange={vi.fn()}
        onToast={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await flush();
    expect(document.querySelector('[data-testid="social-enable-export-toutiao"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="social-isolated-login-toutiao"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="social-authmode-oauth2"]')).toBeNull();
  });

  it("openIsolatedWebLogin uses Tauri invoke when available and falls back to openExternalUrl otherwise", async () => {
    const prevInvoke = bridge.currentInvoke();
    const mockInvoke = vi.fn().mockResolvedValue({
      ok: true,
      label: "social-login-douyin-default",
      url: "https://creator.douyin.com/creator-micro/content/upload",
      isolated_profile: "profiles/douyin/default",
    });
    bridge.setInvoke(mockInvoke);
    try {
      (window as unknown as { __TAURI_INTERNALS__?: Record<string, unknown> }).__TAURI_INTERNALS__ = {};
      const tauriRes = await bridge.openIsolatedWebLogin("douyin", "default");
      expect(tauriRes.mode).toBe("tauri_isolated");
      expect(mockInvoke).toHaveBeenCalledWith("open_isolated_web_login", {
        platform: "douyin",
        accountSlot: "default",
      });

      delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
      mockInvoke.mockClear();
      mockInvoke.mockResolvedValue({ ok: true });
      const fallbackRes = await bridge.openIsolatedWebLogin(
        "toutiao",
        undefined,
        "https://mp.toutiao.com/profile_v4/graphic/publish",
      );
      expect(fallbackRes.mode).toBe("browser_fallback");
      expect(fallbackRes.url).toBe("https://mp.toutiao.com/profile_v4/graphic/publish");
      expect(mockInvoke).toHaveBeenCalledWith("open_external_url", {
        url: "https://mp.toutiao.com/profile_v4/graphic/publish",
      });
    } finally {
      bridge.setInvoke(prevInvoke);
    }
  });
});
