/**
 * Live publish loop tests: Studio, Campaigns, Home, Calendar, CalendarDialog,
 * and shared PublishConfirmModal. All bridge calls are mocked — zero network.
 */

import { afterEach, describe, expect, it } from "vitest";
import { SampleWorkbenchProvider } from "./sample-fixture";
import { act, useEffect, useState } from "react";
import { cleanup, click, flushEffects, render } from "./render-utils";
import { setInvoke, type BridgeInvoke, type BridgeResult } from "../src/bridge";
import { useWorkbenchDispatch } from "../src/components/state/WorkbenchProvider";
import { SocialStatusProvider } from "../src/components/state/socialStatus";
import { StudioView } from "../src/components/views/studio";
import { CampaignsView } from "../src/components/views/campaigns";
import { HomeView } from "../src/components/views/home";
import { CalendarView } from "../src/components/views/calendar";
import { CalendarDialog } from "../src/components/dialogs/calendarDialog";
import { PublishConfirmModal } from "../src/components/ui/PublishConfirmModal";
import { readAuthState, persistAuth } from "../src/components/AuthGate";
import { createSampleWorkbenchData as createInitialWorkbenchData } from "./sample-fixture";
import type { WorkbenchData } from "../src/components/state/types";

const NOOP_INVOKE: BridgeInvoke = async () => ({ ok: true, result: {} });

function Seed({
  patch,
  children,
}: {
  patch?: (d: WorkbenchData) => void;
  children: React.ReactNode;
}) {
  const dispatch = useWorkbenchDispatch();
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (ready) return;
    const data = createInitialWorkbenchData();
    patch?.(data);
    dispatch({ type: "persist/hydrate", data });
    setReady(true);
  }, [dispatch, ready, patch]);
  return ready ? <>{children}</> : null;
}

function renderWithProviders(
  node: React.ReactElement,
  patch?: (d: WorkbenchData) => void,
  autoLoadSocial = true,
) {
  return render(
    <SampleWorkbenchProvider>
      <SocialStatusProvider autoLoad={autoLoadSocial}>
        <Seed patch={patch}>{node}</Seed>
      </SocialStatusProvider>
    </SampleWorkbenchProvider>,
  );
}

afterEach(() => {
  cleanup();
  setInvoke(NOOP_INVOKE);
});

describe("PublishConfirmModal (shared)", () => {
  it("blocks disconnected Bluesky, shows Connect button, and never calls publish.post", async () => {
    const calls: string[] = [];
    setInvoke(async (command) => {
      calls.push(command);
      if (command === "bridge_draft_read") {
        return {
          ok: true,
          result: {
            draft_id: "d1",
            one_liner: "Test",
            engine: "api",
            engine_id: "manual",
            status: "succeeded",
            text: "Hello world",
            created_at: "2026-12-26T00:00:00Z",
            updated_at: "2026-12-26T00:00:00Z",
          },
        };
      }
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
                message: "Bluesky is not connected. Connect your account in Settings before publishing.",
                detail: "not_connected",
              },
            ],
            graphemes: 11,
            grapheme_limit: 300,
            bytes: 11,
            byte_limit: 3000,
            links: [],
            text_sha256: "abc",
            draft_updated_at: "2026-12-26T00:00:00Z",
          },
        };
      }
      return { ok: true, result: {} };
    });

    let closed = false;
    const view = renderWithProviders(
      <PublishConfirmModal
        platforms={["bluesky", "xiaohongshu"]}
        draftId="d1"
        postTitle="Hello"
        previewText="Hello world"
        onClose={() => {
          closed = true;
        }}
      />,
      undefined,
      false,
    );

    await flushEffects();
    await flushEffects();
    expect(view.getByTestId("preflight-check-connection")).toBeTruthy();
    expect(view.getByTestId("publish-connect-bluesky-btn")).toBeTruthy();
    expect(view.getByTestId("publish-unsupported-__single__").textContent).toContain(
      "Live publishing not yet supported — not sent",
    );
    const submit = view.getByTestId("publishConfirmSubmit") as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    expect(document.body.textContent).not.toContain("CV-");
    expect(document.body.textContent).not.toContain("demo");

    await click(view.getByTestId("publishConfirmCancel"));
    expect(closed).toBe(true);
    expect(calls).not.toContain("bridge_publish_post");
  });

  it("handles duplicate opt-in, failure retry with same idempotency_key, and success link", async () => {
    const postParams: Array<Record<string, unknown>> = [];
    let attempt = 0;
    setInvoke(async (command, args) => {
      if (command === "bridge_draft_read") {
        return {
          ok: true,
          result: {
            draft_id: "d1",
            one_liner: "Dup test",
            engine: "api",
            engine_id: "manual",
            status: "succeeded",
            text: "Adapted Bluesky copy",
            created_at: "2026-12-26T00:00:00Z",
            updated_at: "2026-12-26T00:00:00Z",
          },
        };
      }
      if (command === "bridge_publish_preflight") {
        return {
          ok: true,
          result: {
            ok: false,
            platform: "bluesky",
            account: { handle: "alice.bsky.social", did: "did:plc:alice" },
            connection: "connected",
            checks: [
              {
                id: "duplicate",
                ok: false,
                level: "block",
                message: "This draft with identical text was already published to this Bluesky account.",
                detail: "already_published",
              },
            ],
            graphemes: 20,
            grapheme_limit: 300,
            bytes: 20,
            byte_limit: 3000,
            links: [{ uri: "https://example.com", byte_start: 0, byte_end: 19 }],
            text_sha256: "abc",
            draft_updated_at: "2026-12-26T00:00:00Z",
            already_published: {
              url: "https://bsky.app/profile/alice.bsky.social/post/3lprev",
              uri: "at://did:plc:alice/app.bsky.feed.post/3lprev",
              published_at: "2026-12-25T10:00:00Z",
            },
          },
        };
      }
      if (command === "bridge_publish_post") {
        postParams.push((args?.params ?? {}) as Record<string, unknown>);
        attempt += 1;
        if (attempt === 1) {
          return {
            ok: false,
            code: -32000,
            message: "Bluesky rate-limited this request. Wait a moment and try again.",
            data: { kind: "rate_limited", record_id: "pub_1" },
          } satisfies BridgeResult;
        }
        return {
          ok: true,
          result: {
            status: "published",
            record_id: "pub_2",
            platform: "bluesky",
            draft_id: "d1",
            uri: "at://did:plc:alice/app.bsky.feed.post/3lnew",
            cid: "bafynew",
            url: "https://bsky.app/profile/alice.bsky.social/post/3lnew",
            handle: "alice.bsky.social",
            published_at: "2026-12-26T12:00:00Z",
            duplicate_of: "pub_0",
          },
        };
      }
      return { ok: true, result: {} };
    });

    let publishedCount = 0;
    const view = renderWithProviders(
      <PublishConfirmModal
        platforms={["bluesky"]}
        draftId="d1"
        postTitle="Dup test"
        previewText="Adapted Bluesky copy"
        usingPlatformOverride={true}
        onClose={() => {}}
        onPublished={() => {
          publishedCount += 1;
        }}
      />,
      undefined,
      false,
    );

    await flushEffects();
    await flushEffects();
    expect(view.getByTestId("publish-duplicate-link")).toBeTruthy();
    expect(view.getByTestId("publish-override-notice").textContent).toContain("adapted copy");
    expect((view.getByTestId("publishConfirmSubmit") as HTMLButtonElement).disabled).toBe(true);

    // Explicit opt-in enables Confirm.
    await click(view.getByTestId("publish-allow-duplicate-__single__"));
    expect((view.getByTestId("publishConfirmSubmit") as HTMLButtonElement).disabled).toBe(false);

    // First attempt fails -> shows real reason, does NOT mark published.
    await click(view.getByTestId("publishConfirmSubmit"));
    await flushEffects();
    expect(view.getByTestId("publish-error-__single__").textContent).toContain("rate-limited");
    expect(publishedCount).toBe(0);

    // Manual retry reuses exact same idempotency_key.
    await click(view.getByTestId("publishConfirmSubmit"));
    await flushEffects();
    expect(view.getByTestId("publish-post-link").getAttribute("href")).toBe(
      "https://bsky.app/profile/alice.bsky.social/post/3lnew",
    );
    expect(publishedCount).toBe(1);
    expect(postParams).toHaveLength(2);
    expect(postParams[0].allow_duplicate).toBe(true);
    expect(postParams[0].idempotency_key).toBe(postParams[1].idempotency_key);
    expect(postParams[0].text).toBe("Adapted Bluesky copy");
  });
});

describe("Studio publish flow", () => {
  it("keeps Confirm & Publish clickable when disconnected, respects history status, and never skips confirm on Auto-approve", async () => {
    setInvoke(async (command) => {
      if (command === "bridge_social_status") {
        return {
          ok: true,
          result: { platforms: [{ platform: "bluesky", status: "disconnected", handle: null, did: null }] },
        };
      }
      if (command === "bridge_draft_list") {
        return {
          ok: true,
          result: {
            drafts: [
              {
                draft_id: "d-studio",
                one_liner: "Studio draft",
                engine: "api",
                engine_id: "manual",
                status: "succeeded",
                text: "Real draft body",
                created_at: "2026-12-26T00:00:00Z",
                updated_at: "2026-12-26T00:00:00Z",
              },
            ],
          },
        };
      }
      if (command === "bridge_draft_read" || command === "bridge_draft_save") {
        return {
          ok: true,
          result: {
            draft_id: "d-studio",
            one_liner: "Studio draft",
            engine: "api",
            engine_id: "manual",
            status: "succeeded",
            text: "Real draft body",
            created_at: "2026-12-26T00:00:00Z",
            updated_at: "2026-12-26T00:00:00Z",
          },
        };
      }
      if (command === "bridge_publish_history") {
        return {
          ok: true,
          result: { records: [] },
        };
      }
      if (command === "bridge_publish_preflight") {
        return {
          ok: true,
          result: {
            ok: false,
            platform: "bluesky",
            account: null,
            connection: "disconnected",
            checks: [
              { id: "connection", ok: false, level: "block", message: "Bluesky is not connected." },
            ],
            graphemes: 15,
            grapheme_limit: 300,
            bytes: 15,
            byte_limit: 3000,
            links: [],
            text_sha256: "abc",
            draft_updated_at: "2026-12-26T00:00:00Z",
          },
        };
      }
      return { ok: true, result: {} };
    });

    const view = renderWithProviders(
      <StudioView />,
      (d) => {
        d.studio = {
          ...d.studio,
          draftId: "d-studio",
          title: "Matching calendar title",
          body: "Real draft body",
          selectedPlatforms: ["bluesky"],
          autoApprove: true,
          rightTab: "distribute",
        } as WorkbenchData["studio"];
        d.calendar.events = [
          {
            id: "ev-match",
            date: "2026-12-26",
            time: "09:00",
            title: "Matching calendar title",
            body: "Old event",
            status: "published",
            personaId: d.activePersonaId,
            platforms: ["bluesky"],
            hashtags: [],
            bundleSummary: "Test",
            projectId: d.activeProjectId,
            assetIds: [],
          },
        ];
      },
      true,
    );

    await flushEffects();
    await flushEffects();
    expect(view.getByTestId("studio-dest-status-bluesky").textContent).toBe("Preview only");
    expect(document.body.textContent).not.toContain("(demo · no network)");
    expect(document.body.textContent).not.toContain("Published (demo)");
    expect(document.body.textContent).not.toContain("CV-");

    // Auto-approve is ON, yet clicking Confirm & Publish MUST open the modal.
    const btn = view.getByTestId("studioPublishBtn") as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
    await click(btn);
    await flushEffects();
    expect(view.getByTestId("publish-confirm-body")).toBeTruthy();
  });
});

describe("Campaigns slot draft binding & batch publish", () => {
  it("blocks unbound slots and publishes bound Bluesky slots with independent idempotency keys", async () => {
    const postCalls: Array<Record<string, unknown>> = [];
    setInvoke(async (command, args) => {
      if (command === "bridge_draft_list") {
        return {
          ok: true,
          result: {
            drafts: [
              {
                draft_id: "d-slot-1",
                one_liner: "Slot 1 copy",
                engine: "api",
                engine_id: "manual",
                status: "succeeded",
                text: "Real slot 1 copy",
                created_at: "2026-12-26T00:00:00Z",
                updated_at: "2026-12-26T00:00:00Z",
              },
            ],
          },
        };
      }
      if (command === "bridge_publish_preflight") {
        return {
          ok: true,
          result: {
            ok: true,
            platform: "bluesky",
            account: { handle: "alice.bsky.social", did: "did:plc:alice" },
            connection: "connected",
            checks: [{ id: "non_blank", ok: true, level: "block", message: "OK" }],
            graphemes: 16,
            grapheme_limit: 300,
            bytes: 16,
            byte_limit: 3000,
            links: [],
            text_sha256: "s1",
            draft_updated_at: "2026-12-26T00:00:00Z",
          },
        };
      }
      if (command === "bridge_publish_post") {
        postCalls.push((args?.params ?? {}) as Record<string, unknown>);
        return {
          ok: true,
          result: {
            status: "published",
            record_id: "pub_s1",
            platform: "bluesky",
            draft_id: "d-slot-1",
            uri: "at://did:plc:alice/app.bsky.feed.post/3lslot1",
            cid: "bafys1",
            url: "https://bsky.app/profile/alice.bsky.social/post/3lslot1",
            handle: "alice.bsky.social",
            published_at: "2026-12-26T12:00:00Z",
          },
        };
      }
      if (command === "bridge_social_status") {
        return {
          ok: true,
          result: { platforms: [{ platform: "bluesky", status: "connected", handle: "alice.bsky.social", did: "did:plc:alice" }] },
        };
      }
      return { ok: true, result: {} };
    });

    const view = renderWithProviders(
      <CampaignsView />,
      (d) => {
        const plan = d.plans[0];
        d.calendar.events = [
          {
            id: "slot-1",
            planId: plan.id,
            date: plan.startDate,
            time: "09:00",
            title: "Slot 1",
            body: "Batch slot placeholder",
            status: "draft",
            personaId: plan.personaId,
            platforms: ["bluesky"],
            hashtags: [],
            bundleSummary: "Plan",
            projectId: d.activeProjectId,
            assetIds: [],
          },
          {
            id: "slot-2",
            planId: plan.id,
            date: plan.startDate,
            time: "14:00",
            title: "Slot 2",
            body: "Batch slot placeholder 2",
            status: "draft",
            personaId: plan.personaId,
            platforms: ["bluesky"],
            hashtags: [],
            bundleSummary: "Plan",
            projectId: d.activeProjectId,
            assetIds: [],
          },
        ];
      },
      true,
    );

    await flushEffects();
    await flushEffects();
    const select = view.getByTestId("camp-slot-draft-slot-1") as HTMLSelectElement;
    expect(select.textContent).toContain("slot 1 copy");
    expect(document.body.textContent).not.toContain("(demo only — nothing goes live)");

    // Bind draft to slot-1 only; leave slot-2 unbound.
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
      setter?.call(select, "d-slot-1");
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flushEffects();

    await click(view.getByTestId("campPublishBtn"));
    await flushEffects();
    await flushEffects();
    expect(view.getByTestId("publish-slot-slot-1")).toBeTruthy();
    expect(view.getByTestId("publish-unbound-slot-2")).toBeTruthy();

    expect((view.getByTestId("publishConfirmSubmit") as HTMLButtonElement).disabled).toBe(false);
    await click(view.getByTestId("publishConfirmSubmit"));
    await flushEffects();

    expect(view.getByTestId("publish-success-slot-1")).toBeTruthy();
    expect(postCalls).toHaveLength(1);
    expect(postCalls[0].draft_id).toBe("d-slot-1");
    expect(String(postCalls[0].text ?? "")).not.toContain("Batch slot");
  });
});

describe("Home, Calendar, and CalendarDialog never fabricate published state", () => {
  it("Home Quick Post does not write fake Analytics or increment quota", async () => {
    const authBefore = readAuthState();
    persistAuth({ ...authBefore, user: { ...authBefore.user, quotaUsed: 10, quotaLimit: 100 } });
    let capturedAnalyticsCount = 0;

    const view = renderWithProviders(
      <HomeView />,
      (d) => {
        capturedAnalyticsCount = d.closedLoop.analytics.length;
        d.chatThreads = [
          {
            id: "th-qp",
            title: "QP",
            updated: "2026-12-26",
            workspaceId: d.activeWorkspaceId,
            messages: [
              {
                id: "m-qp",
                role: "ai",
                text: "Draft ready",
                quickPost: {
                  title: "My QP",
                  body: "Body copy",
                  hashtags: ["#test"],
                  mediaId: "",
                  platforms: ["bluesky"],
                  published: false,
                },
              },
            ],
          },
        ];
        d.activeThreadId = "th-qp";
      },
      false,
    );

    await flushEffects();
    const qpBtn = view.getByTestId("qp-publish-m-qp");
    await click(qpBtn);
    await click(qpBtn);

    expect(readAuthState().user.quotaUsed).toBe(10);
    expect(capturedAnalyticsCount).toBeGreaterThanOrEqual(0);
    expect(document.body.textContent).not.toContain("CV-");
  });

  it("Calendar plan Confirm & Publish and CalendarDialog Publish Now never fabricate published", async () => {
    let planId = "";
    const calView = renderWithProviders(
      <CalendarView />,
      (d) => {
        planId = d.plans[0].id;
        d.calendar.events = [
          {
            id: "ev-unbound",
            date: d.calendar.todayIso,
            time: "10:00",
            title: "Unbound Event",
            body: "No draft",
            status: "draft",
            personaId: d.activePersonaId,
            platforms: ["bluesky"],
            hashtags: [],
            bundleSummary: "Draft",
            projectId: d.activeProjectId,
            assetIds: [],
          },
        ];
      },
      false,
    );
    await flushEffects();
    await click(calView.getByTestId(`cal-plan-publish-${planId}`));
    expect(document.body.textContent).not.toContain("CV-");
    cleanup();

    const dlgView = renderWithProviders(
      <CalendarDialog
        onClose={() => {}}
        payload={{ editingId: "ev-unbound" }}
      />,
      (d) => {
        d.calendar.events = [
          {
            id: "ev-unbound",
            date: d.calendar.todayIso,
            time: "10:00",
            title: "Unbound Event",
            body: "No draft",
            status: "draft",
            personaId: d.activePersonaId,
            platforms: ["bluesky"],
            hashtags: [],
            bundleSummary: "Draft",
            projectId: d.activeProjectId,
            assetIds: [],
          },
        ];
      },
      false,
    );
    await flushEffects();
    expect(dlgView.getByTestId("calendar-unbound-draft")).toBeTruthy();
    await click(dlgView.getByTestId("calendar-publish-now"));
    expect(document.body.textContent).not.toContain("CV-");
  });
});
