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

function setTextareaValue(el: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
  act(() => {
    setter?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

afterEach(() => {
  LIVE_CONNECTABLE_PLATFORMS.delete("threads");
  LIVE_CONNECTABLE_PLATFORMS.delete("instagram");
  LIVE_CONNECTABLE_PLATFORMS.delete("facebook");
  cleanup();
  vi.restoreAllMocks();
});

async function flush() {
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

describe("social batch-2 PR-2b Meta rework", () => {
  it("forwards local media_artifact_id to facebook and instagram video, but not threads", async () => {
    LIVE_CONNECTABLE_PLATFORMS.add("threads");
    LIVE_CONNECTABLE_PLATFORMS.add("instagram");
    LIVE_CONNECTABLE_PLATFORMS.add("facebook");

    const preflightCalls: Array<Record<string, unknown>> = [];
    const postCalls: Array<Record<string, unknown>> = [];

    vi.spyOn(bridge, "publishPreflight").mockImplementation(async (params) => {
      preflightCalls.push(params as unknown as Record<string, unknown>);
      return {
        ok: true,
        platform: params.platform,
        account: { handle: "@creator" },
        connection: "connected",
        checks: [],
        graphemes: 10,
        grapheme_limit: 2200,
        bytes: 10,
        byte_limit: 8800,
        links: [],
        text_sha256: "abc",
        draft_updated_at: "2026-12-30T00:00:00Z",
      };
    });

    vi.spyOn(bridge, "publishPost").mockImplementation(async (params) => {
      postCalls.push(params as unknown as Record<string, unknown>);
      return {
        status: "published",
        record_id: `rec-${params.platform}`,
        platform: params.platform,
        draft_id: params.draft_id,
        published_at: "2026-12-30T00:00:00Z",
      };
    });

    render(
      <PublishConfirmModal
        platforms={["facebook", "instagram", "threads"]}
        draftId="d-meta"
        postTitle="Reel update"
        previewText="Check out this reel"
        mediaArtifacts={[
          {
            artifact_id: "art-vid-1",
            form: "video",
            mime: "video/mp4",
            file_ref: "crevv-artifact://localhost/art-vid-1",
            bytes: 2048,
            provider: "test",
            model: "m1",
            created_at: "2026-12-30T00:00:00Z",
          },
        ]}
        onClose={() => {}}
      />,
    );
    await flush();

    const fbPf = preflightCalls.find((c) => c.platform === "facebook");
    const igPf = preflightCalls.find((c) => c.platform === "instagram");
    const thPf = preflightCalls.find((c) => c.platform === "threads");
    expect(fbPf?.media_artifact_id).toBe("art-vid-1");
    expect(igPf?.media_artifact_id).toBe("art-vid-1");
    expect(thPf?.media_artifact_id).toBeUndefined();

    const submit = document.querySelector('[data-testid="publishConfirmSubmit"]') as HTMLButtonElement;
    click(submit);
    await flush();

    const fbPost = postCalls.find((c) => c.platform === "facebook");
    const igPost = postCalls.find((c) => c.platform === "instagram");
    const thPost = postCalls.find((c) => c.platform === "threads");
    expect(fbPost?.media_artifact_id).toBe("art-vid-1");
    expect(igPost?.media_artifact_id).toBe("art-vid-1");
    expect(thPost?.media_artifact_id).toBeUndefined();
  });

  it("preserves PR-2a badge wording 'Review required for public posting'", () => {
    vi.spyOn(bridge, "openExternalUrl").mockResolvedValue(undefined);
    const descriptor: bridge.PlatformDescriptorWire = {
      id: "pinterest",
      display_name: "Pinterest",
      category: "photo_video",
      batch: 2,
      auth_modes: [
        {
          id: "oauth2",
          label: "OAuth 2.0",
          recommended: true,
          url_kind: "static",
          official_url: "https://developers.pinterest.com/apps/",
          requires_instance_host: false,
          fields: [],
        },
      ],
      capabilities: {
        max_length: 800,
        length_unit: "chars",
        supports_title: true,
        requires_title: false,
        supports_tags: false,
        supports_target_selector: true,
        supports_draft_mode: false,
        default_publish_mode: "publish",
        content_format: "plain",
        requires_client_review_for_public: true,
      },
      ai_disclosure: {
        requires_label_or_throttles: true,
        has_api_label_field: true,
      },
      strategy: {
        rewrite_guide: "r",
        hook_guide: "h",
        link_and_compliance_guide: "l",
        preflight_summary: "p",
        recommended_formats: [],
        auto_adapt_prompt_hint: "a",
        preflight_rules: [],
      },
      metrics_capability: {
        mode: "partial",
        summary: "s",
        fields: [],
        honest_note: "n",
      },
    };
    render(
      <Batch1ConnectSection
        descriptor={descriptor}
        connection={defaultPlatformState("pinterest")}
        onConnectionChange={() => {}}
        onToast={() => {}}
        onClose={() => {}}
      />,
    );
    expect(document.body.textContent).toContain("Review required for public posting");
  });

  it("sends content_format=carousel and media_urls when multiple URLs are entered for Threads", async () => {
    LIVE_CONNECTABLE_PLATFORMS.add("threads");
    const postCalls: Array<Record<string, unknown>> = [];

    vi.spyOn(bridge, "publishPreflight").mockImplementation(async (params) => ({
      ok: true,
      platform: params.platform,
      account: { handle: "@creator" },
      connection: "connected",
      checks: [],
      graphemes: 12,
      grapheme_limit: 500,
      bytes: 12,
      byte_limit: 2000,
      links: [],
      text_sha256: "abc",
      draft_updated_at: "2026-12-30T00:00:00Z",
    }));

    vi.spyOn(bridge, "publishPost").mockImplementation(async (params) => {
      postCalls.push(params as unknown as Record<string, unknown>);
      return {
        status: "published",
        record_id: "rec-threads",
        platform: "threads",
        draft_id: params.draft_id,
        published_at: "2026-12-30T00:00:00Z",
      };
    });

    render(
      <PublishConfirmModal
        platforms={["threads"]}
        draftId="d-threads"
        postTitle="Carousel test"
        previewText="Look at these slides"
        onClose={() => {}}
      />,
    );
    await flush();

    const toggle = document.querySelector('[data-testid="publish-threads-carousel-toggle"]') as HTMLInputElement;
    expect(toggle).toBeTruthy();
    click(toggle);
    await flush();

    const textarea = document.querySelector('[data-testid="publish-media-url-threads"]') as HTMLTextAreaElement;
    expect(textarea).toBeTruthy();

    // Only 1 URL in carousel mode should show English validation error and disable submit.
    setTextareaValue(textarea, "https://cdn.example.com/1.jpg");
    await flush();
    expect(document.querySelector('[data-testid="publish-threads-carousel-error"]')?.textContent).toContain(
      "Threads carousel requires 2 to 20 public HTTPS URLs",
    );
    const submit = document.querySelector('[data-testid="publishConfirmSubmit"]') as HTMLButtonElement;
    expect(submit.disabled).toBe(true);

    // 2 valid public HTTPS URLs should clear error and send content_format=carousel + media_urls.
    setTextareaValue(textarea, "https://cdn.example.com/1.jpg\nhttps://cdn.example.com/2.mp4");
    await flush();
    expect(document.querySelector('[data-testid="publish-threads-carousel-error"]')).toBeNull();
    expect(submit.disabled).toBe(false);

    click(submit);
    await flush();

    expect(postCalls.length).toBe(1);
    expect(postCalls[0]?.content_format).toBe("carousel");
    expect(postCalls[0]?.media_urls).toEqual([
      "https://cdn.example.com/1.jpg",
      "https://cdn.example.com/2.mp4",
    ]);
    expect(postCalls[0]?.media_url).toBeUndefined();
  });

  it("loads local artifacts via draftRead when caller does not pass mediaArtifacts", async () => {
    LIVE_CONNECTABLE_PLATFORMS.add("facebook");
    LIVE_CONNECTABLE_PLATFORMS.add("instagram");
    LIVE_CONNECTABLE_PLATFORMS.add("threads");

    const preflightCalls: Array<Record<string, unknown>> = [];
    const postCalls: Array<Record<string, unknown>> = [];

    vi.spyOn(bridge, "draftRead").mockResolvedValue({
      draft_id: "d-studio",
      one_liner: "studio draft",
      engine: "api",
      engine_id: "e1",
      status: "succeeded",
      text: "Studio image post",
      created_at: "2026-12-30T00:00:00Z",
      updated_at: "2026-12-30T00:00:00Z",
      artifacts: [
        {
          artifact_id: "art-img-1",
          form: "image",
          mime: "image/png",
          file_ref: "crevv-artifact://localhost/art-img-1",
          bytes: 4096,
          provider: "test",
          model: "m1",
          created_at: "2026-12-30T00:00:00Z",
        },
      ],
    });

    vi.spyOn(bridge, "publishPreflight").mockImplementation(async (params) => {
      preflightCalls.push(params as unknown as Record<string, unknown>);
      return {
        ok: true,
        platform: params.platform,
        account: { handle: "@creator" },
        connection: "connected",
        checks: [],
        graphemes: 17,
        grapheme_limit: 2200,
        bytes: 17,
        byte_limit: 8800,
        links: [],
        text_sha256: "abc",
        draft_updated_at: "2026-12-30T00:00:00Z",
      };
    });

    vi.spyOn(bridge, "publishPost").mockImplementation(async (params) => {
      postCalls.push(params as unknown as Record<string, unknown>);
      return {
        status: "published",
        record_id: `rec-${params.platform}`,
        platform: params.platform,
        draft_id: params.draft_id,
        published_at: "2026-12-30T00:00:00Z",
      };
    });

    render(
      <PublishConfirmModal
        platforms={["facebook", "instagram", "threads"]}
        draftId="d-studio"
        postTitle="Studio image"
        previewText="Studio image post"
        onClose={() => {}}
      />,
    );
    await flush();

    // Local image artifact loaded via draftRead should go to Facebook only.
    expect(preflightCalls.find((c) => c.platform === "facebook")?.media_artifact_id).toBe("art-img-1");
    expect(preflightCalls.find((c) => c.platform === "instagram")?.media_artifact_id).toBeUndefined();
    expect(preflightCalls.find((c) => c.platform === "threads")?.media_artifact_id).toBeUndefined();

    // Honest English notices for Instagram local image and Threads local media.
    expect(document.querySelector('[data-testid="publish-instagram-local-image-notice"]')?.textContent).toContain(
      "Instagram images must be hosted at a public HTTPS URL",
    );
    expect(document.querySelector('[data-testid="publish-threads-local-media-notice"]')?.textContent).toContain(
      "Threads requires public HTTPS URLs for images and videos",
    );

    const submit = document.querySelector('[data-testid="publishConfirmSubmit"]') as HTMLButtonElement;
    click(submit);
    await flush();

    expect(postCalls.find((c) => c.platform === "facebook")?.media_artifact_id).toBe("art-img-1");
    expect(postCalls.find((c) => c.platform === "instagram")?.media_artifact_id).toBeUndefined();
    expect(postCalls.find((c) => c.platform === "threads")?.media_artifact_id).toBeUndefined();
  });

  it("loads draft artifacts for batch slots that already include draftText and draftUpdatedAt without overwriting text or timestamp", async () => {
    LIVE_CONNECTABLE_PLATFORMS.add("facebook");
    LIVE_CONNECTABLE_PLATFORMS.add("instagram");

    const preflightCalls: Array<Record<string, unknown>> = [];
    const postCalls: Array<Record<string, unknown>> = [];

    const draftReadSpy = vi.spyOn(bridge, "draftRead").mockResolvedValue({
      draft_id: "d-camp-1",
      one_liner: "campaign draft",
      engine: "api",
      engine_id: "e1",
      status: "succeeded",
      text: "Updated backend text that should not overwrite slot preview",
      created_at: "2026-12-30T00:00:00Z",
      updated_at: "2026-12-30T05:00:00Z",
      artifacts: [
        {
          artifact_id: "art-camp-vid-1",
          form: "video",
          mime: "video/mp4",
          file_ref: "crevv-artifact://localhost/art-camp-vid-1",
          bytes: 8192,
          provider: "test",
          model: "m1",
          created_at: "2026-12-30T00:00:00Z",
        },
      ],
    });

    vi.spyOn(bridge, "publishPreflight").mockImplementation(async (params) => {
      preflightCalls.push(params as unknown as Record<string, unknown>);
      return {
        ok: true,
        platform: params.platform,
        account: { handle: "@creator" },
        connection: "connected",
        checks: [],
        graphemes: 20,
        grapheme_limit: 2200,
        bytes: 20,
        byte_limit: 8800,
        links: [],
        text_sha256: "abc",
      };
    });

    vi.spyOn(bridge, "publishPost").mockImplementation(async (params) => {
      postCalls.push(params as unknown as Record<string, unknown>);
      return {
        status: "published",
        record_id: `rec-${params.platform}`,
        platform: params.platform,
        draft_id: params.draft_id,
        published_at: "2026-12-30T01:00:00Z",
      };
    });

    const originalText = "Original campaign slot text seen by user";
    const originalUpdatedAt = "2026-12-30T01:00:00Z";

    render(
      <PublishConfirmModal
        slots={[
          {
            slotId: "slot-camp-1",
            title: "Campaign video slot",
            platforms: ["facebook", "instagram"],
            draftId: "d-camp-1",
            draftText: originalText,
            draftUpdatedAt: originalUpdatedAt,
          },
        ]}
        onClose={() => {}}
      />,
    );
    await flush();

    // draftRead must be called to load local artifacts even though draftText and draftUpdatedAt are present.
    expect(draftReadSpy).toHaveBeenCalledWith({ draft_id: "d-camp-1" });

    // Preflight receives media_artifact_id for both Facebook and Instagram video.
    expect(preflightCalls.find((c) => c.platform === "facebook")?.media_artifact_id).toBe("art-camp-vid-1");
    expect(preflightCalls.find((c) => c.platform === "instagram")?.media_artifact_id).toBe("art-camp-vid-1");

    // Existing slot text must not be overwritten by draftRead's text.
    expect(document.body.textContent).toContain(originalText);
    expect(document.body.textContent).not.toContain("Updated backend text that should not overwrite slot preview");

    const submit = document.querySelector('[data-testid="publishConfirmSubmit"]') as HTMLButtonElement;
    click(submit);
    await flush();

    // Publish receives media_artifact_id and preserves the original draft_updated_at.
    const fbPost = postCalls.find((c) => c.platform === "facebook");
    const igPost = postCalls.find((c) => c.platform === "instagram");
    expect(fbPost?.media_artifact_id).toBe("art-camp-vid-1");
    expect(igPost?.media_artifact_id).toBe("art-camp-vid-1");
    expect(fbPost?.draft_updated_at).toBe(originalUpdatedAt);
    expect(igPost?.draft_updated_at).toBe(originalUpdatedAt);
  });
});
