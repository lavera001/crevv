// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  APPLE_PODCASTS_CONNECT_URL,
  SPOTIFY_CREATORS_SUBMIT_URL,
  setInvoke,
  type PlatformDescriptorWire,
} from "../src/bridge";
import { Batch1ConnectSection } from "../src/components/dialogs/Batch1ConnectSection";
import {
  DEFAULT_LIVE_PLATFORM_IDS,
  defaultPlatformState,
  isPlatformLiveConnectable,
} from "../src/components/state/socialStatus";
import { PublishConfirmModal } from "../src/components/ui/PublishConfirmModal";
import { cleanup, click, render } from "./render-utils";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function flush() {
  for (let i = 0; i < 8; i++) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

const SPOTIFY_DESCRIPTOR: PlatformDescriptorWire = {
  id: "spotify",
  display_name: "Spotify (Podcast RSS)",
  category: "design_audio",
  batch: 4,
  notice: "Spotify does not offer a public API to upload podcast episodes directly.",
  auth_modes: [
    {
      id: "podcast_rss_feed",
      label: "Podcast RSS 2.0 Feed",
      recommended: true,
      url_kind: "static",
      official_url: SPOTIFY_CREATORS_SUBMIT_URL,
      requires_instance_host: false,
      hint: "Enter your public HTTPS podcast RSS feed URL.",
      fields: [
        {
          key: "feed_url",
          label: "Podcast RSS feed URL",
          secret: false,
          required: true,
          placeholder: "https://feeds.example.com/show.xml",
          advanced: false,
        },
        {
          key: "show_title",
          label: "Show title (optional)",
          secret: false,
          required: false,
          placeholder: "My Podcast",
          advanced: false,
        },
        {
          key: "artwork_url",
          label: "Cover artwork URL (optional)",
          secret: false,
          required: false,
          placeholder: "https://cdn.example.com/cover.jpg",
          advanced: true,
        },
      ],
    },
  ],
  capabilities: {
    max_length: 4000,
    length_unit: "chars",
    supports_title: true,
    requires_title: true,
    supports_tags: false,
    supports_target_selector: false,
    supports_draft_mode: false,
    default_publish_mode: "publish",
    content_format: "html",
    supports_manual_import: true,
    manual_import_url: SPOTIFY_CREATORS_SUBMIT_URL,
    supports_permission_probe: true,
    requires_public_media_url: true,
    accepted_media_kinds: ["audio"],
  },
  ai_disclosure: {
    requires_label_or_throttles: false,
    has_api_label_field: false,
  },
  strategy: {
    rewrite_guide: "Package episodes for Spotify mobile discovery.",
    hook_guide: "Lead with listener payoff.",
    link_and_compliance_guide: "Use HTTPS RSS 2.0.",
    preflight_summary: "RSS 2.0 validation.",
    recommended_formats: ["podcast_episode_rss"],
    auto_adapt_prompt_hint: "Write Spotify podcast metadata.",
    preflight_rules: ["podcast_rss_valid_xml"],
  },
  metrics_capability: {
    mode: "none",
    summary: "No public episode analytics API.",
    fields: [],
    honest_note: "View metrics in Spotify for Creators.",
  },
};

const APPLE_DESCRIPTOR: PlatformDescriptorWire = {
  ...SPOTIFY_DESCRIPTOR,
  id: "apple_podcasts",
  display_name: "Apple Podcasts",
  auth_modes: [
    {
      ...SPOTIFY_DESCRIPTOR.auth_modes[0],
      official_url: APPLE_PODCASTS_CONNECT_URL,
      fields: [
        {
          key: "feed_url",
          label: "Podcast RSS feed URL",
          secret: false,
          required: true,
          placeholder: "https://feeds.example.com/show.xml",
          advanced: false,
        },
        {
          key: "primary_category",
          label: "Primary Apple category (optional)",
          secret: false,
          required: false,
          placeholder: "Technology",
          advanced: false,
        },
        {
          key: "explicit",
          label: "Explicit flag (optional)",
          secret: false,
          required: false,
          placeholder: "false",
          advanced: false,
        },
      ],
    },
  ],
  ai_disclosure: {
    requires_label_or_throttles: true,
    has_api_label_field: false,
    tip_message:
      "Recommended to check: Apple Podcasts Guideline 1.11 requires disclosing synthetic voices or AI-generated audio in both episode metadata and audio.",
  },
};

describe("Batch-4 PR-4b Podcast RSS desktop support", () => {
  it("registers spotify and apple_podcasts as live-connectable platforms", () => {
    for (const id of ["spotify", "apple_podcasts"]) {
      expect(DEFAULT_LIVE_PLATFORM_IDS).toContain(id);
      expect(isPlatformLiveConnectable(id)).toBe(true);
    }
  });

  it("renders spotify connect form with generic advanced toggle for artwork_url", async () => {
    const opened: string[] = [];
    setInvoke(async (cmd, args) => {
      if (cmd === "open_external_url") {
        opened.push(String(args?.url ?? ""));
        return { ok: true, result: { opened: true } };
      }
      return { ok: true, result: {} };
    });

    render(
      <Batch1ConnectSection
        descriptor={SPOTIFY_DESCRIPTOR}
        connection={defaultPlatformState("spotify")}
        onConnectionChange={vi.fn()}
        onToast={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await flush();

    expect(document.body.querySelector("#social-spotify-feed_url")).toBeTruthy();
    expect(document.body.querySelector("#social-spotify-artwork_url")).toBeNull();
    const advBtn = document.body.querySelector(
      "[data-testid='social-show-advanced-spotify']",
    ) as HTMLElement;
    expect(advBtn).toBeTruthy();
    click(advBtn);
    await flush();
    expect(document.body.querySelector("#social-spotify-artwork_url")).toBeTruthy();
    expect(
      document.body.querySelector("[data-testid='social-reopen-official-spotify']"),
    ).toBeTruthy();
    expect(opened).toContain(SPOTIFY_CREATORS_SUBMIT_URL);
  });

  it("renders apple_podcasts connect form declaratively", async () => {
    const opened: string[] = [];
    setInvoke(async (cmd, args) => {
      if (cmd === "open_external_url") {
        opened.push(String(args?.url ?? ""));
        return { ok: true, result: { opened: true } };
      }
      return { ok: true, result: {} };
    });

    render(
      <Batch1ConnectSection
        descriptor={APPLE_DESCRIPTOR}
        connection={defaultPlatformState("apple_podcasts")}
        onConnectionChange={vi.fn()}
        onToast={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await flush();

    expect(document.body.querySelector("#social-apple_podcasts-primary_category")).toBeTruthy();
    expect(document.body.querySelector("#social-apple_podcasts-explicit")).toBeTruthy();
    expect(
      document.body.querySelector("[data-testid='social-reopen-official-apple_podcasts']"),
    ).toBeTruthy();
    expect(opened).toContain(APPLE_PODCASTS_CONNECT_URL);
  });

  it("renders podcast RSS XML preview and optional unchecked Apple Podcasts Guideline 1.11 disclosure", async () => {
    setInvoke(async (cmd) => {
      if (cmd === "bridge_draft_read") {
        return {
          ok: true,
          result: {
            draft_id: "draft-1",
            text: "Episode show notes.",
            updated_at: "2026-12-31T00:00:00Z",
            artifacts: [],
          },
        };
      }
      if (cmd === "bridge_publish_preflight") {
        return {
          ok: true,
          result: {
            ok: true,
            platform: "apple_podcasts",
            graphemes: 20,
            grapheme_limit: 4000,
            bytes: 20,
            byte_limit: 16000,
            links: [],
            checks: [
              {
                id: "podcast_rss_valid_xml",
                ok: true,
                level: "pass",
                message: "Feed XML is well-formed.",
              },
            ],
            ai_disclosure_hint: {
              should_nudge: true,
              supports_api_label: false,
              message:
                "Recommended to check: Apple Podcasts Guideline 1.11 requires disclosing synthetic voices or AI-generated audio.",
            },
          },
        };
      }
      return { ok: true, result: {} };
    });

    render(
      <PublishConfirmModal
        slots={[
          {
            slotId: "slot-1",
            draftId: "draft-1",
            draftUpdatedAt: "2026-12-31T00:00:00Z",
            title: "Launch & Learn",
            platforms: ["apple_podcasts"],
            draftText: "Episode show notes.",
            mediaArtifacts: [
              {
                artifact_id: "art-1",
                form: "audio",
                mime: "audio/mpeg",
                file_ref: "audio/ep1.mp3",
                bytes: 1024,
                provider: "local",
                model: "upload",
                created_at: "2026-12-31T00:00:00Z",
              },
            ],
          },
        ]}
        onClose={vi.fn()}
      />,
    );
    await flush();

    const panel = document.body.querySelector(
      "[data-testid='publish-podcast-rss-apple_podcasts']",
    );
    expect(panel).toBeTruthy();
    expect(
      document.body.querySelector("[data-testid='publish-podcast-export-path-apple_podcasts']")
        ?.textContent,
    ).toContain("exports/podcast/apple_podcasts/feed.xml");
    expect(
      document.body.querySelector("[data-testid='publish-podcast-xml-preview-apple_podcasts']")
        ?.textContent,
    ).toContain("Launch &amp; Learn");

    // Optional AI audio disclosure checkbox is shown only after selecting realistic media, unchecked by default.
    expect(
      document.body.querySelector("[data-testid='publish-ai-toggle-apple_podcasts']"),
    ).toBeNull();
    const mediaCheck = document.body.querySelector(
      "[data-testid='publish-ai-media-toggle']",
    ) as HTMLInputElement | null;
    expect(mediaCheck).toBeTruthy();
    click(mediaCheck!);
    await flush();

    const toggleLabel = document.body.querySelector(
      "[data-testid='publish-ai-toggle-apple_podcasts']",
    );
    expect(toggleLabel).toBeTruthy();
    const checkbox = toggleLabel!.querySelector("input[type='checkbox']") as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    expect(
      document.body.querySelector("[data-testid='publish-podcast-xml-preview-apple_podcasts']")
        ?.textContent,
    ).not.toContain("AI Disclosure:");

    click(checkbox);
    await flush();
    expect(checkbox.checked).toBe(true);
    expect(
      document.body.querySelector("[data-testid='publish-podcast-xml-preview-apple_podcasts']")
        ?.textContent,
    ).toContain("AI Disclosure: This episode includes AI-generated or synthetic audio.");
  });
});
