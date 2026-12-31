// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { Batch1ConnectSection } from "../src/components/dialogs/Batch1ConnectSection";
import {
  LIVE_CONNECTABLE_PLATFORMS,
  defaultPlatformState,
  isStudioExportMode,
  platformStatusBadgeLabel,
} from "../src/components/state/socialStatus";
import { PublishConfirmModal } from "../src/components/ui/PublishConfirmModal";
import * as bridge from "../src/bridge";
import { cleanup, click, render } from "./render-utils";

afterEach(() => {
  LIVE_CONNECTABLE_PLATFORMS.delete("wechatmp");
  LIVE_CONNECTABLE_PLATFORMS.delete("weibo");
  LIVE_CONNECTABLE_PLATFORMS.delete("kuaishou");
  cleanup();
  vi.restoreAllMocks();
});

async function flush() {
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

function makeWeiboDescriptor(): bridge.PlatformDescriptorWire {
  return {
    id: "weibo",
    display_name: "Weibo",
    category: "microblog",
    batch: 3,
    auth_modes: [
      {
        id: "import_only",
        label: "Creator Studio Export",
        recommended: true,
        url_kind: "static",
        official_url: "https://weibo.com/",
        requires_instance_host: false,
        fields: [],
      },
      {
        id: "oauth2",
        label: "OAuth 2.0 API (Safe Domain)",
        recommended: false,
        url_kind: "oauth2_dynamic",
        official_url: "https://open.weibo.com/",
        requires_instance_host: false,
        fields: [
          {
            key: "client_id",
            label: "App Key",
            secret: false,
            required: true,
            placeholder: "App Key",
            advanced: false,
          },
          {
            key: "redirect_uri",
            label: "HTTPS Redirect URI",
            secret: false,
            required: true,
            placeholder: "https://example.com/callback",
            advanced: false,
          },
        ],
      },
    ],
    capabilities: {
      max_length: 2000,
      length_unit: "chars",
      max_tags: 3,
      supports_title: false,
      requires_title: false,
      supports_tags: true,
      supports_target_selector: false,
      supports_draft_mode: false,
      default_publish_mode: "publish",
      content_format: "plain",
      supports_manual_import: true,
      manual_import_url: "https://weibo.com/",
      requires_https_redirect: true,
    },
    ai_disclosure: {
      requires_label_or_throttles: true,
      has_api_label_field: false,
    },
    strategy: {
      rewrite_guide: "Weibo guide",
      hook_guide: "Weibo hook",
      link_and_compliance_guide: "Weibo compliance",
      preflight_summary: "Weibo summary",
      recommended_formats: [],
      auto_adapt_prompt_hint: "Weibo hint",
      preflight_rules: ["weibo_140_char_fold"],
    },
    metrics_capability: {
      mode: "none",
      summary: "No API metrics.",
      fields: [],
      honest_note: "Track in Weibo Creator Center.",
    },
  };
}

describe("Batch-3 PR-3a Studio Export UI", () => {
  it("labels import_only connections as Studio Export rather than Connected", () => {
    const exportState = {
      ...defaultPlatformState("weibo"),
      status: "connected" as const,
      authMode: "import_only",
      handle: "Creator Studio Export",
    };
    expect(isStudioExportMode(exportState)).toBe(true);
    expect(platformStatusBadgeLabel(exportState)).toBe("Studio Export");

    const apiState = {
      ...defaultPlatformState("wechatmp"),
      status: "connected" as const,
      authMode: "app_credentials",
      handle: "My OA",
    };
    expect(isStudioExportMode(apiState)).toBe(false);
    expect(platformStatusBadgeLabel(apiState)).toBe("Connected");
  });

  it("drives import_only actions from the registry in Batch1ConnectSection", async () => {
    const openSpy = vi.spyOn(bridge, "openExternalUrl").mockResolvedValue(undefined);
    const connectSpy = vi.spyOn(bridge, "socialConnect").mockResolvedValue({
      platforms: [
        {
          platform: "weibo",
          status: "connected",
          auth_mode: "import_only",
          account_id: "studio_export:weibo",
          handle: "Creator Studio Export",
          checked_at: "2026-12-31T00:00:00Z",
        },
      ],
    });
    const onConn = vi.fn();
    render(
      <Batch1ConnectSection
        descriptor={makeWeiboDescriptor()}
        connection={defaultPlatformState("weibo")}
        onConnectionChange={onConn}
        onToast={vi.fn()}
        onClose={vi.fn()}
        draftMarkdown="Hello Weibo"
      />,
    );
    await flush();

    const enableBtn = document.querySelector('[data-testid="social-enable-export-weibo"]');
    const openBtn = document.querySelector('[data-testid="social-open-studio-weibo"]');
    expect(enableBtn).not.toBeNull();
    expect(openBtn).not.toBeNull();

    click(openBtn as HTMLElement);
    await flush();
    expect(openSpy).toHaveBeenCalledWith("https://weibo.com/");

    click(enableBtn as HTMLElement);
    await flush();
    expect(connectSpy).toHaveBeenCalledWith({
      platform: "weibo",
      auth_mode: "import_only",
    });
    expect(onConn).toHaveBeenCalledWith(
      expect.objectContaining({
        platform: "weibo",
        status: "connected",
        authMode: "import_only",
      }),
    );

    cleanup();
    render(
      <Batch1ConnectSection
        descriptor={makeWeiboDescriptor()}
        connection={{
          ...defaultPlatformState("weibo"),
          status: "connected",
          authMode: "import_only",
          handle: "Creator Studio Export",
        }}
        onConnectionChange={vi.fn()}
        onToast={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await flush();
    expect(
      document.querySelector('[data-testid="badge-studio-export-weibo"]')?.textContent,
    ).toBe("Studio Export");
    expect(document.body.textContent).not.toContain("Connected to Weibo");
  });

  it("shows Exported to Studio handoff with Copy Path in PublishConfirmModal", async () => {
    LIVE_CONNECTABLE_PLATFORMS.add("kuaishou");
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const openSpy = vi.spyOn(bridge, "openExternalUrl").mockResolvedValue(undefined);
    vi.spyOn(bridge, "publishPreflight").mockResolvedValue({
      ok: true,
      platform: "kuaishou",
      account: { handle: "Creator Studio Export", account_id: "studio_export:kuaishou" },
      connection: "connected",
      checks: [{ id: "kuaishou_length_limit", ok: true, level: "warn", message: "Length OK." }],
      graphemes: 12,
      grapheme_limit: 500,
      length_unit: "chars",
      bytes: 12,
      byte_limit: 0,
      links: [],
      text_sha256: "abc",
      draft_updated_at: "2026-12-31T00:00:00Z",
    });
    vi.spyOn(bridge, "publishPost").mockResolvedValue({
      status: "exported_to_studio",
      record_id: "exp-kuaishou-1",
      platform: "kuaishou",
      draft_id: "d-ks-1",
      published_at: "2026-12-31T00:00:01Z",
      formatted_text: "Caption #tag1",
      manual_import_url: "https://cp.kuaishou.com/article/publish/video",
      media_paths: ["/tmp/demo-video.mp4"],
    });

    render(
      <PublishConfirmModal
        platforms={["kuaishou"]}
        draftId="d-ks-1"
        postTitle="KS Clip"
        previewText="Caption"
        onClose={vi.fn()}
      />,
    );
    await flush();

    const submitBtn = Array.from(document.querySelectorAll("button")).find((b) =>
      /Publish|Export/i.test(b.textContent ?? ""),
    );
    expect(submitBtn).toBeTruthy();
    click(submitBtn as HTMLElement);
    await flush();

    expect(document.body.textContent).toContain("Exported to Studio");
    expect(writeText).toHaveBeenCalledWith("Caption #tag1");
    expect(openSpy).toHaveBeenCalledWith("https://cp.kuaishou.com/article/publish/video");

    const copyPathBtn = document.querySelector('[data-testid="copy-media-path-kuaishou"]');
    expect(copyPathBtn).not.toBeNull();
    click(copyPathBtn as HTMLElement);
    await flush();
    expect(writeText).toHaveBeenCalledWith("/tmp/demo-video.mp4");
  });
});
