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

type Pr3cId = "rednote" | "wechat" | "zhihu" | "ximalaya";

const PR3C_PLATFORMS: Array<{
  id: Pr3cId;
  displayName: string;
  category: string;
  creatorUrl: string;
  maxLength: number;
  maxTags: number;
  requiresTitle: boolean;
  contentFormat: "plain" | "markdown";
}> = [
  {
    id: "rednote",
    displayName: "RedNote (XHS)",
    category: "social",
    creatorUrl: "https://creator.xiaohongshu.com/publish/publish",
    maxLength: 1000,
    maxTags: 10,
    requiresTitle: true,
    contentFormat: "plain",
  },
  {
    id: "wechat",
    displayName: "WeChat Channels",
    category: "video",
    creatorUrl: "https://channels.weixin.qq.com/platform/post/create",
    maxLength: 1000,
    maxTags: 5,
    requiresTitle: false,
    contentFormat: "plain",
  },
  {
    id: "zhihu",
    displayName: "Zhihu",
    category: "blog",
    creatorUrl: "https://zhuanlan.zhihu.com/write",
    maxLength: 50000,
    maxTags: 5,
    requiresTitle: true,
    contentFormat: "markdown",
  },
  {
    id: "ximalaya",
    displayName: "Ximalaya",
    category: "audio",
    creatorUrl: "https://studio.ximalaya.com/",
    maxLength: 5000,
    maxTags: 5,
    requiresTitle: true,
    contentFormat: "plain",
  },
];

function makeDescriptor(meta: (typeof PR3C_PLATFORMS)[number]): bridge.PlatformDescriptorWire {
  return {
    id: meta.id,
    display_name: meta.displayName,
    category: meta.category,
    batch: 3,
    auth_modes: [
      {
        id: "import_only",
        label: "Creator Studio Export",
        recommended: true,
        url_kind: "static",
        official_url: meta.creatorUrl,
        requires_instance_host: false,
        fields: [],
      },
    ],
    capabilities: {
      max_length: meta.maxLength,
      length_unit: "chars",
      max_tags: meta.maxTags,
      supports_title: true,
      requires_title: meta.requiresTitle,
      supports_tags: true,
      supports_target_selector: false,
      supports_draft_mode: false,
      default_publish_mode: "publish",
      content_format: meta.contentFormat,
      supports_manual_import: true,
      manual_import_url: meta.creatorUrl,
      requires_https_redirect: false,
    },
    ai_disclosure: {
      requires_label_or_throttles: true,
      has_api_label_field: false,
    },
    strategy: {
      rewrite_guide: `${meta.displayName} guide`,
      hook_guide: `${meta.displayName} hook`,
      link_and_compliance_guide: `${meta.displayName} compliance`,
      preflight_summary: `${meta.displayName} summary`,
      recommended_formats: [],
      auto_adapt_prompt_hint: `${meta.displayName} hint`,
      preflight_rules: [`${meta.id}_rule`],
    },
    metrics_capability: {
      mode: "none",
      summary: "No metrics fetched automatically.",
      fields: [],
      honest_note: `Track in ${meta.displayName} Studio.`,
    },
  };
}

describe("Batch-3 PR-3c (RedNote, WeChat Channels, Zhihu, Ximalaya)", () => {
  it("enables isolated web login for all 4 PR-3c platforms alongside the existing 6", () => {
    for (const meta of PR3C_PLATFORMS) {
      expect(bridge.ISOLATED_WEB_LOGIN_PLATFORMS.has(meta.id)).toBe(true);
    }
    expect(bridge.ISOLATED_WEB_LOGIN_PLATFORMS.size).toBeGreaterThanOrEqual(10);
  });

  for (const meta of PR3C_PLATFORMS) {
    it(`renders import_only Studio Export and optional isolated web login for ${meta.id}`, async () => {
      vi.spyOn(bridge, "openExternalUrl").mockResolvedValue(undefined);
      const isolatedSpy = vi.spyOn(bridge, "openIsolatedWebLogin").mockResolvedValue({
        ok: true,
        label: `social-login-${meta.id}-default`,
        url: meta.creatorUrl,
        mode: "tauri_isolated",
      });
      const onToast = vi.fn();

      render(
        <Batch1ConnectSection
          descriptor={makeDescriptor(meta)}
          connection={defaultPlatformState(meta.id)}
          onConnectionChange={vi.fn()}
          onToast={onToast}
          onClose={vi.fn()}
        />,
      );
      await flush();

      expect(document.querySelector(`[data-testid="social-enable-export-${meta.id}"]`)).not.toBeNull();
      expect(document.querySelector(`[data-testid="social-open-studio-${meta.id}"]`)).not.toBeNull();
      expect(document.querySelector('[data-testid="social-authmode-oauth2"]')).toBeNull();

      const isolatedBtn = document.querySelector(`[data-testid="social-isolated-login-${meta.id}"]`);
      expect(isolatedBtn).not.toBeNull();
      click(isolatedBtn as HTMLElement);
      await flush();

      expect(isolatedSpy).toHaveBeenCalledWith(meta.id, undefined, meta.creatorUrl);
      expect(onToast).toHaveBeenCalledWith(`Opened isolated web login for ${meta.displayName}`);
    });
  }
});
