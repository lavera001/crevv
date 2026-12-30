// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_LIVE_PLATFORM_IDS,
  countLiveConnectedChannels,
  defaultPlatformState,
  isPlatformLiveConnectable,
  isPlatformLiveConnected,
} from "../src/components/state/socialStatus";
import { sanitizeWorkflowText } from "../src/lib/workflowRunner";
import { PlatformMark } from "../src/components/icons";
import { PublishConfirmModal } from "../src/components/ui/PublishConfirmModal";
import * as bridge from "../src/bridge";
import { cleanup, click, render } from "./render-utils";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function flush() {
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

describe("social platform batch 1", () => {
  it("recognizes Bluesky, X, and all 13 batch-1 platforms as live-connectable", () => {
    const expected = [
      "bluesky",
      "x",
      "mastodon",
      "nostr",
      "lemmy",
      "farcaster",
      "wordpress",
      "ghost",
      "devto",
      "hashnode",
      "medium",
      "tumblr",
      "telegram",
      "discord",
      "slack",
    ];
    expect(DEFAULT_LIVE_PLATFORM_IDS.length).toBe(15);
    for (const id of expected) {
      expect(isPlatformLiveConnectable(id)).toBe(true);
    }
    expect(isPlatformLiveConnectable("unknown_platform_xyz")).toBe(false);
  });

  it("tracks batch-1 connection states alongside Bluesky and X", () => {
    const bsky = { status: "disconnected" as const, handle: null, did: null, checkedAt: null };
    const x = { status: "disconnected" as const, handle: null, userId: null, authMode: null, checkedAt: null };
    const accounts = {
      mastodon: { ...defaultPlatformState("mastodon"), status: "connected" as const, handle: "@alice@mastodon.social" },
      devto: { ...defaultPlatformState("devto"), status: "connected" as const, handle: "@alice" },
    };
    expect(isPlatformLiveConnected("mastodon", bsky, x, accounts)).toBe(true);
    expect(isPlatformLiveConnected("nostr", bsky, x, accounts)).toBe(false);
    expect(countLiveConnectedChannels(bsky, x, accounts)).toBe(2);
  });

  it("redacts batch-1 credential formats in workflow text", () => {
    const fakeNsec = `nsec1${"a".repeat(58)}`;
    const fakeBunker = "bunker://0123456789abcdef?relay=wss://relay.damus.io&secret=topsecret";
    const fakeSlack = ["xoxb", "1234567890", "abcdefghijklmno"].join("-");
    const fakeTg = `bot12345678:${"A".repeat(35)}`;
    expect(sanitizeWorkflowText(fakeNsec)).not.toContain("nsec1");
    expect(sanitizeWorkflowText(fakeBunker)).not.toContain("topsecret");
    expect(sanitizeWorkflowText(fakeSlack)).not.toContain("xoxb-");
    expect(sanitizeWorkflowText(fakeTg)).not.toContain("bot12345678");
  });

  it("renders a brand icon for nostr", () => {
    render(<PlatformMark id="nostr" size={14} />);
    expect(document.querySelector("svg")).not.toBeNull();
  });

  it("hides AI media toggle on plain text and shows mild non-blocking tip only when toggled ON with platform rule", async () => {
    const preflightSpy = vi.spyOn(bridge, "publishPreflight").mockImplementation(async (params) => {
      const shouldNudge = params.ai_media_kind === "realistic_image" && params.platform === "medium";
      return {
        ok: true,
        platform: params.platform,
        account: { handle: "@writer" },
        connection: "connected",
        checks: [],
        graphemes: 12,
        grapheme_limit: 100000,
        bytes: 12,
        byte_limit: 100000,
        links: [],
        text_sha256: "abc",
        draft_updated_at: "2026-12-29T00:00:00Z",
        ai_disclosure_hint: {
          should_nudge: shouldNudge,
          supports_api_label: false,
          message: shouldNudge
            ? "Tip: Medium limits distribution for undisclosed realistic AI media."
            : "",
        },
      };
    });

    // Plain text: toggle MUST NOT appear.
    render(
      <PublishConfirmModal
        platforms={["medium"]}
        draftId="d1"
        postTitle="Hello"
        previewText="Plain text only"
        onClose={() => {}}
      />,
    );
    await flush();
    expect(preflightSpy).toHaveBeenCalled();
    expect(document.querySelector('[data-testid="publish-ai-media-toggle"]')).toBeNull();
    cleanup();

    // Media attached: toggle defaults OFF, no tip until toggled ON.
    render(
      <PublishConfirmModal
        platforms={["medium"]}
        draftId="d1"
        postTitle="Hello"
        previewText="With image"
        mediaArtifacts={[
          {
            artifact_id: "a1",
            form: "image",
            mime: "image/png",
            bytes: 1234,
            provider: "test",
            rel_path: "a1.png",
          } as unknown as import("../src/lib/draftMedia").DraftArtifactWire,
        ]}
        onClose={() => {}}
      />,
    );
    await flush();
    const toggle = document.querySelector('[data-testid="publish-ai-media-toggle"]') as HTMLInputElement;
    expect(toggle).not.toBeNull();
    expect(toggle.checked).toBe(false);
    expect(document.querySelector('[data-testid="publish-ai-tip-medium"]')).toBeNull();

    click(toggle);
    await flush();
    expect(document.querySelector('[data-testid="publish-ai-tip-medium"]')).not.toBeNull();
    const submit = document.querySelector('[data-testid="publishConfirmSubmit"]') as HTMLButtonElement;
    expect(submit.disabled).toBe(false);
  });
});
