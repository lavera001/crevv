// @vitest-environment jsdom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Batch1ConnectSection } from "../src/components/dialogs/Batch1ConnectSection";
import {
  LIVE_CONNECTABLE_PLATFORMS,
  defaultPlatformState,
} from "../src/components/state/socialStatus";
import { PublishConfirmModal } from "../src/components/ui/PublishConfirmModal";
import * as bridge from "../src/bridge";
import { cleanup, click, render } from "./render-utils";

function setSelectValue(el: HTMLSelectElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")?.set;
  act(() => {
    setter?.call(el, value);
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

afterEach(() => {
  LIVE_CONNECTABLE_PLATFORMS.delete("youtube");
  LIVE_CONNECTABLE_PLATFORMS.delete("tiktok");
  LIVE_CONNECTABLE_PLATFORMS.delete("soundcloud");
  cleanup();
  vi.restoreAllMocks();
});

async function flush() {
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

function makeDescriptor(
  id: string,
  displayName: string,
  officialUrl: string,
  category: string,
  acceptedMediaKinds: string[],
  requiresClientReview: boolean,
  aiField?: string,
): bridge.PlatformDescriptorWire {
  return {
    id,
    display_name: displayName,
    category,
    batch: 2,
    auth_modes: [
      {
        id: "oauth2",
        label: "OAuth 2.0",
        recommended: true,
        url_kind: "oauth2_dynamic",
        official_url: officialUrl,
        requires_instance_host: false,
        fields: [
          {
            key: "client_id",
            label: id === "tiktok" ? "Client Key" : "Client ID",
            secret: false,
            required: true,
            placeholder: "id",
            advanced: false,
          },
        ],
      },
    ],
    capabilities: {
      max_length: id === "tiktok" ? 2200 : id === "youtube" ? 5000 : 4000,
      length_unit: id === "tiktok" ? "utf16_units" : id === "youtube" ? "bytes" : "chars",
      supports_title: id !== "tiktok",
      requires_title: id !== "tiktok",
      supports_tags: id !== "tiktok",
      supports_target_selector: false,
      supports_draft_mode: false,
      default_publish_mode: "publish",
      content_format: "plain",
      requires_media: true,
      accepted_media_kinds: acceptedMediaKinds,
      requires_client_review_for_public: requiresClientReview,
      ai_label_api_field: aiField,
    },
    ai_disclosure: {
      requires_label_or_throttles: Boolean(aiField),
      has_api_label_field: Boolean(aiField),
    },
    strategy: {
      rewrite_guide: "Guide",
      hook_guide: "Hook",
      link_and_compliance_guide: "Compliance",
      preflight_summary: "Summary",
      recommended_formats: [],
      auto_adapt_prompt_hint: "Hint",
      preflight_rules: [],
    },
    metrics_capability: {
      mode: "partial",
      summary: "Basic metrics.",
      fields: [],
      honest_note: "Note.",
    },
  };
}

describe("social batch-2 PR-2c YouTube, TikTok, SoundCloud", () => {
  it("auto-opens official setup page once per platform with honest badges", async () => {
    const openSpy = vi.spyOn(bridge, "openExternalUrl").mockResolvedValue(undefined);

    const cases = [
      {
        desc: makeDescriptor(
          "youtube",
          "YouTube",
          "https://console.cloud.google.com/apis/credentials",
          "photo_video",
          ["video"],
          true,
          "status.containsSyntheticMedia",
        ),
        url: "https://console.cloud.google.com/apis/credentials",
        badgeTestId: "badge-youtube-quota",
      },
      {
        desc: makeDescriptor(
          "tiktok",
          "TikTok",
          "https://developers.tiktok.com/",
          "photo_video",
          ["video", "image"],
          true,
          "is_aigc",
        ),
        url: "https://developers.tiktok.com/",
        badgeTestId: "badge-tiktok-sandbox",
      },
      {
        desc: makeDescriptor(
          "soundcloud",
          "SoundCloud",
          "https://soundcloud.com/you/apps",
          "design_audio",
          ["audio"],
          false,
        ),
        url: "https://soundcloud.com/you/apps",
        badgeTestId: "badge-soundcloud-artist-pro",
      },
    ];

    for (const c of cases) {
      openSpy.mockClear();
      render(
        <Batch1ConnectSection
          descriptor={c.desc}
          connection={defaultPlatformState(c.desc.id)}
          onConnectionChange={() => {}}
          onToast={() => {}}
          onClose={() => {}}
        />,
      );
      await flush();
      expect(openSpy).toHaveBeenCalledTimes(1);
      expect(openSpy).toHaveBeenCalledWith(c.url);
      expect(document.querySelector(`[data-testid="${c.badgeTestId}"]`)).not.toBeNull();
      cleanup();
    }
  });

  it("requires explicit TikTok privacy_level with no default and displays creator info + sandbox badge", async () => {
    LIVE_CONNECTABLE_PLATFORMS.add("tiktok");

    vi.spyOn(bridge, "socialProbePermissions").mockResolvedValue({
      ok: true,
      can_post: true,
      summary: "demo_creator — Sandbox / Private Only (unaudited)",
      creator_info: {
        creator_nickname: "demo_creator",
        privacy_level_options: ["SELF_ONLY"],
        max_video_post_duration_sec: 60,
        comment_disabled: true,
        duet_disabled: false,
        stitch_disabled: false,
        is_unaudited: true,
      },
    });

    vi.spyOn(bridge, "publishPreflight").mockResolvedValue({
      ok: true,
      platform: "tiktok",
      account: { handle: "demo_creator" },
      connection: "connected",
      checks: [],
      graphemes: 12,
      grapheme_limit: 2200,
      length_unit: "utf16_units",
      bytes: 12,
      byte_limit: 8800,
      links: [],
      text_sha256: "tt-sha",
      draft_updated_at: "2026-12-31T00:00:00Z",
    });

    const postSpy = vi.spyOn(bridge, "publishPost").mockResolvedValue({
      status: "published",
      record_id: "rec-tt",
      platform: "tiktok",
      draft_id: "d-tt",
      published_at: "2026-12-31T00:00:00Z",
    });

    render(
      <PublishConfirmModal
        platforms={["tiktok"]}
        draftId="d-tt"
        postTitle="Clip"
        previewText="Short clip!"
        mediaArtifacts={[
          {
            artifact_id: "art-tt-vid",
            form: "video",
            mime: "video/mp4",
            file_ref: "crevv-artifact://localhost/art-tt-vid",
            bytes: 1024,
            provider: "test",
            model: "m1",
            created_at: "2026-12-31T00:00:00Z",
          },
        ]}
        onClose={() => {}}
      />,
    );
    await flush();

    expect(document.querySelector('[data-testid="publish-tiktok-creator"]')?.textContent).toContain(
      "demo_creator",
    );
    expect(document.querySelector('[data-testid="publish-tiktok-sandbox-badge"]')).not.toBeNull();

    const privacySelect = document.querySelector(
      '[data-testid="publish-tiktok-privacy"]',
    ) as HTMLSelectElement;
    expect(privacySelect.value).toBe("");

    const submit = document.querySelector(
      '[data-testid="publishConfirmSubmit"]',
    ) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);

    setSelectValue(privacySelect, "SELF_ONLY");
    await flush();
    expect(submit.disabled).toBe(false);

    click(submit);
    await flush();
    expect(postSpy).toHaveBeenCalledTimes(1);
    expect(postSpy.mock.calls[0][0].privacy_level).toBe("SELF_ONLY");
    expect(postSpy.mock.calls[0][0].media_artifact_id).toBe("art-tt-vid");
  });

  it("shows AI disclosure default unchecked on YouTube with mild nudge only for realistic AI media, and no nudge on SoundCloud", async () => {
    LIVE_CONNECTABLE_PLATFORMS.add("youtube");
    LIVE_CONNECTABLE_PLATFORMS.add("soundcloud");

    vi.spyOn(bridge, "publishPreflight").mockImplementation(async (params) => ({
      ok: true,
      platform: params.platform,
      account: { handle: "@creator" },
      connection: "connected",
      checks: [],
      graphemes: 15,
      grapheme_limit: params.platform === "youtube" ? 5000 : 4000,
      bytes: 15,
      byte_limit: 5000,
      links: [],
      text_sha256: "sha",
      draft_updated_at: "2026-12-31T00:00:00Z",
      ai_disclosure_hint:
        params.platform === "youtube"
          ? {
              should_nudge: true,
              supports_api_label: true,
              message: "We recommend turning this on for realistic synthetic media.",
            }
          : {
              should_nudge: false,
              supports_api_label: false,
              message: "",
            },
    }));

    render(
      <PublishConfirmModal
        platforms={["youtube", "soundcloud"]}
        draftId="d-av"
        postTitle="Demo AV"
        previewText="Demo description"
        mediaArtifacts={[
          {
            artifact_id: "art-vid",
            form: "video",
            mime: "video/mp4",
            file_ref: "crevv-artifact://localhost/art-vid",
            bytes: 2048,
            provider: "test",
            model: "m1",
            created_at: "2026-12-31T00:00:00Z",
          },
          {
            artifact_id: "art-aud",
            form: "audio",
            mime: "audio/mpeg",
            file_ref: "crevv-artifact://localhost/art-aud",
            bytes: 4096,
            provider: "test",
            model: "m2",
            created_at: "2026-12-31T00:00:00Z",
          },
        ]}
        onClose={() => {}}
      />,
    );
    await flush();

    // Realistic AI media toggle is unchecked by default -> no nudge until user marks realistic AI media.
    expect(document.querySelector('[data-testid="publish-ai-tip-youtube"]')).toBeNull();
    const realisticToggle = document.querySelector(
      '[data-testid="publish-realistic-ai-toggle"]',
    ) as HTMLInputElement;
    if (realisticToggle) {
      click(realisticToggle);
      await flush();
      expect(document.querySelector('[data-testid="publish-ai-tip-youtube"]')).not.toBeNull();
      const ytToggle = document.querySelector(
        '[data-testid="publish-ai-toggle-youtube"] input[type="checkbox"]',
      ) as HTMLInputElement;
      expect(ytToggle.checked).toBe(false);
    }
    expect(document.querySelector('[data-testid="publish-ai-tip-soundcloud"]')).toBeNull();
  });

  it("loads local audio attachment for Campaigns batch slot even when draftText and draftUpdatedAt are present", async () => {
    LIVE_CONNECTABLE_PLATFORMS.add("soundcloud");

    vi.spyOn(bridge, "draftRead").mockResolvedValue({
      draft_id: "d-batch-sc",
      text: "Batch audio description",
      updated_at: "2026-12-31T00:00:00Z",
      artifacts: [
        {
          artifact_id: "art-batch-mp3",
          form: "audio",
          mime: "audio/mpeg",
          file_ref: "crevv-artifact://localhost/art-batch-mp3",
          bytes: 8192,
          provider: "test",
          model: "m1",
          created_at: "2026-12-31T00:00:00Z",
        },
      ],
    } as Awaited<ReturnType<typeof bridge.draftRead>>);

    const preflightCalls: Array<Record<string, unknown>> = [];
    vi.spyOn(bridge, "publishPreflight").mockImplementation(async (params) => {
      preflightCalls.push(params as unknown as Record<string, unknown>);
      return {
        ok: true,
        platform: params.platform,
        account: { handle: "dj_demo" },
        connection: "connected",
        checks: [],
        graphemes: 23,
        grapheme_limit: 4000,
        bytes: 23,
        byte_limit: 16000,
        links: [],
        text_sha256: "sc-sha",
        draft_updated_at: "2026-12-31T00:00:00Z",
      };
    });

    render(
      <PublishConfirmModal
        slots={[
          {
            slotId: "slot-1",
            title: "Episode 1",
            platforms: ["soundcloud"],
            draftId: "d-batch-sc",
            draftText: "Batch audio description",
            draftUpdatedAt: "2026-12-31T00:00:00Z",
          },
        ]}
        onClose={() => {}}
      />,
    );
    await flush();

    const scPf = preflightCalls.find((c) => c.platform === "soundcloud");
    expect(scPf?.media_artifact_id).toBe("art-batch-mp3");
  });
});
