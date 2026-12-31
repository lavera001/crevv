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

  it("shows preview label before export, validates season/episode, displays exported payload, and reports clipboard failures", async () => {
    const exportedItemXml = [
      "  <item>",
      "    <title>Launch &amp; Learn</title>",
      "    <guid isPermaLink=\"false\">apple-launch-1798689600</guid>",
      "    <pubDate>Thu, 31 Dec 2026 04:00:00 GMT</pubDate>",
      "    <enclosure url=\"https://cdn.example.com/ep1.mp3\" length=\"4096\" type=\"audio/mpeg\" />",
      "    <itunes:explicit>false</itunes:explicit>",
      "    <itunes:season>2</itunes:season>",
      "    <itunes:episode>7</itunes:episode>",
      "  </item>",
    ].join("\n");
    const exportedShowNotes =
      "Episode show notes.\n\nAI Disclosure: This episode includes AI-generated or synthetic audio.";
    let capturedPublishParams: Record<string, unknown> | null = null;

    setInvoke(async (cmd, args) => {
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
          },
        };
      }
      if (cmd === "bridge_publish_post") {
        capturedPublishParams = (args?.params ?? {}) as Record<string, unknown>;
        return {
          ok: true,
          result: {
            status: "published",
            record_id: "pub-apple_podcasts-1",
            platform: "apple_podcasts",
            draft_id: "draft-1",
            uri: "apple-launch-1798689600",
            url: APPLE_PODCASTS_CONNECT_URL,
            published_at: "2026-12-31T04:00:00Z",
            podcast_export: {
              feed_path: "exports/podcast/apple_podcasts/feed.xml",
              item_xml: exportedItemXml,
              show_notes: exportedShowNotes,
              warnings: ["This audio enclosure URL is already used by an existing episode in your feed."],
              ai_audio_reminder:
                "Apple Podcasts Guideline 1.11 also requires disclosing synthetic voices or AI-generated audio inside the episode audio itself.",
              official_url: APPLE_PODCASTS_CONNECT_URL,
            },
          },
        };
      }
      return { ok: true, result: {} };
    });

    const originalClipboard = navigator.clipboard;
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    try {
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
            },
          ]}
          onClose={vi.fn()}
        />,
      );
      await flush();

      // Before export: preview label shown, copy button for incomplete XML not rendered.
      expect(
        document.body.querySelector("[data-testid='publish-podcast-preview-label-apple_podcasts']"),
      ).toBeTruthy();
      expect(
        document.body.querySelector("[data-testid='publish-podcast-copy-xml-apple_podcasts']"),
      ).toBeNull();

      const seasonInput = document.body.querySelector(
        "[data-testid='publish-apple-season']",
      ) as HTMLInputElement;
      const episodeInput = document.body.querySelector(
        "[data-testid='publish-apple-episode']",
      ) as HTMLInputElement;
      expect(seasonInput).toBeTruthy();
      expect(episodeInput).toBeTruthy();

      const setInputValue = (el: HTMLInputElement, value: string) => {
        const setter = Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          "value",
        )?.set;
        setter?.call(el, value);
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      };

      // Invalid season shows clear English error and disables submit.
      setInputValue(seasonInput, "0");
      await flush();
      expect(
        document.body.querySelector("[data-testid='publish-apple-season-error']")?.textContent,
      ).toContain("positive whole number");
      const confirmBtn = document.body.querySelector(
        "[data-testid='publishConfirmSubmit']",
      ) as HTMLButtonElement;
      expect(confirmBtn).toBeTruthy();
      expect(confirmBtn.disabled).toBe(true);

      // Valid season & episode clear the error and get sent on publish.
      setInputValue(seasonInput, "2");
      setInputValue(episodeInput, "7");
      await flush();
      expect(
        document.body.querySelector("[data-testid='publish-apple-season-error']"),
      ).toBeNull();
      expect(confirmBtn.disabled).toBe(false);
      click(confirmBtn);
      await flush();

      expect(capturedPublishParams).not.toBeNull();
      expect(capturedPublishParams?.["podcast_season"]).toBe(2);
      expect(capturedPublishParams?.["podcast_episode"]).toBe(7);

      // Actual exported item XML, warnings, and in-audio reminder are displayed.
      expect(
        document.body.querySelector("[data-testid='publish-podcast-xml-preview-apple_podcasts']")
          ?.textContent,
      ).toBe(exportedItemXml);
      expect(
        document.body.querySelector("[data-testid='publish-podcast-warnings-apple_podcasts']")
          ?.textContent,
      ).toContain("already used by an existing episode");
      expect(
        document.body.querySelector("[data-testid='publish-podcast-ai-reminder-apple_podcasts']")
          ?.textContent,
      ).toContain("Guideline 1.11");

      // Separate copy buttons copy exact backend item XML and formatted show notes.
      const copyXmlBtn = document.body.querySelector(
        "[data-testid='publish-podcast-copy-xml-apple_podcasts']",
      ) as HTMLButtonElement;
      const copyNotesBtn = document.body.querySelector(
        "[data-testid='publish-podcast-copy-notes-apple_podcasts']",
      ) as HTMLButtonElement;
      expect(copyXmlBtn).toBeTruthy();
      expect(copyNotesBtn).toBeTruthy();

      click(copyXmlBtn);
      await flush();
      expect(writeText).toHaveBeenCalledWith(exportedItemXml);
      expect(
        document.body.querySelector("[data-testid='publish-podcast-copy-notice-apple_podcasts']")
          ?.textContent,
      ).toContain("copied");

      click(copyNotesBtn);
      await flush();
      expect(writeText).toHaveBeenCalledWith(exportedShowNotes);

      // Clipboard rejection reports failure instead of success.
      writeText.mockRejectedValueOnce(new Error("denied"));
      click(copyXmlBtn);
      await flush();
      expect(
        document.body.querySelector("[data-testid='publish-podcast-copy-notice-apple_podcasts']")
          ?.textContent,
      ).toContain("Failed to copy");

      // Unavailable clipboard reports failure instead of success.
      Object.defineProperty(navigator, "clipboard", {
        value: undefined,
        configurable: true,
      });
      click(copyNotesBtn);
      await flush();
      expect(
        document.body.querySelector("[data-testid='publish-podcast-copy-notice-apple_podcasts']")
          ?.textContent,
      ).toContain("Clipboard unavailable");
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        value: originalClipboard,
        configurable: true,
      });
    }
  });
});
